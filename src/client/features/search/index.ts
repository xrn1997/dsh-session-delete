/**
 * 回收站与归档共用的检索入口，负责取数、按组归并命中、选中与预览。
 *
 * 外部只 import 本文件；游标续页、预览三态、命中高亮切片这些是这一层的实现细节。边界由
 * `eslint.config.ts` 的 boundaries 判据钉住。
 */
export { SearchBox, type SearchInputRef } from './search-box.js'
export { SearchPreview } from './search-preview.js'
export { SearchResults } from './search-results.js'
export { hasChildHit, resultRowsOf, type ResultRow, type OpenTarget } from './result-rows.js'
export { useSearch, type SearchController, type SearchPreviewState } from './use-search.js'
export {
  useSearchViewState,
  type PreviewActions,
  type SearchRestorePoint,
} from './use-search-view.js'
