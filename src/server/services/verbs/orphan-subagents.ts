import { createHash } from 'node:crypto'
import { batchRead } from '../domain/batch-read.js'
import { bareSessionId, orphanRootsOf } from '../domain/closure.js'
import type { SessionIdentity } from '../../adapters/ports/host-port.js'
import type { TrashEntry } from '../trash/entry.js'
import { listTrashDirSessionIds } from '../trash/ledger.js'
import { externalPresenceSnapshot, verifiedCopies } from '../trash/external-sessions.js'
import type { OrphanReportWire } from '../../../shared/wire.js'
import type { CoreDeps } from '../../deps.js'
import { failureText, verbErrorText } from '../../errors.js'
import { measureMemberGroups } from './permanent-removal.js'

/** 只输出给维护报告的读数。执行器重新测量，版本不依赖字节数。 */
interface MeasuredOrphan extends SessionIdentity {
  readonly bytes: number
  readonly identity?: string
}

export interface OrphanGroup<T extends SessionIdentity = SessionIdentity> {
  readonly root: T
  readonly parentSessionId: string
  readonly members: readonly T[]
}

/**
 * 无主子会话 = `origin:"subagent"` 或 `origin:"side"`、父在当前语料（live ∪ persisted）、回收站（清册行或 `session-trash/` 目录）与已识别外部会话中均缺席的会话。
 * 回收站里的父不算孤儿（那是 **stranded**：孩子本该跟父一起恢复或一起永久删除，组语义见 `src/server/services/trash/groups.ts`）——
 * 把它的根当孤儿删掉就是替用户做了没人点过的决定；父被彻底删掉才是孤儿唯一的来路。
 *
 * 根按**传递闭包**收全部依赖子会话后代（核心住 `orphanRootsOf`：孩子与孙代都算，普通 fork 不算也不穿过），
 * 同一条记录只归一组（`claimed`）——数据里真出现环时结果是"少数一条"，不是把一个会话删两遍。
 * 归堆与去重**两边都去 `session-` 前缀**：同一个父在两代宿主里写法不同。
 */
export function orphanGroupsOf(corpus: readonly SessionIdentity[], otherSessionIds: readonly string[]): OrphanGroup[] {
  // 语料、回收站与外部会话共同保护父。闭包、防环与成组次序都在纯核心里。
  const known = [...corpus.map((session) => session.sessionId), ...otherSessionIds]
  return orphanRootsOf(corpus, known)
}

/** 检查与写前复核共用。只问归属，不递归量盘，也不在读路径触发对账。 */
export async function readOrphanCandidates(
  deps: CoreDeps,
  trash: readonly TrashEntry[],
  removed: readonly SessionIdentity[] = [],
) {
  const verifyExternal = await externalPresenceSnapshot(deps.home)
  const read = await deps.host.listSessions()
  if (!read.available) {
    throw verbErrorText(
      'io',
      failureText('orphan-scan-unavailable'),
      '无主子会话扫描需要宿主的 sessionQuery.listSessions',
    )
  }
  // 根目录已删时宿主可能立即摘掉它。仅为核对原闭包补回本轮亲自删除的节点，绝不覆盖新记录。
  let corpus = read.value
  if (removed.length) {
    const present = new Set(corpus.map((row) => bareSessionId(row.sessionId)))
    corpus = [...corpus, ...removed.filter((row) => !present.has(bareSessionId(row.sessionId)))]
  }
  // 回收站目录是外部真相：还没进清册行（手工搬入 / 批写尚未落盘 / 对账没认出的行）的条目也保护其父会话，
  // 否则孩子会被当成"父没了"直接删盘。目录读不出照旧响亮失败，不能拿"没看见"当"没有父"。
  let trashDirSessionIds: string[]
  try {
    trashDirSessionIds = await listTrashDirSessionIds(deps.fs, deps.home)
  } catch (error) {
    throw verbErrorText(
      'io',
      failureText('operation-failed', { cause: String(error) }),
      `读取回收站目录失败，无法判断无主子会话：${String(error)}`,
      error,
    )
  }
  // 同 ID 的宿主副本可能也缺上游父。把这个节点留作在场依据，但不让孤儿闭包穿过它带走孩子和投影。
  const externalIds = await verifyExternal()
  const external = new Set(externalIds.map(bareSessionId))
  const externalCopies = verifiedCopies(external, verifyExternal)
  const preserved = [...trash.map((entry) => entry.sessionId), ...trashDirSessionIds, ...externalIds]
  const protectedIds = new Set(preserved.map(bareSessionId))
  // 同名子会话已有受保护副本时，也保留宿主侧的这一支。
  const candidates = protectedIds.size
    ? corpus.filter((row) => !protectedIds.has(bareSessionId(row.sessionId)))
    : corpus
  const all = orphanGroupsOf(candidates, preserved)
  return { all, externalCopies }
}

type OrphanDirs = readonly { readonly sessionId: string; readonly identity?: string }[]

function orphanRevision(group: OrphanGroup, dirs: OrphanDirs) {
  const identities = new Map(dirs.map((dir) => [dir.sessionId, dir.identity]))
  const members = group.members
    .map(({ sessionId, projectDir, parentSessionId, createdAt }) =>
      JSON.stringify([sessionId, projectDir, parentSessionId, createdAt, identities.get(sessionId)]),
    )
    .sort()
  return createHash('sha256')
    .update(JSON.stringify([group.root.sessionId, group.parentSessionId, members]))
    .digest('base64url')
}

export function orphanChanged(id: string) {
  return verbErrorText('not-found', failureText('session-missing', { id }), `无主子会话范围已变化，请重新检查：${id}`)
}

/** 先对报告和实测目录，再在每个写入检查点重新核实父子关系。 */
export function orphanGuard(deps: CoreDeps) {
  const read = batchRead(async (removed: readonly (SessionIdentity | undefined)[]) => {
    const { all } = await readOrphanCandidates(
      deps,
      await deps.ledger.raw(),
      removed.filter((row) => row !== undefined),
    )
    return new Map(all.map((group) => [bareSessionId(group.root.sessionId), group]))
  })
  return (group: OrphanGroup, dirs: OrphanDirs, expected: string | undefined) => {
    const id = group.root.sessionId
    if (orphanRevision(group, dirs) !== expected) throw orphanChanged(id)
    return async (removedId?: string) => {
      const removed = removedId === undefined ? undefined : group.members.find((row) => row.sessionId === removedId)
      const fresh = (await read(removed)).get(bareSessionId(id))
      if (!fresh || orphanRevision(fresh, dirs) !== expected) throw orphanChanged(id)
    }
  }
}

export async function loadOrphanGroups(
  deps: CoreDeps,
  trash: readonly TrashEntry[],
): Promise<readonly OrphanGroup<MeasuredOrphan>[]> {
  const { all: groups } = await readOrphanCandidates(deps, trash)
  const buckets = await measureMemberGroups<SessionIdentity, MeasuredOrphan>(
    deps,
    groups.map((group) => group.members),
    'absent',
    (member, dir) => ({
      ...member,
      bytes: dir?.bytes ?? 0,
      ...(dir ? { identity: dir.identity } : {}),
    }),
  )
  return groups.map((group, groupIndex) => {
    const [root, ...rest] = buckets[groupIndex] ?? []
    if (root === undefined) {
      throw new Error(`orphan group unexpectedly empty for parent ${group.parentSessionId}`)
    }
    return { root, parentSessionId: group.parentSessionId, members: [root, ...rest] }
  })
}

/** 收成报告：根清单 + 闭包总数/总字节 + 失踪父的**去重计数** + 按项目目录分摊（按字节从多到少排）。 */
export function reportOrphans(groups: readonly OrphanGroup<MeasuredOrphan>[]): OrphanReportWire {
  const projects = new Map<string, { sessions: number; bytes: number }>()
  let totalSessions = 0
  let totalBytes = 0
  for (const group of groups) {
    for (const member of group.members) {
      totalSessions += 1
      totalBytes += member.bytes
      const row = projects.get(member.projectDir) ?? { sessions: 0, bytes: 0 }
      row.sessions += 1
      row.bytes += member.bytes
      projects.set(member.projectDir, row)
    }
  }
  return {
    roots: groups.map((group) => group.root.sessionId),
    purgeRevisions: groups.map((group) => orphanRevision(group, group.members)),
    totalSessions,
    totalBytes,
    missingParents: new Set(groups.map((group) => bareSessionId(group.parentSessionId))).size,
    groups: [...projects].map(([projectDir, value]) => ({ projectDir, ...value })).sort((a, b) => b.bytes - a.bytes),
  }
}
