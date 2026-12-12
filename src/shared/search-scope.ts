/**
 * 检索范围名单：**无 zod 依赖的叶子模块**。
 *
 * worker 入口只为这一格值 import 契约层；若从 `wire.ts` 取，整条 wire / zod 模块会在工作线程启动时求值。
 * 公开面不变：`wire-rows.ts` 继续 re-export 这里的两格。
 */

/** 检索范围名单：**唯一一处**（游标编码 / 解码与客户端选段都投影它，不各写一份字面量）。 */
export const SEARCH_SCOPES = ['trash', 'archive'] as const

/** 检索范围：两档的语料与读面各不相同（回收站读清册目录日志、归档读宿主 `readSession`）。 */
export type SearchScopeWire = (typeof SEARCH_SCOPES)[number]
