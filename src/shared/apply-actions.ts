/** 两端共享的静态动作属性。成功值形状独立定义在 apply-values.ts。 */
/** 维护筛选预览按此上限划分确认范围，执行沿用预览给出的分块（ADR-0085、ADR-0087）。 */
export const FILTER_DELETE_CHUNK_SIZE = 3000

/** 动作索引的一行：两格都是静态事实，运行时不按它分派。 */
interface ApplyActionFacts {
  /** 静态纯度：`pure` 不进到达序链（纯读），`chained` 进链（写）。 */
  readonly purity: 'pure' | 'chained'
  /** 是否按慢请求档取超时：动作本身是聚合写（清空 / 孤儿清理按盘上全量数据线性变长）。
   *  单条批量动作的静态值是普通档；多 id 的升档由 {@link isSlowApplyRequest} 叠加。 */
  readonly slow: boolean
}

/** 键序用于构造请求体校验失败时的动作名单。 */
export const APPLY_ACTION_INDEX = {
  delete: { purity: 'chained', slow: false },
  restore: { purity: 'chained', slow: false },
  purge: { purity: 'chained', slow: true },
  count: { purity: 'pure', slow: false },
  'orphan-clean': { purity: 'chained', slow: true },
  unarchive: { purity: 'chained', slow: false },
} as const satisfies Record<string, ApplyActionFacts>

export type ApplyAction = keyof typeof APPLY_ACTION_INDEX
export const APPLY_ACTIONS = Object.keys(APPLY_ACTION_INDEX) as readonly ApplyAction[]

/** 永久删除、孤儿清理和多 ID 请求使用慢请求时限。 */
export function isSlowApplyRequest(action: ApplyAction, idCount: number): boolean {
  return APPLY_ACTION_INDEX[action].slow || idCount > 1
}
