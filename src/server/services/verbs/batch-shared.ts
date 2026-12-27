/**
 * 批量写动作的共享件：信封装配、去重、波次调度、per-id 收口槽与 session 域 carried 预裁决。
 * 批驱动本身按动作分在 `delete-session.ts` / `restore-session.ts` / `batch-purge.ts`；`batch.ts` 是对外入口。
 */
import { failureText, toRemoteFailure, verbErrorText } from '../../errors.js'
import { bareSessionId, firstByBare } from '../domain/closure.js'
import { mapLimit } from '../domain/map-limit.js'
import { writeProgress } from './write-progress.js'
import {
  FAILURE_DETAILS_ATTACHMENTS_KEY,
  isApplyOutcomeOf,
  type ApplyOutcome,
  type ApplyValueByAction,
  type AttachmentCleanupWire,
} from '../../../shared/wire.js'
import type { ApplyAction } from '../../../shared/routes.js'
import type { RemovalStats } from './permanent-removal.js'
import { entryWire, undoRevision, type TrashEntry } from '../trash/entry.js'

function assembleOutcome<A extends ApplyAction>(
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

/** 组间有界并发、组内按输入序串行。settle 负责单条失败与进度。 */
export async function runWave<T>(
  chains: readonly (readonly T[])[],
  settle: (item: T) => Promise<void>,
  limit = BATCH_RUN_CONCURRENCY,
): Promise<void> {
  await mapLimit(chains, limit, async (chain) => {
    for (const item of chain) await settle(item)
  })
}

/** delete / restore 的 per-id 收口槽（回执合成前的中间形）：carried 幂等 null、failed 带原始错误、done 带
 *  这一条自己的清册行与本组涉及的会话 id（delete 用来计 `movedCount` 与批尾回滚映射，restore 用来批尾通告）。 */
export type EntrySlot =
  | { readonly kind: 'carried' }
  | { readonly kind: 'failed'; readonly error: unknown }
  | { readonly kind: 'done'; readonly entry: TrashEntry; readonly group: readonly TrashEntry[] }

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
    const entry = entryWire(slot.entry)
    if (action === 'restore') return success(id, action, entry)
    return success(id, action, {
      ...entry,
      undoRevision: undoRevision(slot.group),
      ...(slot.group.length > 1 ? { movedCount: slot.group.length } : {}),
    })
  })
}

/** purge / orphan-clean 的 per-id 收口槽：carried 幂等零、failed 带原始错误、done 带执行统计。 */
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

/** session 域没有组可交：claim 只回答 fresh / carried。 */
export type SessionClaim = { readonly verdict: 'fresh' | 'carried' }

export interface SessionBatchCarried {
  claim(id: string): SessionClaim
  take(id: string): void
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
