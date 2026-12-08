/**
 * 归档窗口的标题补读（`POST /row-titles`）：调用方点名窗口里那几行冷行，这里只为它们开日志补暖、回标题 / label。
 *
 * 三条口径：
 * - **不扫语料、不逐行 probe**：冷判据由 `cachedSessionRows` 的 `cold` 派生格给出，客户端只发冷行；
 *   传入非冷行最坏只是多折一次日志，仍回正确标题。
 * - **空标题且没有 label 不落行**：回包里没有的行 = 还没补上（客户端保持兜底），不是「这个会话没有标题」。
 * - **旧宿主显式降级**：宿主没有 `coldSnapshot` 这一面 ⇒ `{ available: false }`，客户端本挂载不再问这些 id。
 */
import type { CoreDeps } from '../deps.js'
import { routeError } from '../errors.js'
import { coldFillProjectionRows } from '../trash/session-rows.js'
import { ROW_TITLES_MAX_IDS, type ParsedBody, type RowTitlesWire, type BODY_GROUPS } from '../shared/wire.js'

/** 请求面：去重去空保序；空集与超上限都回 400（请求本身不对，不静默截断）。 */
export function rowTitlesBodyOf(fields: ParsedBody<typeof BODY_GROUPS.rowTitles>): readonly string[] {
  const ids = [...new Set(fields.ids.map((id) => id.trim()).filter((id) => id !== ''))]
  if (ids.length === 0) throw routeError('bad-request', 400, 'row-titles 需要至少一个会话 id')
  if (ids.length > ROW_TITLES_MAX_IDS) {
    throw routeError('bad-request', 400, `row-titles 一次最多 ${ROW_TITLES_MAX_IDS} 个会话 id`)
  }
  return ids
}

/** 一次窗口补读：只为这几行付钱；失败行与「空标题且无 label」的行都不进 `rows`。 */
export async function readRowTitles(deps: CoreDeps, ids: readonly string[]): Promise<RowTitlesWire> {
  const batch = await coldFillProjectionRows(deps, ids)
  if (batch.unavailable) return { available: false }
  const rows = [...batch.values].flatMap(([sessionId, fact]) => (
    fact.title === '' && fact.label === undefined
      ? []
      : [{ sessionId, title: fact.title, ...(fact.label === undefined ? {} : { label: fact.label }) }]
  ))
  return { available: true, rows }
}
