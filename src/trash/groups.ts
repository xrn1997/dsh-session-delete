/**
 * 组语义的唯一家（ADR-0001）：回收站里「这一组有谁」以及「哪些行在清单里露面」。接得住孩子的只有组根——自己不记 `parentEntryId` 的那一行。
 * 父行不在、或父行自己也是孩子时，孩子必须自己占一行，否则它的字节会被头部合计数两遍，而它自己既看不见也清不掉。
 * 这些函数都是纯函数、都吃一份快照；收缩视图的持有机制住 `src/trash/shrinking-view.ts` 的 `createShrinkingView`。
 */
import type { TrashEntry } from './entry.js'

/** 一条露面的组根，连同它接住的孩子（顺序与清册一致）。 */
export interface TrashGroupView {
  readonly root: TrashEntry
  /** 跟着这条根进来的孩子（`parentEntryId` 指向根的 id）。根自己不在里面。 */
  readonly kids: readonly TrashEntry[]
}

/** 这些孩子的父。 */
function kidsOf(rows: readonly TrashEntry[], parentId: string): TrashEntry[] {
  return rows.filter((row) => row.parentEntryId === parentId)
}

/**
 * 清单露面的一行 = 组根，按清册原序。孩子折进根那一行（宿主的客户端本来就把 `origin:"subagent"` 的行整排藏了 ⇒ 单列会冒出一堆点不到的行）。
 * 折不进去的那两种孩子（父行不在 / 父行自己也是孩子）**自己站出来占一行**——`visibleGroups` 与 `groupOf` 共用这条判据。
 */
export function visibleGroups(rows: readonly TrashEntry[]): TrashGroupView[] {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const kidsByRoot = new Map<string, TrashEntry[]>()
  const folded = new Set<string>()
  for (const row of rows) {
    if (row.parentEntryId === undefined) continue
    const parent = byId.get(row.parentEntryId)
    // 父不在、或父自己也是孩子 ⇒ 这一行接不住它：不折、自己露面（否则它的字节会被算两遍）
    if (parent === undefined || parent.parentEntryId !== undefined) continue
    folded.add(row.id)
    const siblings = kidsByRoot.get(parent.id)
    if (siblings === undefined) kidsByRoot.set(parent.id, [row])
    else siblings.push(row)
  }
  return rows
    .filter((row) => !folded.has(row.id))
    .map((root) => ({ root, kids: kidsByRoot.get(root.id) ?? [] }))
}

/**
 * 一条 id 所属的整组。三种形状，三个答案：**组根** ⇒ 它自己 + 它接住的孩子（UI 点的是父那一行，删除/恢复/彻底删除都按整组走）；
 * **孩子** ⇒ **只回它自己**（清单不单独列它，只有手工/降级路径会点到这里）；**清册里没有这一条 id，但还有孩子指向它** ⇒ 那一批孩子；
 * 都没有 ⇒ 空数组，调用方据此报 `trash-empty` / 判"已被同批前一条带走"。
 */
export function groupOf(rows: readonly TrashEntry[], id: string): TrashEntry[] {
  const root = rows.find((row) => row.id === id)
  if (root !== undefined) {
    return root.parentEntryId === undefined ? [root, ...kidsOf(rows, id)] : [root]
  }
  return kidsOf(rows, id)
}

/**
 * 一条 id 的**可见组根**：与 {@link visibleGroups} 的折叠判据同一份——能折进根的孩子归它，折不进去的
 * （父不在 / 父自己也是孩子）自己就是根。检索把子会话的命中并到组根、预览报归属都用这一份，
 * 不复刻一遍「沿 parentEntryId 一直上溯」的第二种判据。id 不在快照里回它自己。
 */
export function rootIdOf(rows: readonly TrashEntry[], id: string): string {
  for (const { root, kids } of visibleGroups(rows)) {
    if (root.id === id) return root.id
    if (kids.some((kid) => kid.id === id)) return root.id
  }
  return id
}

/**
 * 把一条 id 所属的**整组**从快照里摘掉，回一份新快照（组语义仍只读 `groupOf`）。「同批前一条已把这一组带走」的收缩就是它；
 * 调用方各自持有那份可变视图，本函数不记账。
 */
export function withoutGroup(rows: readonly TrashEntry[], id: string): TrashEntry[] {
  const gone = new Set(groupOf(rows, id).map((row) => row.id))
  return rows.filter((row) => !gone.has(row.id))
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
export function claimOf(
  original: readonly TrashEntry[],
  current: readonly TrashEntry[],
  id: string,
): GroupClaim {
  if (groupOf(original, id).length === 0) return { verdict: 'absent' }
  const group = groupOf(current, id)
  return group.length === 0 ? { verdict: 'carried' } : { verdict: 'fresh', group }
}
