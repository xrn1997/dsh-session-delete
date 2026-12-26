/**
 * 详情模块的入口：会话详情壳（块投影 / 工具配对 / 跳转）、右缘提问目录、读路与分页、子会话列表，
 * 以及两档各自的详情读 hook（`useTrashDetailReader` / `useArchiveDetailReader`）。
 *
 * 外部只 import 本文件；`detail-blocks` 的切块、`markdown` 的渲染、分页这些是这一层的实现细节
 * （ADR-0061）。**详情账本不在这一层**：`src/client/state/detail-ledger.ts` 与首帧快照
 * 同属跨槽位协议，两档读路都经它记账。边界由 `eslint.config.ts` 的 boundaries 判据钉住。
 */
export { outlineIsNarrow, QuestionOutline, type OutlineControlHandle } from './question-outline.js'
export { CopyAction } from './copy-action.js'
export { DetailChromeContext, type DetailChrome, type OutlineControl } from './detail-chrome.js'
export {
  DetailBack,
  SessionDetail,
  type DetailInfoRow,
  type DetailJump,
  type DetailNav,
  type DetailShellProps,
} from './session-detail.js'
export { sessionInfoRows } from './session-info-modal.js'
export { timeText } from './detail-text.js'
export { rowName } from './subagent-section.js'
export {
  childSubjectOf,
  useArchiveDetailReader,
  type ArchiveDetailSubject,
} from './use-archive-detail-reader.js'
export {
  NO_DETAIL_OUTLINE,
  useDetailFrame,
  type DetailFrame,
  type DetailOutline,
  type OutlineDetailLike,
} from './use-detail-frame.js'
export { useDetailReader, type DetailBody, type DetailReader, type DetailState } from './use-detail-reader.js'
export { useTrashDetailReader } from './use-trash-detail-reader.js'
