/**
 * 检索两段的**请求面**：段名选语料（`/search` = 回收站、`/archive-search` = 归档），请求体只带查询串与游标；
 * 预览两段带寻址键与消息下标。字段是否存在 / 类型对不对由路由表的通用解析手先过，这里只做**语义**校验——
 * 查询串归一后还非不非空、有没有超过上限、游标形状是否可解码（游标与段名的 scope 匹配在动词层校验）。
 *
 * 语料不可见 / 归档读面失败这类**操作结果**不在这里，归动词抛 `io`。
 */
import { routeError } from '../errors.js'
import { decodeCursor, normalizeQuery } from '../services/trash/search-text.js'
import { SEARCH_QUERY_MAX } from '../../shared/wire.js'
import { PARAMS, type SearchBodyFields, type SearchPreviewBodyFields } from '../../shared/routes.js'
import type { SearchPreviewRequest, SearchRequest } from '../services/verbs/search.js'

export type { SearchPreviewRequest, SearchRequest }

/** 归一后的查询串：空串与超长都算请求不对（静默改写成别的查询比报错更坏）；上限与检索框共用 `shared/wire.ts`。 */
function queryOf(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') throw routeError('bad-request', 400, '检索词不能是空白')
  if (Array.from(trimmed).length > SEARCH_QUERY_MAX) {
    throw routeError('bad-request', 400, `检索词最多 ${SEARCH_QUERY_MAX} 个字符`)
  }
  const query = normalizeQuery(trimmed)
  if (query === undefined) throw routeError('bad-request', 400, '检索词不能是空白')
  return query
}

/** 检索两段的请求体解析：形状已由通用解析手保证，这里只查语义。 */
export function searchBodyOf(fields: SearchBodyFields): SearchRequest {
  const query = queryOf(fields[PARAMS.query])
  const raw = fields[PARAMS.cursor]
  if (raw === undefined) return { query, cursor: undefined }
  const cursor = decodeCursor(raw)
  if (cursor === undefined) {
    throw routeError('bad-request', 400, '检索游标不认识（可能来自别的查询或已被改坏）')
  }
  return { query, cursor }
}

/** 预览两段的请求体解析：`rowId` 非空与 `messageIndex` 非负整数由字段组保证。 */
export function searchPreviewBodyOf(fields: SearchPreviewBodyFields): SearchPreviewRequest {
  return {
    query: queryOf(fields[PARAMS.query]),
    rowId: fields[PARAMS.rowId],
    messageIndex: fields[PARAMS.messageIndex],
  }
}
