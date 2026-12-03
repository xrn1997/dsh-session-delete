/**
 * 收缩视图的持有机制的唯一家：entry 适配（restore 的同批已带走集）与清册作用域（purge）都接这一份。判据不搬：三态读 `groups.ts` 的
 * `claimOf`、按组取行读 `groupOf`——这里只有本批的索引与存活状态，无 I/O。
 */
import type { TrashEntry } from './entry.js'
import { claimOf, groupOf, indexGroups, type GroupClaim, type IdGroupClaim } from './groups.js'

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
