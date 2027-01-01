/**
 * 批量 `purge` / `orphan-clean`：一次批一扫的组计划、波次执行与批尾附件处理。
 * 共享件（信封、去重、波次、收口槽）在 `batch-shared.ts`，附件清理句柄在 `trash/attachment-removal.ts`。
 */
import { batchRead } from '../domain/batch-read.js'
import { removalCopies } from './removal-copies.js'
import { failureText, rollbackReason, trashEmpty, verbErrorText, withRollbackFailures } from '../../errors.js'
import type { ScopedRemovalDeps } from '../../deps.js'
import { bareSessionId } from '../domain/closure.js'
import type { SubagentMember } from '../../adapters/ports/host-port.js'
import { sessionDirForId, trashDirOf, type TrashEntry } from '../trash/entry.js'
import { externalCopyIds } from '../trash/external-sessions.js'
import {
  beginBatchAttachmentCleanup,
  type BatchAttachmentGroup,
  type BatchAttachmentSession,
  type BatchAttachmentSettlement,
} from '../trash/attachments.js'
import { createShrinkingView, type ShrinkingView } from '../trash/groups.js'
import type { AttachmentCleanupWire } from '../../../shared/wire.js'
import {
  checkPurgeRevision,
  manifestSessionIds,
  planEmpty,
  planOrphanRemoval,
  planTrashRemoval,
  plannedAttachmentDirs,
  purgeChanged,
  remainingPlan,
  strandedGuard,
  strandedMembersFrom,
  unsharedDescendants,
  type RemovalPlan,
} from './removal-plan.js'
import { executeRemoval, removalFailure, type RemovalExecutor, type RemovalStats } from './removal-execute.js'
import { readOrphanCandidates, orphanChanged, orphanGuard, type OrphanGroup } from './orphan-subagents.js'
import { writeProgress } from './write-progress.js'
import { remainingSegmentNotes } from '../trash/segment-notes.js'
import {
  BATCH_RUN_CONCURRENCY,
  chainsOf,
  receiptsOf,
  runWave,
  unique,
  verdictOf,
  type IdSlot,
  type StatsOutcome,
} from './batch-shared.js'
import type { ApplyOutcome } from '../../../shared/wire.js'

// 等待全库复核的计划也占内存。批量窗口只限制在途计划，I/O 仍使用普通写并发上限。
const REMOVAL_WINDOW = 256
const CHECK_IDLE_MS = 50

/** 等待全库复核的组交还 I/O 名额，让后续组也能到达检查点。只放行已经到达的组，
 * 慢端口阻塞时单独开下一轮。链内的下一个计划仍须等前一个彻底完成。 */
function removalRunner(deps: ScopedRemovalDeps, view?: ShrinkingView) {
  const removedDirs = new Set<string>()
  const readCopies = batchRead(() => removalCopies(deps))
  const checkStranded = strandedGuard(deps)
  const waiting: (() => void)[] = []
  let active = 0
  let round: { ready: Promise<void>; start: () => void; timer: NodeJS.Timeout } | undefined

  const enter = async () => {
    if (active < BATCH_RUN_CONCURRENCY) active++
    else await new Promise<void>((resolve) => waiting.push(resolve))
  }
  const leave = () => {
    const next = waiting.shift()
    if (next) next()
    else if (--active === 0) round?.start()
  }
  const together = async <T>(check: () => Promise<T>) => {
    if (!round) {
      let release: () => void
      const ready = new Promise<void>((resolve) => {
        release = resolve
      })
      const start = () => {
        clearTimeout(timer)
        round = undefined
        release()
      }
      // 只在迟迟没有新组到达时提前放行。正常由最后一个交还名额的组立即启动。
      const timer = setTimeout(start, CHECK_IDLE_MS)
      round = { ready, start, timer }
    } else round.timer.refresh()
    const { ready } = round
    leave()
    try {
      await ready
      return await check()
    } finally {
      await enter()
    }
  }
  return async (prepared: RemovalPlan) => {
    await enter()
    try {
      const plan = remainingPlan(prepared, removedDirs)
      const bound =
        plan.kind === 'orphan'
          ? { ...plan, recheck: (removed?: readonly string[]) => together(() => plan.recheck(removed)) }
          : plan
      const check = plan.kind === 'trash' ? checkStranded : undefined
      return await executeRemoval(deps, bound, {
        copies: () => together(() => readCopies()),
        onTrashRemoved: (id) => view?.takeRows([id]),
        onMemberRemoved: (dir) => removedDirs.add(dir),
        ...(check && { recheck: (current: RemovalPlan) => together(() => check(current)) }),
      })
    } finally {
      leave()
    }
  }
}

export async function applyPurge(
  deps: ScopedRemovalDeps,
  ids: readonly string[],
  revisions: ReadonlyMap<string, string> | undefined,
  snapshot?: readonly TrashEntry[],
): Promise<ApplyOutcome[]> {
  if (!revisions) throw purgeChanged()
  const wanted = unique(ids)
  const rows = snapshot ?? (await deps.ledger.list('write'))
  const view = createShrinkingView(rows)
  const results = await runPurgeBatch(deps, view, rows, wanted, revisions)
  const first = results[0]
  if (first?.ok && first.action === 'purge' && results.every((result) => result.ok)) {
    const preview = await remainingSegmentNotes(deps, rows, wanted).catch(() => undefined)
    if (preview) first.value.segmentNotes = preview
  }
  return results
}

/** 槽位落定与条目 tick 的唯一闸：done 与「已处理条数」同义（含失败条），每处收口都走它。 */
function closeSlot(slots: Map<number, IdSlot>, index: number, slot: IdSlot): void {
  slots.set(index, slot)
  writeProgress.advance()
}

/** 波次 1 的串行归组键：共享删除目录或归档解锁会话的计划必须串行，互不相交的组之间并发。 */
function removalChainKeys(plan: RemovalPlan): string[] {
  return [...plan.attachmentDirs, ...plan.unarchive.map((sessionId) => `unarchive:${bareSessionId(sessionId)}`)]
}

/** 第二波 fail-closed 守卫：补跑计划里的每个待删目录都必须进过批级附件扫描面。 */
function assertWave2Scanned(attachments: BatchAttachmentSession, dirs: readonly string[]): void {
  const unscanned = dirs.filter((dir) => !attachments.hasScannedDir(dir))
  if (unscanned.length > 0) {
    throw verbErrorText(
      'io',
      failureText('operation-failed', { cause: String(unscanned[0]) }),
      `第二波删除目录未进入批级附件扫描面：${unscanned[0]}`,
    )
  }
}

/** purge / orphan-clean 共用的波次与批尾驱动：一次附件扫描 → 波次 1 并发 → 波次 2 串行补跑 → 附件尾收口。 */
async function executeStatsWaves<Item extends { readonly index: number; readonly plan: RemovalPlan }>(
  action: 'purge' | 'orphan-clean',
  deps: ScopedRemovalDeps,
  wanted: readonly string[],
  slots: Map<number, IdSlot>,
  scan: readonly BatchAttachmentGroup[],
  prepared: readonly Item[],
  runItem: (item: Item) => Promise<RemovalStats>,
  runWave2: (attachments: BatchAttachmentSession) => Promise<void>,
): Promise<StatsOutcome[]> {
  const attachments = await beginBatchAttachmentCleanup(deps, scan, {
    onStart: () => writeProgress.step('attachments'),
  })
  await runWave(
    chainsOf(prepared, (item) => removalChainKeys(item.plan)),
    async (item) => {
      try {
        closeSlot(slots, item.index, { kind: 'done', stats: await runItem(item) })
      } catch (error) {
        closeSlot(slots, item.index, { kind: 'failed', error })
      }
    },
    REMOVAL_WINDOW,
  )
  await runWave2(attachments)
  const { byGroup } = await attachments.settle(
    wanted.map((id, index) => ({ id, verdict: verdictOf(slots.get(index)) })),
  )
  return receiptsOf(action, wanted, slots, byGroup)
}

/** `rows` 是整批只读一次的清册快照，`view` 按实际删除结果收缩。批量执行顺序见 ADR-0070。
 *  预裁决（`claimAll`，absent 裁决即落定、carried 挂起）→ 逐组计划 → 一次批一扫 → 波次 1 有界并发
 *  （组内串行不动）→ 第二波串行补跑（实况为准）→ 批尾附件尾 → 合成 per-id 回执。 */
export async function runPurgeBatch(
  deps: ScopedRemovalDeps,
  view: ShrinkingView,
  rows: readonly TrashEntry[],
  wanted: readonly string[],
  revisions: ReadonlyMap<string, string>,
  run: RemovalExecutor = removalRunner(deps, view),
): Promise<StatsOutcome[]> {
  const claims = view.claimAll(wanted)
  /** 整批只算一次「清册里的会话 id 集」：计划 / 挂起扫描都吃它，不再逐组重建（批量面的 n² 就在这里）。 */
  const manifestIds = manifestSessionIds(rows)
  const copies = await externalCopyIds(deps.home)
  const slots = new Map<number, IdSlot>()
  const freshParents: string[] = []
  const seenParents = new Set<string>()
  for (const claim of claims) {
    if (claim.verdict !== 'fresh') continue
    for (const row of claim.group) {
      if (seenParents.has(row.sessionId)) continue
      seenParents.add(row.sessionId)
      freshParents.push(row.sessionId)
    }
  }
  let batchMembers: Record<string, readonly SubagentMember[]> | undefined
  /** 批级读**成功但语料看不见**：逐组读也只会得到空成员（写侧只删父），不再各问一次。真读失败仍回退逐组。 */
  let corpusMissing = false
  if (freshParents.length > 0) {
    try {
      const read = await deps.host.subagentMembersOf(freshParents)
      if (read.available) batchMembers = await unsharedDescendants(deps, read.value, manifestIds, copies)
      else corpusMissing = true
    } catch {
      // 与逐组读同口径：这一趟读不出不整批炸，各组的计划会自己再问一次。
    }
  }
  const candidatesFor = (group: readonly TrashEntry[]): readonly SubagentMember[] | undefined => {
    if (corpusMissing) return []
    const read = batchMembers
    if (read === undefined) return undefined
    const ids = group.map((row) => row.sessionId)
    if (!ids.every((id) => Object.hasOwn(read, id))) return undefined
    return strandedMembersFrom(read, manifestIds, ids)
  }
  const prepared: Array<{ readonly index: number; readonly id: string; readonly plan: RemovalPlan }> = []
  for (const [index, claim] of claims.entries()) {
    if (claim.verdict === 'absent') {
      closeSlot(slots, index, { kind: 'failed', error: trashEmpty(claim.id) })
      continue
    }
    if (claim.verdict === 'carried') continue
    try {
      const plan = await planTrashRemoval(deps, rows, claim.group, manifestIds, candidatesFor(claim.group), copies)
      checkPurgeRevision(plan, revisions.get(claim.id))
      prepared.push({ index, id: claim.id, plan })
    } catch (error) {
      closeSlot(slots, index, { kind: 'failed', error })
    }
  }
  const plannedDirs = new Set(prepared.flatMap((item) => item.plan.attachmentDirs))
  const carriedScan: BatchAttachmentGroup[] = []
  const scannedGroups = new Map<string, boolean>()
  const incompleteIds = new Set<string>()
  for (const claim of claims) {
    if (claim.verdict !== 'carried') continue
    const group = view.originalGroup(claim.id)
    if (group.every((row) => plannedDirs.has(trashDirOf(row.id, deps.home)))) continue
    const key = group
      .map((row) => row.id)
      .sort()
      .join('\u0000')
    let complete = scannedGroups.get(key)
    if (complete === undefined) {
      const planned = await plannedAttachmentDirs(deps, rows, group, manifestIds, copies)
      carriedScan.push({ id: claim.id, dirs: planned.dirs })
      complete = planned.complete
      scannedGroups.set(key, complete)
    }
    if (!complete) incompleteIds.add(claim.id)
  }
  const scan: readonly BatchAttachmentGroup[] = [
    ...prepared.map((item) => ({ id: item.id, dirs: item.plan.attachmentDirs })),
    ...carriedScan,
  ]
  return await executeStatsWaves(
    'purge',
    deps,
    wanted,
    slots,
    scan,
    prepared,
    async (item) => {
      const stats = await run(item.plan)
      view.takeRows(item.plan.trash.map((row) => row.entry.id))
      return stats
    },
    async (attachments) => {
      for (const [index, claim] of claims.entries()) {
        if (claim.verdict !== 'carried') continue
        const again = view.claim(claim.id)
        if (again.verdict === 'carried') {
          closeSlot(slots, index, { kind: 'carried' })
          continue
        }
        if (again.verdict === 'absent') {
          closeSlot(slots, index, { kind: 'failed', error: trashEmpty(claim.id) })
          continue
        }
        if (incompleteIds.has(claim.id)) {
          closeSlot(slots, index, {
            kind: 'failed',
            error: verbErrorText(
              'io',
              failureText('operation-failed', { cause: claim.id }),
              `批级附件扫描读不出这一组的盘上后代：${claim.id}`,
            ),
          })
          continue
        }
        try {
          const plan = await planTrashRemoval(deps, rows, again.group, manifestIds, undefined, copies)
          checkPurgeRevision(plan, revisions.get(claim.id))
          const removalDirs = [
            ...plan.trash.filter((row) => row.identity !== undefined).map((row) => row.dir),
            ...plan.members.map((member) => member.dir),
          ]
          assertWave2Scanned(attachments, removalDirs)
          const stats = await run(plan)
          view.takeRows(plan.trash.map((row) => row.entry.id))
          closeSlot(slots, index, { kind: 'done', stats })
        } catch (error) {
          closeSlot(slots, index, { kind: 'failed', error })
        }
      }
    },
  )
}

/**
 * 清一批无主子会话（父已被彻底删掉、孩子还留在 `sessions/` 里的那些）。
 */
export async function applyOrphanClean(
  deps: ScopedRemovalDeps,
  ids: readonly string[],
  revisions: ReadonlyMap<string, string> | undefined,
): Promise<StatsOutcome[]> {
  const wanted = unique(ids)
  const { all, externalCopies } = await readOrphanCandidates(deps, await deps.ledger.list('write'))
  const byRoot = new Map(all.map((group) => [bareSessionId(group.root.sessionId), group]))
  const guard = orphanGuard(deps)
  const run = removalRunner(deps)
  const prepare = (group: OrphanGroup, id: string) =>
    planOrphanRemoval(deps, group.members, (members) => guard(group, members, revisions?.get(id)), externalCopies)
  const slots = new Map<number, IdSlot>()
  const prepared: Array<{
    readonly index: number
    readonly id: string
    readonly bare: string
    readonly plan: RemovalPlan
  }> = []
  const deferred: Array<{
    readonly index: number
    readonly id: string
    readonly bare: string
    readonly group: OrphanGroup
  }> = []
  const seenRoots = new Set<string>()
  for (const [index, id] of wanted.entries()) {
    const bare = bareSessionId(id)
    const group = byRoot.get(bare)
    if (group === undefined) {
      closeSlot(slots, index, {
        kind: 'failed',
        error: orphanChanged(id),
      })
      continue
    }
    if (seenRoots.has(bare)) {
      deferred.push({ index, id, bare, group })
      continue
    }
    seenRoots.add(bare)
    try {
      prepared.push({
        index,
        id,
        bare,
        plan: await prepare(group, id),
      })
    } catch (error) {
      closeSlot(slots, index, { kind: 'failed', error })
    }
  }
  const scannedRoots = new Set(prepared.map((item) => item.bare))
  const scan: BatchAttachmentGroup[] = prepared.map((item) => ({ id: item.id, dirs: item.plan.attachmentDirs }))
  for (const item of deferred) {
    if (scannedRoots.has(item.bare)) continue
    scannedRoots.add(item.bare)
    scan.push({
      id: item.id,
      dirs: item.group.members.map((member) => sessionDirForId(member.projectDir, member.sessionId, deps.home)),
    })
  }
  const succeededRoots = new Set<string>()
  return await executeStatsWaves(
    'orphan-clean',
    deps,
    wanted,
    slots,
    scan,
    prepared,
    async (item) => {
      const stats = await run(item.plan)
      succeededRoots.add(item.bare)
      return stats
    },
    async (attachments) => {
      for (const item of deferred) {
        if (succeededRoots.has(item.bare)) {
          closeSlot(slots, item.index, { kind: 'carried' })
          continue
        }
        try {
          const plan = await prepare(item.group, item.id)
          assertWave2Scanned(attachments, plan.attachmentDirs)
          const stats = await run(plan)
          closeSlot(slots, item.index, { kind: 'done', stats })
          succeededRoots.add(item.bare)
        } catch (error) {
          closeSlot(slots, item.index, { kind: 'failed', error })
        }
      }
    },
  )
}

/** 清空返回整站读数和批尾附件合计。 */
export interface EmptyBatchResult {
  readonly removed: number
  readonly freedBytes: number
  readonly attachments: AttachmentCleanupWire
}

export async function runEmptyBatch(
  deps: ScopedRemovalDeps,
  rows: readonly TrashEntry[],
  revision: string,
): Promise<EmptyBatchResult> {
  // 清空一趟也报进度：身份就是当时那些行的 id、总数 = 当时行数，落定必回 idle。
  writeProgress.begin(
    'empty',
    rows.map((row) => row.id),
    rows.length,
  )
  try {
    const plan = await planEmpty(deps, rows, revision)
    const attachments = await beginBatchAttachmentCleanup(deps, [{ id: 'empty', dirs: plan.attachmentDirs }], {
      onStart: () => writeProgress.step('attachments'),
    })
    const outcome = await executeRemoval(deps, plan, { onRowDone: () => writeProgress.advance() }).then(
      (stats) => ({ ok: true as const, stats }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    let settled: BatchAttachmentSettlement
    try {
      settled = await attachments.settle([{ id: 'empty', verdict: outcome.ok ? 'ok' : 'failed' }])
    } catch (tailError) {
      if (outcome.ok) throw removalFailure(tailError, outcome.stats)
      throw withRollbackFailures(outcome.error, [rollbackReason('附件尾失败', tailError)])
    }
    if (!outcome.ok) throw outcome.error
    return { removed: outcome.stats.removed, freedBytes: outcome.stats.freedBytes, attachments: settled.total }
  } finally {
    writeProgress.finish()
  }
}
