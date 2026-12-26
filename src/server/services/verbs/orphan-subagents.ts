import { bareSessionId, orphanRootsOf } from '../domain/closure.js'
import { mapLimit } from '../domain/map-limit.js'
import type { SessionIdentity } from '../../adapters/ports/host-port.js'
import type { TrashEntry } from '../trash/entry.js'
import { listTrashDirSessionIds } from '../trash/ledger.js'
import { externalPresenceSnapshot, verifiedCopies, type ExternalCopies } from '../trash/external-sessions.js'
import type { OrphanReportWire } from '../../../shared/wire.js'
import type { CoreDeps } from '../../deps.js'
import { failureText, verbErrorText } from '../../errors.js'
import { measureMemberDir } from './permanent-removal.js'

/** 组里一个人的盘上身份（字节是**扫描那一刻**量的，清理时按目录重量一次，不拿这份快照冒充准数）。 */
export interface OrphanMember {
  readonly sessionId: string
  readonly projectDir: string
  readonly bytes: number
}

/** 一组无主子会话：根是那"父没了"的依赖子会话，`members` 是它的**传递闭包**（含根自己）。 */
export interface OrphanGroup {
  readonly externalCopies?: ExternalCopies
  readonly root: OrphanMember
  readonly parentSessionId: string
  readonly members: readonly OrphanMember[]
}

/** {@link orphanGroupsOf} 的中间形状：还没量字节的那一组（纯函数不碰盘）。 */
interface RawGroup {
  readonly root: SessionIdentity
  readonly parentSessionId: string
  readonly members: readonly [SessionIdentity, ...SessionIdentity[]]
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
export function orphanGroupsOf(corpus: readonly SessionIdentity[], otherSessionIds: readonly string[]): RawGroup[] {
  // 语料、回收站与外部会话共同保护父。闭包、防环与成组次序都在纯核心里。
  const known = [...corpus.map((session) => session.sessionId), ...otherSessionIds]
  return orphanRootsOf(corpus, known)
}

/** **纯扫描，不对账、不写清册行**（`/orphans` 声明为 pure）：清册行由调用方选好交进来（`/orphans` 交 raw 索引、
 *  `orphan-clean` 交对账后的行）；手工搬入 / 崩溃半途尚未成行的条目另按 `session-trash/` 目录名保护。
 *  `listSessions()` 回 `{ available: false }` 时**必须抛**：那是宿主的会话语料服务没挂，拿缺席当空语料会报"零条孤儿"的假话；
 *  `roots` 只收请求点名的组、**在量字节之前过滤**，否则点一组会把整个家所有孤儿的树都递归量一遍。 */
export async function loadOrphanGroups(
  deps: CoreDeps,
  /** 调用方选好并交来的清册行：`/orphans` 交 `read.rows()`，`orphan-clean` 交 `ledger.list()`。 */
  trash: readonly TrashEntry[],
  /** 只要这些根（两边都去 `session-` 前缀再比）；缺席 = 全量扫描。 */
  roots?: readonly string[],
): Promise<readonly OrphanGroup[]> {
  const verifyExternal = await externalPresenceSnapshot(deps.home)
  const read = await deps.host.listSessions()
  if (!read.available) {
    throw verbErrorText(
      'io',
      failureText('orphan-scan-unavailable'),
      '无主子会话扫描需要宿主的 sessionQuery.listSessions',
    )
  }
  const corpus = read.value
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
  const candidates = external.size ? corpus.filter((row) => !external.has(bareSessionId(row.sessionId))) : corpus
  const all = orphanGroupsOf(candidates, [
    ...trash.map((entry) => entry.sessionId),
    ...trashDirSessionIds,
    ...externalIds,
  ])
  const wanted = roots === undefined ? undefined : new Set(roots.map((root) => bareSessionId(root)))
  const groups = wanted === undefined ? all : all.filter((group) => wanted.has(bareSessionId(group.root.sessionId)))
  // 拍平测：组×成员合成一张任务表走同一道上限，不叠成 8×8×sizeOfDir(16) 的乘积并发。
  const flatMembers = groups.flatMap((group, groupIndex) => group.members.map((member) => ({ groupIndex, member })))
  const measured = await mapLimit(flatMembers, 16, async ({ member }): Promise<OrphanMember> => {
    const dir = await measureMemberDir(deps, member, 'absent')
    return {
      sessionId: member.sessionId,
      projectDir: member.projectDir,
      bytes: dir?.bytes ?? 0,
    }
  })
  const buckets: OrphanMember[][] = groups.map(() => [])
  flatMembers.forEach(({ groupIndex }, index) => {
    const item = measured[index]
    const bucket = buckets[groupIndex]
    if (item !== undefined && bucket !== undefined) bucket.push(item)
  })
  return groups.map((group, groupIndex) => {
    const [root, ...rest] = buckets[groupIndex] ?? []
    if (root === undefined) {
      throw new Error(`orphan group unexpectedly empty for parent ${group.parentSessionId}`)
    }
    return { root, parentSessionId: group.parentSessionId, members: [root, ...rest], externalCopies }
  })
}

/** 收成报告：根清单 + 闭包总数/总字节 + 失踪父的**去重计数** + 按项目目录分摊（按字节从多到少排）。 */
export function reportOrphans(groups: readonly OrphanGroup[]): OrphanReportWire {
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
    totalSessions,
    totalBytes,
    missingParents: new Set(groups.map((group) => bareSessionId(group.parentSessionId))).size,
    groups: [...projects].map(([projectDir, value]) => ({ projectDir, ...value })).sort((a, b) => b.bytes - a.bytes),
  }
}
