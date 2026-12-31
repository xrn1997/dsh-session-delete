import { sessionDirForId, type TrashEntry } from '../trash/entry.js'
import type { DeleteSessionDeps } from '../../deps.js'
import { failureText, verbErrorText, withRollbackFailures } from '../../errors.js'
import { bareSessionId } from '../domain/closure.js'
import { mapLimit } from '../domain/map-limit.js'
import {
  attempt,
  ledgerFailure,
  moveEntryToTrash,
  moveGroup,
  prepareTrashRoot,
  rollbackJournals,
  type EntryMoveBatch,
  type Journal,
} from './member-move.js'
import { assertNoLive } from '../trash/live-admission.js'
import type { SubagentMember } from '../../adapters/ports/host-port.js'
import { writeProgress } from './write-progress.js'
import type { ManifestBatch } from '../trash/manifest.js'
import {
  confirmedMove,
  filterChanged,
  prepareDeleteGroups,
  type FilterMoveChecks,
  type VerifiedDeleteScope,
} from './delete-groups.js'
import type { FilterPreviewGuard } from '../../../shared/routes.js'
import { verbCodeOf, type ApplyOutcome } from '../../../shared/wire.js'
import {
  BATCH_RUN_CONCURRENCY,
  chainsOf,
  createSessionCarried,
  entryReceipts,
  preAdjudicateSession,
  runWave,
  unique,
  type EntrySlot,
} from './batch-shared.js'
interface DeleteResult {
  readonly entry: TrashEntry
  /** 这一次真的搬进回收站的成员（父 + 盘上存在的孩子）；批量层用它建同批已带走集。 */
  readonly group: readonly TrashEntry[]
}

export interface ApplyDeleteOptions {
  readonly filterGuard?: FilterPreviewGuard
  readonly verifiedScope?: VerifiedDeleteScope
}

/** 批尾撤销时交回实际搬回去的清册 id。仍留在回收站的目录必须保留其登记（模块私有）。 */
type CommitRollback = (restored: string[]) => Promise<never>

/** `applyDelete` 为组内搬移准备的批级上下文。单条与多条共用预取表和根目录闸。 */
interface MoveExecution {
  readonly kids?: readonly SubagentMember[]
  /** 键存在即表示已核对（值为 `undefined` = 已核对为缺失，不再回查宿主）；消除 `projectDirVerified` 与重复标题字段。 */
  readonly projects: ReadonlyMap<string, string | undefined>
  readonly titles: ReadonlyMap<string, string>
  readonly ensureTrashRoot: () => Promise<void>
  readonly manifestBatch?: ManifestBatch
  readonly onCommitFailure?: (rollback: CommitRollback) => void
  readonly confirm?: FilterMoveChecks
  readonly deferred?: { gone: Set<string>; back: Set<string> }
}

/** 组里的一个成员（父自己也是一个成员）。 */
interface Member {
  sessionId: string
  /** 父的由宿主的项目目录面给出；孩子的由端口随记录一起交回来（同一个 `projectKey` 算法）。 */
  projectDir: string
}

/**
 * **移入回收站**（线上动作名仍是 `delete`），**按组走**：用户点掉一条父会话时宿主把 `origin:"subagent"` / `"side"` 的孩子藏了 ⇒ 那些目录既看不见也继续占字节，
 * 所以父在盘上的孩子一起搬进来，各自一行，清册用 `parentEntryId` 记归属。
 *
 * 三段，顺序承重（成员循环与整组回滚住 `verbs/member-move.ts`）：
 * ① **先点组、先验活体**（一个字节都不写）：任一成员在跑就整组拒绝，不替用户终止活体，也不留半套；
 * ② **逐个搬**：每个成员一份 `journal`（`verbs/member-move.ts`），搬不动时它自己退回已做成的步骤；
 * ③ **组级回滚**：某成员搬不动时把已搬进去的按相反顺序退回原处，失败照抛——不留"半组在回收站、半组在原地"。
 *
 * `applyDelete` 按每组实际搬走的成员裁决后续请求和计数。
 */
async function moveOneSession(deps: DeleteSessionDeps, sessionId: string, exec: MoveExecution): Promise<DeleteResult> {
  const presence = deps.presence
  let kids: readonly SubagentMember[]
  if (exec.kids !== undefined) {
    kids = exec.kids
  } else {
    // 语料看不见（`available: false`）⇒ 只删父：写侧只许降级，盘上残留留给 `GET /orphans` 兜底。
    const read = await deps.host.subagentMembersOf([sessionId])
    kids = read.available ? (read.value[sessionId] ?? []) : []
  }

  const parentProjectDir = exec.projects.has(sessionId)
    ? exec.projects.get(sessionId)
    : await deps.host.projectDirOf(sessionId)
  if (parentProjectDir === undefined) {
    throw verbErrorText(
      'not-found',
      failureText('session-missing', { id: sessionId }),
      `宿主的持久化里没有这个会话：${sessionId}`,
    )
  }

  const groupIds = [sessionId, ...kids.map((kid) => kid.sessionId)]
  await assertNoLive(deps.host, groupIds)

  const parentDir = sessionDirForId(parentProjectDir, sessionId, deps.home)
  if (!(await deps.fs.exists(parentDir))) {
    throw verbErrorText(
      'not-found',
      failureText('session-dir-missing', { path: parentDir }),
      `会话目录不存在：${parentDir}`,
    )
  }
  const parent: Member = { sessionId, projectDir: parentProjectDir }
  const members: Member[] = [parent]
  for (const kid of kids) {
    if (await deps.fs.exists(sessionDirForId(kid.projectDir, kid.sessionId, deps.home))) {
      members.push({ sessionId: kid.sessionId, projectDir: kid.projectDir })
    }
  }

  for (const member of members) exec.confirm?.admit(member.sessionId)
  const deletedAt = deps.now()
  const journals: Journal[] = []
  const onCommitFailure = exec.onCommitFailure
  const batch: EntryMoveBatch = {
    ensureTrashRoot: exec.ensureTrashRoot,
    ...(exec.manifestBatch === undefined ? {} : { manifestBatch: exec.manifestBatch }),
    ...(exec.deferred === undefined ? {} : { deferred: exec.deferred }),
  }
  if (onCommitFailure !== undefined) {
    batch.onFailure = (cause) =>
      onCommitFailure((restored) => {
        batch.restored = restored
        return rollbackJournals(journals, ledgerFailure(cause))
      })
  }
  const group: TrashEntry[] = []
  const rootEntry = await moveGroup<Member, TrashEntry>({
    journals,
    root: parent,
    followers: members.slice(1),
    move: async (member, rootResult) => {
      const parentEntryId = rootResult?.id
      const recheckIds = rootResult === undefined ? groupIds : [member.sessionId]
      const prefetchedTitle = exec.titles.get(member.sessionId)
      const move = await moveEntryToTrash(
        deps,
        presence,
        {
          member,
          deletedAt,
          recheckIds,
          ...(parentEntryId === undefined ? {} : { parentEntryId }),
          ...(prefetchedTitle === undefined ? {} : { prefetchedTitle }),
          kind: 'ordinary',
          confirm: exec.confirm,
        },
        batch,
      )
      group.push(move.entry)
      return { journal: move.journal, result: move.entry }
    },
  })
  return { entry: rootEntry, group }
}

/** 已搬成的组目录互斥。组间沿用批量并发上限，组内仍按日志倒序撤销。 */
async function rollbackUncommitted(
  deps: DeleteSessionDeps,
  rollbacks: ReadonlyMap<number, CommitRollback>,
  slots: Map<number, EntrySlot>,
  wanted: readonly string[],
): Promise<void> {
  const groups = await mapLimit([...rollbacks], BATCH_RUN_CONCURRENCY, async ([index, rollback]) => {
    const slot = slots.get(index)
    if (slot?.kind !== 'done') return undefined
    const restored: string[] = []
    try {
      return await rollback(restored)
    } catch (error) {
      return { index, error, restored, sessionIds: slot.group.map((row) => row.sessionId) }
    }
  })
  const ids = groups.flatMap((group) => group?.restored ?? [])
  const failures = ids.length === 0 ? [] : await attempt('清册行摘除失败', () => deps.ledger.removeMany(ids))
  const failedMembers = new Map<string, EntrySlot>()
  for (const group of groups) {
    if (group === undefined) continue
    const error =
      group.restored.length > 0 && failures.length > 0 ? withRollbackFailures(group.error, failures) : group.error
    const failed = { kind: 'failed', error } as const
    slots.set(group.index, failed)
    for (const id of group.sessionIds) failedMembers.set(bareSessionId(id), failed)
  }
  for (const [index, id] of wanted.entries()) {
    const failed = failedMembers.get(bareSessionId(id))
    if (failed !== undefined && slots.get(index)?.kind === 'carried') slots.set(index, failed)
  }
}

/** 批量移入回收站（批原生入口）：清册缓冲、延迟离场通告与批尾撤销全部收在本模块内部。 */
export async function applyDelete(
  deps: DeleteSessionDeps,
  ids: readonly string[],
  options: ApplyDeleteOptions = {},
): Promise<ApplyOutcome[]> {
  const { filterGuard, verifiedScope } = options
  const wanted = unique(ids)
  const { scan, prefetchedRows, ownership } = await prepareDeleteGroups(
    deps,
    wanted,
    filterGuard !== undefined,
    verifiedScope,
  )
  const confirm =
    filterGuard === undefined
      ? undefined
      : confirmedMove(wanted, filterGuard, await deps.host.workspaceSessionIds(), ownership, deps.host)
  const manifestBatch = wanted.length > 1 ? deps.ledger.beginBatch() : undefined
  const deferred = wanted.length > 1 ? { gone: new Set<string>(), back: new Set<string>() } : undefined
  let trashBareIds: Set<string> | undefined
  let trashLoadAttempt: Promise<Set<string>> | undefined
  const alreadyInTrash = async (sessionId: string): Promise<boolean> => {
    if (wanted.length <= 1) return false
    if (trashBareIds === undefined) {
      trashLoadAttempt ??= deps.ledger.raw().then((rows) => new Set(rows.map((row) => bareSessionId(row.sessionId))))
      try {
        trashBareIds = await trashLoadAttempt
      } finally {
        trashLoadAttempt = undefined
      }
    }
    return trashBareIds.has(bareSessionId(sessionId))
  }
  const table = preAdjudicateSession(wanted, scan.moved)
  const carried = createSessionCarried()
  let trashRootAttempt: Promise<void> | undefined
  const ensureTrashRoot = async (): Promise<void> => {
    if (trashRootAttempt !== undefined) return await trashRootAttempt
    const attemptDir = prepareTrashRoot(deps)
    trashRootAttempt = attemptDir
    try {
      await attemptDir
    } catch (error) {
      if (trashRootAttempt === attemptDir) trashRootAttempt = undefined
      throw error
    }
  }
  // 统一批内项目目录表与标题表：存在即视为已核对（无需 `projectDirVerified` 或双份标题格）。
  const projects = new Map<string, string | undefined>()
  const titles = new Map<string, string>()
  if (prefetchedRows !== undefined) {
    for (const [id, row] of prefetchedRows) {
      projects.set(id, row.projectDir)
      titles.set(id, row.title)
    }
  }
  if (verifiedScope !== undefined) {
    for (const [id, projectDir] of verifiedScope.projects) projects.set(id, projectDir)
    for (const [id, title] of verifiedScope.titles) titles.set(id, title)
  }
  const slots = new Map<number, EntrySlot>()
  const rollbacks = new Map<number, CommitRollback>()
  const settle = async (index: number, id: string) => {
    try {
      if (carried.claim(id).verdict === 'carried') {
        slots.set(index, { kind: 'carried' })
        return
      }
      const kids = scan.kidsByParent?.get(id)
      if (confirm !== undefined && kids === undefined) throw filterChanged(id)
      const { entry, group } = await moveOneSession(deps, id, {
        ensureTrashRoot,
        projects,
        titles,
        ...(confirm === undefined ? {} : { confirm }),
        ...(kids === undefined ? {} : { kids }),
        ...(manifestBatch === undefined
          ? {}
          : {
              manifestBatch,
              onCommitFailure: (rollback) => rollbacks.set(index, rollback),
            }),
        ...(deferred === undefined ? {} : { deferred }),
      })
      for (const row of group) carried.take(row.sessionId)
      slots.set(index, { kind: 'done', entry, group })
    } catch (error) {
      if (verbCodeOf(error) === 'not-found') {
        try {
          if (await alreadyInTrash(id)) {
            slots.set(index, { kind: 'carried' })
            return
          }
        } catch {
          // 清册 raw 读失败不中断同批其余条目：原 not-found 错误照常落进本条失败槽。
        }
      }
      slots.set(index, { kind: 'failed', error })
    } finally {
      writeProgress.advance()
    }
  }
  const finish = async (): Promise<void> => {
    await manifestBatch?.flush()
    if (rollbacks.size > 0) await rollbackUncommitted(deps, rollbacks, slots, wanted)
    if (deferred === undefined) return
    if (deferred.gone.size > 0) await deps.presence.announceRemovedMany(deferred.gone)
    if (deferred.back.size > 0) await deps.presence.announceRestored([...deferred.back])
  }

  const wave1 = wanted.flatMap((id, index) => (table[index]?.verdict === 'fresh' ? [{ id, index }] : []))
  try {
    await runWave(
      chainsOf(wave1, ({ id }) => (scan.raw.get(id) ?? [id]).map(bareSessionId)),
      (item) => settle(item.index, item.id),
    )
    for (const [index, id] of wanted.entries()) {
      if (table[index]?.verdict === 'carried') await settle(index, id)
    }
  } catch (error) {
    await finish().catch(() => undefined)
    throw error
  }
  await finish()
  return entryReceipts('delete', wanted, slots)
}
