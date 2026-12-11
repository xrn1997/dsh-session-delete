/**
 * 两档共用的**检索结果面接线**：`SearchResults` 的入参全部来自 `useTabSearch` 的 `TabSearch`，
 * 回收站与归档此前各把同一组七格抄一遍。这里只做一次映射，两档都交同一份；检索本身的状态机仍住
 * `use-tab-search.ts`，这里不新增状态。
 */
import type { ReactElement } from 'react'
import type { Translate } from '../../lib/copy.js'
import { SearchResults } from '../search/index.js'
import type { TabSearch } from './use-tab-search.js'

export interface PanelSearchResultsProps<Row> {
  readonly search: TabSearch<Row>
  /** 清册是否可用：不可用时结果面不许把「读不出」折成「没有找到」。 */
  readonly listReady: boolean
  /** Esc 清空检索（查询串归面板壳，只有它知道）。 */
  readonly onClearQuery: () => void
  readonly t: Translate
}

export function PanelSearchResults<Row>({
  search,
  listReady,
  onClearQuery,
  t,
}: PanelSearchResultsProps<Row>): ReactElement {
  return (
    <SearchResults
      controller={search.controller}
      rows={search.rows}
      selectedKey={search.selectedKey}
      onSelect={search.onSelectRow}
      onMove={search.moveRow}
      onSelectHit={search.onSelectHit}
      onOpenDetail={search.onOpenDetail}
      onClearQuery={onClearQuery}
      listReady={listReady}
      t={t}
    />
  )
}
