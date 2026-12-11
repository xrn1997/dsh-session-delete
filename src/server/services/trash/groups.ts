/**
 * 组语义的唯一家（ADR-0001）：回收站里「这一组有谁」以及「哪些行在清单里露面」。接得住孩子的只有组根——自己不记 `parentEntryId` 的那一行。
 * 父行不在、或父行自己也是孩子时，孩子必须自己占一行，否则它的字节会被头部合计数两遍，而它自己既看不见也清不掉。
 * 这些函数都是纯函数：`indexGroups` / `visibleGroups` / `rootIdOf` 吃一份快照，`groupOf` / `claimOf` 吃索引；
 * 收缩视图的持有机制住本文件的 `createShrinkingView`。
 */
import type { TrashEntry } from './entry.js'

/** 一条露面的组根，连同它接住的孩子（顺序与清册一致）。 */
export interface TrashGroupView {
  readonly root: TrashEntry
  /** 跟着这条根进来的孩子（`parentEntryId` 指向根的 id）。根自己不在里面。 */
  readonly kids: readonly TrashEntry[]
}

/** 一份快照的索引：按 id 认行、按父 id 认孩子。批量面一次建好、多次判组，不再逐次 `filter` 整份快照。 */
export interface GroupIndex {
  readonly byId: ReadonlyMap<string, TrashEntry>
  readonly kidsByParent: ReadonlyMap<string, readonly TrashEntry[]>
}

/** 组根判据：自己不记 `parentEntryId` 的那一行。`visibleGroups` / `groupOf` / `rootIdOf` 共用这一条。 */
function isRoot(row: TrashEntry): boolean {
  return row.parentEntryId === undefined
}

/** 把一份快照索引一次：`byId` 第一行胜（清册是存储域主键 KV，id 应唯一；首行胜与前实现的后者胜只在这类
 *  不可达输入上不同，`visibleGroups` / `rootIdOf` 共用这一份）。 */
export function indexGroups(rows: readonly TrashEntry[]): GroupIndex {
  const byId = new Map<string, TrashEntry>()
  const kidsByParent = new Map<string, TrashEntry[]>()
  for (const row of rows) {
    if (!byId.has(row.id)) byId.set(row.id, row)
    if (row.parentEntryId === undefined) continue
    const kids = kidsByParent.get(row.parentEntryId)
    if (kids === undefined) kidsByParent.set(row.parentEntryId, [row])
    else kids.push(row)
  }
  return { byId, kidsByParent }
}

/**
 * 清单露面的一行 = 组根，按清册原序。孩子折进根那一行（宿主的客户端本来就把 `origin:"subagent"` 的行整排藏了 ⇒ 单列会冒出一堆点不到的行）。
 * 折不进去的那两种孩子（父行不在 / 父行自己也是孩子）**自己站出来占一行**——`visibleGroups` 与 `groupOf` 共用这条判据。
 */
export function visibleGroups(rows: readonly TrashEntry[]): TrashGroupView[] {
  const { byId, kidsByParent } = indexGroups(rows)
  const groups: TrashGroupView[] = []
  for (const root of rows) {
    const parent = root.parentEntryId === undefined ? undefined : byId.get(root.parentEntryId)
    // 父在且是组根 ⇒ 这一行折进父那一行；否则自己露面。
    if (parent !== undefined && isRoot(parent)) continue
    groups.push({ root, kids: isRoot(root) ? (kidsByParent.get(root.id) ?? []) : [] })
  }
  return groups
}

/**
 * 一条 id 所属的整组。三种形状，三个答案：**组根** ⇒ 它自己 + 它接住的孩子（UI 点的是父那一行，删除/恢复/彻底删除都按整组走）；
 * **孩子** ⇒ **只回它自己**（清单不单独列它，只有手工/降级路径会点到这里）；**清册里没有这一条 id，但还有孩子指向它** ⇒ 那一批孩子；
 * 都没有 ⇒ 空数组，调用方据此报 `trash-empty` / 判"已被同批前一条带走"。
 *
 * `present` 只用于收缩视图：当前视图里已经不在的行不算进组（默认全在）。
 */
export function groupOf(index: GroupIndex, id: string, present: (id: string) => boolean = () => true): TrashEntry[] {
  const root = present(id) ? index.byId.get(id) : undefined
  if (root !== undefined && !isRoot(root)) return [root]
  const group = root === undefined ? [] : [root]
  for (const kid of index.kidsByParent.get(id) ?? []) if (present(kid.id)) group.push(kid)
  return group
}

/**
 * 一条 id 的**可见组根**：与 {@link visibleGroups} 的折叠判据同一份——能折进根的孩子归它，折不进去的
 * （父不在 / 父自己也是孩子）自己就是根。检索把子会话的命中并到组根、预览报归属都用这一份，
 * 不复刻一遍「沿 parentEntryId 一直上溯」的第二种判据。id 不在快照里回它自己。
 */
export function rootIdOf(rows: readonly TrashEntry[], id: string): string {
  const index = indexGroups(rows)
  const row = index.byId.get(id)
  if (row === undefined || isRoot(row)) return id
  const parent = row.parentEntryId === undefined ? undefined : index.byId.get(row.parentEntryId)
  return parent !== undefined && isRoot(parent) ? parent.id : row.id
}

/** 一条 id 在「原始快照 vs 当前视图」里的三态。判别联合：**只有 `fresh` 带当前这一组**——carried / absent 没有可交的组，调用方无从误用。 */
export type GroupClaim =
  | { readonly verdict: 'fresh'; readonly group: readonly TrashEntry[] }
  | { readonly verdict: 'carried' }
  | { readonly verdict: 'absent' }

/** 带 id 的裁决（`claimAll` 的逐条形）：id 与裁决同条交付，调用方不靠名单下标配对。 */
export type IdGroupClaim = { readonly id: string } & GroupClaim

/**
 * 「这条是被**同批前一条**带走的，还是整批开始前就没有，还是仍在？」幂等语义只属于 `carried`：后来者本来就不在清册里（用户点了条幽灵 id、
 * 或对账刚摘掉它）必须照样响亮报 `trash-empty`。**所以判据是快照的原始形状，不是当前形状**：原始快照里认得出而当前视图已空 ⇒ 同批带走的。
 */
export function claimOf(index: GroupIndex, id: string, present: (id: string) => boolean): GroupClaim {
  if (!index.byId.has(id) && !index.kidsByParent.has(id)) return { verdict: 'absent' }
  const group = groupOf(index, id, present)
  return group.length === 0 ? { verdict: 'carried' } : { verdict: 'fresh', group }
}

/* ------------------------------------------------------------------ *
 * 收缩视图：本批的索引与存活状态（无 I/O）
 * ------------------------------------------------------------------ */

/** 收缩视图的持有面：原始快照判三态，当前视图按组收缩。 */
export interface ShrinkingView {
  /** 这条 id 现在的三态。只读、可重复——判据读 `claimOf`，同一视图状态连问两次同一个答案。 */
  claim(id: string): GroupClaim
  /** 输入序预裁决（只裁决不动手）：裁决视图按 claim 序**本地**演化——同批后到的同组条目先被裁成 carried；
   *  **执行视图不动**：`take` / `takeRows` 只在动作成功后调，失败/挂起的组下一轮（第二波）重新认领得到。
   *  每条连自己的 id 交回（`IdGroupClaim`），调用方不靠名单下标配对。 */
  claimAll(ids: readonly string[]): readonly IdGroupClaim[]
  /** 整批开始时的这一组（不看执行期的收缩）：挂起条目的附件扫描要吃“未来会删的整组”，不是预测或执行后剩下的行。 */
  originalGroup(id: string): readonly TrashEntry[]
  /** 收掉一条 id 当前所属的整组。 */
  take(id: string): void
  /** 只摘掉这次实际执行成功的条目行（不二次按当前组扩大收缩范围，免得把未删子一并抹掉）。 */
  takeRows(rowIds: readonly string[]): void
  /** 把当前视图收缩到空。 */
  takeAll(): void
  /** 交当前行（选组与扫描都念它），不是原始快照。 */
  view(): readonly TrashEntry[]
}

/**
 * 开工时把整批的原始快照捕下来（三态判据的「整批开始前的样子」），当前视图从它出发、按组收缩。
 * 调用纪律：`take` / `takeAll` 都在动作**成功之后**才调——清完才收缩，失败时视图不动、下一次重试还能看见这一组。
 * 什么时候收缩、把实例放在哪里仍归调用方：本函数只记录哪些行仍在，不改清册。
 */
export function createShrinkingView(rows: readonly TrashEntry[]): ShrinkingView {
  const index = indexGroups(rows)
  const remaining = new Set(index.byId.keys())
  const present = (id: string): boolean => remaining.has(id)
  return {
    claim: (id) => claimOf(index, id, present),
    claimAll: (ids) => {
      // 裁决视图按 claim 序演化（本地一份 predicted 集）；执行视图只认 take 之后的世界。
      const predicted = new Set<string>()
      const visible = (id: string): boolean => present(id) && !predicted.has(id)
      return ids.map((id) => {
        const claim = claimOf(index, id, visible)
        if (claim.verdict === 'fresh') for (const row of claim.group) predicted.add(row.id)
        return { id, ...claim }
      })
    },
    originalGroup: (id) => groupOf(index, id),
    take: (id) => {
      for (const row of groupOf(index, id, present)) remaining.delete(row.id)
    },
    takeRows: (rowIds) => {
      for (const id of rowIds) remaining.delete(id)
    },
    takeAll: () => {
      remaining.clear()
    },
    view: () => rows.filter((row) => present(row.id)),
  }
}
