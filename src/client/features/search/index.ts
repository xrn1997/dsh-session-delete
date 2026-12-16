/**
 * 检索模块的入口：一条状态机（输入即切结果视图、取消走 latest-wins、写后重跑）加四件视图，
 * 回收站与归档两档共用同一份（ADR-0075）。
 *
 * 外部只 import 本文件；游标续页、预览三态、命中高亮切片这些是这一层的实现细节。边界由
 * `eslint.config.ts` 的 boundaries 判据钉住。
 */
export { SearchBox, type SearchInputRef } from './search-box.js'
export { SearchPreview } from './search-preview.js'
export { SearchResults, SearchPageFooter, resultRowsOf, type BodyResultRow, type ResultRow } from './search-results.js'
export { useSearch, type SearchController, type SearchPreviewState } from './use-search.js'
export {
  useSearchViewState,
  type OpenTarget,
  type PreviewActions,
  type SearchRestorePoint,
} from './use-search-view.js'
