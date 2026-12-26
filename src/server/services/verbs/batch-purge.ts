/**
 * 批量 `purge` / `orphan-clean`：一次批一扫的组计划、波次执行与批尾附件处理。
 * 共享件（信封、去重、波次、收口槽）在 `batch-shared.ts`，附件清理句柄在 `trash/attachment-removal.ts`。
 */
import { failureText, trashEmpty, verbErrorText } from '../../errors.js'
import type { ScopedRemovalDeps } from '../../deps.js'
import { bareSessionId } from '../domain/closure.js'
import type { SubagentMember } from '../../adapters/ports/host-port.js'
import { sessionDirForId, trashDirOf, type TrashEntry } from '../trash/entry.js'
import { externalCopyIds } from '../trash/external-sessions.js'
import {
  beginBatchAttachmentCleanup,
  type BatchAttachmentGroup,
  type BatchAttachmentSession,
} from '../trash/attachments.js'
import {
  executeRemoval,
  manifestSessionIds,
  planOrphanRemoval,
  planTrashRemoval,
  plannedAttachmentDirs,
  strandedMembersFrom,
  unsharedDescendants,
  createTrashScope,
  type RemovalPlan,
  type RemovalStats,
  type TrashScope,
} from './permanent-removal.js'
import { loadOrphanGroups, type OrphanGroup } from './orphan-subagents.js'
import { writeProgress } from './write-progress.js'
import { remainingSegmentNotes } from './segment-notes.js'
import { chainsOf, receiptsOf, runWave, unique, verdictOf, type IdSlot, type StatsOutcome } from './batch-shared.js'
import type { ApplyOutcome } from '../../../shared/wire.js'

export async function applyPurge(deps: ScopedRemovalDeps, ids: readonly string[]): Promise<ApplyOutcome[]> {
  const wanted = unique(ids)
  const rows = await deps.ledger.list()
  // 删的能力不在作用域手里（类型面也够不着 `removeDir`），按调用点注入执行器。
  const scope = createTrashScope(rows, (plan) => executeRemoval(deps, plan))
  const results = await runPurgeBatch(deps, scope, rows, wanted)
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
  )
  await runWave2(attachments)
  const { byGroup } = await attachments.settle(
    wanted.map((id, index) => ({ id, verdict: verdictOf(slots.get(index)) })),
  )
  return receiptsOf(action, wanted, slots, byGroup)
}

/** `applyPurge` 的批驱动核：`rows` 是整批只读一次的清册快照，`scope` 持同批收缩视图（多条共用一个作用域的
 *  用例也走它——作用域的 carried/收缩语义就是在这份视图上长出来的）。执行形态四步（ADR-0070）：
 *  预裁决（`claimAll`，absent 裁决即落定、carried 挂起）→ 逐组计划 → 一次批一扫 → 波次 1 有界并发
 *  （组内串行不动）→ 第二波串行补跑（实况为准）→ 批尾附件尾 → 合成 per-id 回执。 */
export async function runPurgeBatch(
  deps: ScopedRemovalDeps,
  scope: TrashScope,
  rows: readonly TrashEntry[],
  wanted: readonly string[],
): Promise<StatsOutcome[]> {
  const claims = scope.claimAll(wanted)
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
      if (read.available) batchMembers = await unsharedDescendants(deps, read.value, copies)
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
      prepared.push({
        index,
        id: claim.id,
        plan: await planTrashRemoval(deps, rows, claim.group, manifestIds, candidatesFor(claim.group), copies),
      })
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
    const group = scope.originalGroup(claim.id)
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
    (item) => scope.runGroup(item.plan),
    async (attachments) => {
      for (const [index, claim] of claims.entries()) {
        if (claim.verdict !== 'carried') continue
        const again = scope.claim(claim.id)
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
          const removalDirs = [
            ...plan.trash.filter((row) => row.present).map((row) => row.dir),
            ...plan.members.map((member) => member.dir),
          ]
          assertWave2Scanned(attachments, removalDirs)
          closeSlot(slots, index, { kind: 'done', stats: await scope.runGroup(plan) })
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
export async function applyOrphanClean(deps: ScopedRemovalDeps, ids: readonly string[]): Promise<ApplyOutcome[]> {
  const wanted = unique(ids)
  const groups = await loadOrphanGroups(deps, await deps.ledger.list(), wanted)
  return await runOrphanBatch(deps, groups, wanted)
}

/** `applyOrphanClean` 的批驱动核：与 purge 共用同一条波次与附件尾驱动。 */
export async function runOrphanBatch(
  deps: ScopedRemovalDeps,
  groups: readonly OrphanGroup[],
  wanted: readonly string[],
): Promise<StatsOutcome[]> {
  const byRoot = new Map(groups.map((group) => [bareSessionId(group.root.sessionId), group]))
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
        error: verbErrorText('not-found', failureText('session-missing', { id }), `不再是可清理的无主子会话：${id}`),
      })
      continue
    }
    if (seenRoots.has(bare)) {
      deferred.push({ index, id, bare, group })
      continue
    }
    seenRoots.add(bare)
    try {
      prepared.push({ index, id, bare, plan: await planOrphanRemoval(deps, group.members, group.externalCopies) })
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
      const stats = await executeRemoval(deps, item.plan)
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
          const plan = await planOrphanRemoval(deps, item.group.members, item.group.externalCopies)
          assertWave2Scanned(attachments, plan.attachmentDirs)
          closeSlot(slots, item.index, { kind: 'done', stats: await executeRemoval(deps, plan) })
          succeededRoots.add(item.bare)
        } catch (error) {
          closeSlot(slots, item.index, { kind: 'failed', error })
        }
      }
    },
  )
}
