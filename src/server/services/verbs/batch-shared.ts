/**
 * 批量写动作的共享件：信封装配、去重、波次调度、per-id 收口槽、附件读数合成与 carried 预裁决。
 * 批驱动本身按动作分在 `batch-delete.ts` / `batch-purge.ts`；`batch.ts` 是对外入口。
 */
import { failureText, toRemoteFailure, verbErrorText } from '../../errors.js'
import { bareSessionId, firstByBare } from '../domain/closure.js'
import { createShrinkingView, type GroupClaim, type IdGroupClaim } from '../trash/groups.js'
import { mapLimit } from '../domain/map-limit.js'
import { writeProgress } from './write-progress.js'
import {
  ATTACHMENT_SKIPPED_SEPARATOR,
  FAILURE_DETAILS_ATTACHMENTS_KEY,
  isApplyOutcomeOf,
  type ApplyOutcome,
  type ApplyValueByAction,
  type AttachmentCleanupWire,
} from '../../../shared/wire.js'
import type { ApplyAction } from '../../../shared/routes.js'
import type { AttachmentTailResult, RemovalStats } from './permanent-removal.js'
import type { BatchAttachmentPlan } from '../trash/attachments.js'
import { unreadableCandidatesReason, unreadableObjectsReason } from '../trash/attachments.js'
import type { TrashEntry } from '../trash/entry.js'

export function assembleOutcome<A extends ApplyAction>(
  outcome: unknown,
  action: A,
  id: string,
): Extract<ApplyOutcome, { action: A }> {
  if (!isApplyOutcomeOf(outcome, action)) {
    throw verbErrorText('io', failureText('operation-failed', { cause: id }), `信封装配不合形：${id}`)
  }
  return outcome
}

export function failure<A extends ApplyAction>(
  id: string,
  action: A,
  error: unknown,
  attachments?: AttachmentCleanupWire,
): Extract<ApplyOutcome, { action: A }> {
  const remote = toRemoteFailure(error)
  return assembleOutcome(
    {
      id,
      action,
      ok: false,
      // 失败条自己的附件读数挂 `details.attachments`（与成功回执同格、同 schema，键名住 wire 的常量）：
      // 原有 details 键保留（孤儿清理的部分回执住那几格），只加不替。
      error:
        attachments === undefined
          ? remote
          : { ...remote, details: { ...remote.details, [FAILURE_DETAILS_ATTACHMENTS_KEY]: attachments } },
    },
    action,
    id,
  )
}

/** 按动作收窄的成功支（判别联合要的是**字面量**）。 */
export function success<A extends ApplyAction>(
  id: string,
  action: A,
  value: ApplyValueByAction[A],
): Extract<ApplyOutcome, { action: A }> {
  return assembleOutcome({ id, action, ok: true, value }, action, id)
}

/** 去重且保持输入顺序（重复 id 跑第二遍是"幂等成功"的伪装，不该发生）。 */
export function unique(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * 一条 id 一条结果的单条循环（`unarchive` 用）：动词只收一个 id、只吐一条结果；`try/catch` 在这一处，
 * 失败不传染下一条。波次驱动的收口槽是同一条单条语义的并发形（claim → 跑或 carried、失败不传染、每条 tick 一次）。
 */
export async function forEachId<A extends ApplyAction>(
  action: A,
  ids: readonly string[],
  run: (id: string) => Promise<ApplyValueByAction[A]>,
): Promise<ApplyOutcome[]> {
  const outcomes: ApplyOutcome[] = []
  for (const id of unique(ids)) {
    try {
      outcomes.push(success(id, action, await run(id)))
    } catch (error) {
      outcomes.push(failure(id, action, error))
    } finally {
      // 每条（含失败条）结尾 tick 一次：done 与「已处理条数」同义，不是「成功条数」。
      writeProgress.advance()
    }
  }
  return outcomes
}

/** 波次 1 的批内有界并发（`batch.ts` 自己的旋钮，仿 `VISIBLE_MEASURE_CONCURRENCY` 的注释口径）：同一批里
 *  同时在跑的条目上限。**组内串行不动**：实况会碰同一处的一组条目串成一条组按输入序串行跑（双搬红线不许赌
 *  预测对），互不相交的组之间才放开并发。 */
export const BATCH_RUN_CONCURRENCY = 16

/**
 * 波次 1 的调度单元：`keysOf` 交出这条实况会碰的点（delete 是语料闭包的裸会话 id，purge / orphan-clean 是
 * 计划会删的目录）。碰同一点的条目并成一条「组」（连通分量），**组内保持输入序**——组内与单条串行执行同语义、
 * 一格不动；组与组之间由 {@link runWave} 有界并发。
 */
export function chainsOf<T>(items: readonly T[], keysOf: (item: T) => readonly string[]): T[][] {
  // 并查集归连通分量；归堆按输入序，链内顺序即输入序。
  const parent = items.map((_, index) => index)
  const find = (index: number): number => {
    const up = parent[index] ?? index
    if (up === index) return index
    const root = find(up)
    parent[index] = root
    return root
  }
  const byKey = new Map<string, number>()
  items.forEach((item, index) => {
    for (const key of keysOf(item)) {
      const seen = byKey.get(key)
      if (seen === undefined) {
        byKey.set(key, index)
        continue
      }
      const a = find(index)
      const b = find(seen)
      if (a !== b) parent[a] = b
    }
  })
  const chains: T[][] = []
  const slot = new Map<number, number>()
  items.forEach((item, index) => {
    const root = find(index)
    let at = slot.get(root)
    if (at === undefined) {
      at = chains.length
      slot.set(root, at)
      chains.push([])
    }
    chains[at]?.push(item)
  })
  return chains
}

/** 波次 1：组与组之间有界并发（`BATCH_RUN_CONCURRENCY`）、组内按输入序串行；`settle` 自己收口（含失败条 tick）。 */
export async function runWave<T>(chains: readonly (readonly T[])[], settle: (item: T) => Promise<void>): Promise<void> {
  await mapLimit(chains, BATCH_RUN_CONCURRENCY, async (chain) => {
    for (const item of chain) await settle(item)
  })
}

/** delete / restore 的 per-id 收口槽（回执合成前的中间形）：carried 幂等 null、failed 带原始错误、done 带
 *  这一条自己的清册行（restore 另带这一组的会话 id 供批尾通告；delete 不用那一格）。 */
export type EntrySlot =
  | { readonly kind: 'carried' }
  | { readonly kind: 'failed'; readonly error: unknown }
  | { readonly kind: 'done'; readonly entry: TrashEntry; readonly sessionIds: readonly string[] }

/** delete / restore 的逐条信封合成（输入序）：carried 回幂等 null、失败折错误对象、成功带清册行。 */
export function entryReceipts(
  action: 'delete' | 'restore',
  ids: readonly string[],
  slots: ReadonlyMap<number, EntrySlot>,
): ApplyOutcome[] {
  return ids.map((id, index): ApplyOutcome => {
    const slot = slots.get(index)
    if (slot === undefined) {
      return failure(
        id,
        action,
        verbErrorText('io', failureText('operation-failed', { cause: id }), `批执行没有落定：${id}`),
      )
    }
    if (slot.kind === 'failed') return failure(id, action, slot.error)
    if (slot.kind === 'carried') return success(id, action, null)
    if (action === 'delete' && slot.sessionIds.length > 1)
      return success(id, action, { ...slot.entry, movedCount: slot.sessionIds.length })
    return success(id, action, slot.entry)
  })
}

/** 批级实况读缺席（语料看不见 / 真读失败）时的组判据：人人同一个键 ⇒ 整批退成一条组（串行）。 */
export type IdSlot =
  | { readonly kind: 'carried' }
  | { readonly kind: 'failed'; readonly error: unknown }
  | { readonly kind: 'done'; readonly stats: RemovalStats }

/** 收口槽 → 合成层的裁决面；没落定按 failed 算（`receiptsOf` 的兜底同口径）。 */
export function verdictOf(slot: IdSlot | undefined): 'ok' | 'failed' | 'carried' {
  if (slot === undefined) return 'failed'
  if (slot.kind === 'done') return 'ok'
  return slot.kind === 'carried' ? 'carried' : 'failed'
}

/**
 * per-id 附件读数合成（批级尾 → 逐条信封的 `attachments` 格）：`byGroup` 按**组归属**（计划期先到先得）
 * 拆回各条——ok 支挂进自己的成功回执，失败支挂进自己 `error.details` 的同一格。对象读数不冒领别的条的
 * 回执；执行级「谁删了哪组目录」的第二本账本层不加，组归属就是这本账。carried 幂等支不带 `attachments`
 * （那一趟没有读数，缺席与 0 是两件事）。skipped 逐组归因——候选日志 / 对象 stat 的读不出只落**自己组**
 * 的载体（不串台）；全批共享的两段（证明失败、执行期复核失败）按三档落点——先落有对象要删的组，
 * 没有这种组时落有候选附件的组（不误挂 `absent` / 无候选组），连候选都没有才全挂
 * （skipped 原文是 fail-closed 的用户可见落点，丢了就是红线回归）。
 * ok 支没有读数也带零读数（与 carried 的缺席区分）；失败支没有信号不带（缺席与 0 是两件事）。
 * 组归属不变 ⇒ 批内各 id 的读数（成功回执 + 失败 details）相加 = 尾 `run` 的合计，客户端「按批相加」的归并不动。
 */
export function synthesizeAttachmentReadings(
  batch: BatchAttachmentPlan,
  tail: AttachmentTailResult,
  runs: readonly { readonly id: string; readonly verdict: 'ok' | 'failed' | 'carried' }[],
): Map<string, AttachmentCleanupWire> {
  type Slot = AttachmentCleanupWire
  const out = new Map<string, Slot>()
  const slotOf = (id: string): Slot => {
    const found = out.get(id)
    if (found !== undefined) return found
    const own = tail.byGroupRun.get(id)
    const slot: Slot = { removed: own?.removed ?? 0, freedBytes: own?.freedBytes ?? 0, failed: own?.failed ?? 0 }
    out.set(id, slot)
    return slot
  }
  // ok 支一律带读数（零读数也带，与 carried 的缺席区分）；失败支只有真有信号才落 details。
  for (const run of runs) {
    if (run.verdict === 'ok' || (run.verdict === 'failed' && tail.byGroupRun.has(run.id))) slotOf(run.id)
  }
  const withObjects = runs.filter((run) => run.verdict !== 'carried' && (batch.byGroup.get(run.id)?.size ?? 0) > 0)
  const withCandidates =
    withObjects.length > 0
      ? withObjects
      : runs.filter((run) => run.verdict !== 'carried' && batch.candidateGroupIds.has(run.id))
  const sharedTarget = new Set(
    (withCandidates.length > 0 ? withCandidates : runs.filter((run) => run.verdict !== 'carried')).map((run) => run.id),
  )
  for (const run of runs) {
    if (run.verdict === 'carried') continue
    const parts: NonNullable<AttachmentCleanupWire['skipReasons']> = []
    const ownCandidates = batch.unreadableCandidatesByGroup.get(run.id) ?? 0
    if (ownCandidates > 0)
      parts.push({
        raw: unreadableCandidatesReason(ownCandidates),
        text: failureText('cleanup-logs', { count: ownCandidates }),
      })
    const ownObjects = batch.unreadableObjectsByGroup.get(run.id) ?? 0
    if (ownObjects > 0)
      parts.push({
        raw: unreadableObjectsReason(ownObjects),
        text: failureText('cleanup-objects', { count: ownObjects }),
      })
    if (sharedTarget.has(run.id)) {
      if (batch.sharedSkipped !== undefined)
        parts.push({ raw: batch.sharedSkipped, text: failureText('cleanup-proof') })
      if (tail.recheckSkipped !== undefined)
        parts.push({ raw: tail.recheckSkipped, text: failureText('cleanup-recheck') })
    }
    if (tail.cacheSkip?.groupId === run.id) parts.push(tail.cacheSkip.reason)
    if (parts.length > 0) {
      const slot = slotOf(run.id)
      slot.skipped = parts.map((part) => part.raw).join(ATTACHMENT_SKIPPED_SEPARATOR)
      slot.skipReasons = parts
    }
  }
  return out
}

/** purge / orphan-clean 的逐条信封：成功支的值都是聚合回执（`PurgeStatsWire`），失败支带线上失败。 */
export type StatsOutcome = Extract<ApplyOutcome, { action: 'purge' | 'orphan-clean' }>

/** 逐条收口 → 信封（输入序）：失败折错误对象并挂自己那组的附件读数，carried 回幂等零，成功支挂合成读数。 */
export function receiptsOf(
  action: 'purge' | 'orphan-clean',
  ids: readonly string[],
  slots: ReadonlyMap<number, IdSlot>,
  readings: ReadonlyMap<string, AttachmentCleanupWire>,
): StatsOutcome[] {
  return ids.map((id, index): StatsOutcome => {
    const slot = slots.get(index)
    const attachments = readings.get(id)
    if (slot === undefined) {
      return failure(
        id,
        action,
        verbErrorText('io', failureText('operation-failed', { cause: id }), `批执行没有落定：${id}`),
        attachments,
      )
    }
    if (slot.kind === 'failed') return failure(id, action, slot.error, attachments)
    if (slot.kind === 'carried') return success(id, action, { removed: 0, freedBytes: 0 })
    return success(id, action, {
      removed: slot.stats.removed,
      freedBytes: slot.stats.freedBytes,
      ...(attachments === undefined ? {} : { attachments }),
    })
  })
}

/** purge 的批驱动（一次批一扫）：`claimAll` 预裁决 → 逐组计划（`'measuring'` tick 的唯一落点在 `planTrashRemoval`
 *  进门）→ `planBatchAttachmentRemoval` 一次扫描（吃各组的 `attachmentDirs`）→ 逐组 `runGroup`（成功才收缩）
 *  → 批尾 `executeAttachmentTail`（一次复核 + 删除，只带走真删掉的目录的独占副本）→ 合成 per-id 回执。
 *  逐条隔离照旧：计划失败与执行失败都只折进那一条的信封，不传染下一条；absent 照样响亮报 trash-empty
 *  （幂等只留给 carried）。条目级 tick 归这一层的 per-id 收口：每完成一条（含失败条）`advance()` 一次。 */
export interface EntryBatchCarried {
  claim(id: string): GroupClaim
  /** 输入序预裁决（只裁决不动手）：裁决视图按 claim 序演化——同批后到的同组条目先被裁成 carried；
   *  执行视图只在 `take`（执行成功）后才收缩（`createShrinkingView` 的持有），第二波按实况重裁靠的就是它。 */
  claimAll(ids: readonly string[]): readonly IdGroupClaim[]
  take(id: string): void
  takeRows(rowIds: readonly string[]): void
}

/** session 域没有组可交：claim 只回答 fresh / carried。 */
export type SessionClaim = { readonly verdict: 'fresh' | 'carried' }

export interface SessionBatchCarried {
  claim(id: string): SessionClaim
  take(id: string): void
}

/** 恢复：原始快照认得、当前视图已经空了 ⇒ 同批前一条带走的；持有与收缩都归 `createShrinkingView`。 */
export function createEntryCarried(original: readonly TrashEntry[]): EntryBatchCarried {
  const view = createShrinkingView(original)
  return {
    claim: (id) => view.claim(id),
    // 输入序预裁决的演化循环住 `createShrinkingView` 的 `claimAll`（唯一一份），这里只转发。
    claimAll: (ids) => view.claimAll(ids),
    take: (id) => view.take(id),
    takeRows: (rowIds) => view.takeRows(rowIds),
  }
}

/** 删除：会话 id 域；`take` 只收这次真的搬走的成员（父 + 盘上的孩子）。 */
export function createSessionCarried(): SessionBatchCarried {
  const carried = new Set<string>()
  return {
    claim(id): SessionClaim {
      return carried.has(bareSessionId(id)) ? { verdict: 'carried' } : { verdict: 'fresh' }
    },
    take(id) {
      carried.add(bareSessionId(id))
    },
  }
}

/** 预裁决表的一行（输入序）：`fresh` 进波次 1；`carried` 挂起、第二波按实况裁决。
 *  预测的搬走组只服务内部调度（谁进波次 1、哪些 id 会被更早条目带走），不在表里外露——caller 拿它
 *  当第二份组名单用就会长出第二个判据。 */
export interface SessionPreClaim {
  readonly id: string
  readonly verdict: 'fresh' | 'carried'
}

/**
 * session 域的预裁决表（输入序）：`predicted` 是各 id 的**预测搬走组**（自己 + 盘上在场的孩子，批级一次
 * 实况读筛好交进来）。组先按 `firstByBare` 去重（共享后代归第一个声明者，全局去重只有那一处实现）；id 已被
 * 更早条目的预测组收走 ⇒ `carried`（挂第二波），否则 `fresh`。两条归一：bare（`session-` 前缀两种写法是同一
 * 条会话）；以及**预测组照收进带走预测集**——被预判 carried 的条目自己也可能带走更晚的条目，它的预测组照样
 * 算数。幽灵 id 不是「被带走」：没人预测会带走它 ⇒ `fresh`，照旧进执行路响亮失败——幂等只留给「被同批前
 * 一条带走」。
 */
export function preAdjudicateSession(
  wanted: readonly string[],
  predicted: ReadonlyMap<string, readonly string[]>,
): readonly SessionPreClaim[] {
  // 预测组去重仍走 `firstByBare`：把「输入序 + 声明者」绑进一条记录，交给那唯一一处全局去重。
  // `projectDir` 只满足闭包节点形状（本判据不看目录）。
  const flat: Array<{ readonly sessionId: string; readonly projectDir: string; readonly index: number }> = []
  wanted.forEach((id, index) => {
    for (const member of predicted.get(id) ?? [id]) flat.push({ sessionId: member, projectDir: '', index })
  })
  const groups = wanted.map((): string[] => [])
  for (const entry of firstByBare(flat)) groups[entry.index]?.push(entry.sessionId)
  // 裁决与积累同序走：先按更早条目的预测组判这一条，再把这一条的预测组收进带走预测集（含 carried 条目——
  // 它被预判带走不代表它自己带不走更晚的条目）。
  const taken = new Set<string>()
  return wanted.map((id, index): SessionPreClaim => {
    const group = groups[index] ?? []
    const verdict = taken.has(bareSessionId(id)) ? ('carried' as const) : ('fresh' as const)
    for (const member of group) taken.add(bareSessionId(member))
    return { id, verdict }
  })
}
