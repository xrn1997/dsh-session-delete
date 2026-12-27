/**
 * 跨半 wire 契约的**唯一入口**：两半都从这里 import，内部按信封 / 值形状 / 判形分文件实现。
 * 这里是公开面 re-export，不是业务转发壳；值形状与派生类型只在 `wire-values.ts` / `apply-values.ts` 声明一次。
 */
export * from './errors.js'
export * from './wire-envelope.js'
export * from './search-scope.js'
export type { AttachmentCleanupWire, PurgeStatsWire, SegmentNotesWire, TrashEntryWire } from './apply-values.js'
export { ROW_TITLES_MAX_IDS, SEARCH_QUERY_MAX } from './wire-values.js'
export type {
  ArchiveDetailWire,
  ArchiveListWire,
  ArchiveRowWire,
  ArchiveSubagentWire,
  AttachmentOrphanItemWire,
  AttachmentOrphanReportWire,
  CapabilitiesWire,
  IntegrationsWire,
  IntegrationDetailWire,
  IntegrationRowWire,
  IntegrationSourceWire,
  SegmentNoteCleanupWire,
  ExportMarkdownWire,
  FilterMoveScopeWire,
  FilterPreviewGroupWire,
  FilterPreviewItemWire,
  OrphanProjectGroupWire,
  OrphanReportWire,
  ProjectionCacheCleanupWire,
  ProjectionCacheOrphanReportWire,
  PurgeSelectionWire,
  ReleasePreviewWire,
  RowTitleWire,
  SearchBodyHitWire,
  SearchHitWire,
  SearchPageWire,
  SearchPreviewMessageWire,
  SearchPreviewWire,
  SearchSessionIdHitWire,
  SearchSkippedWire,
  SearchTitleHitWire,
  SessionDetailWire,
  TrashDetailAttachmentWire,
  TrashDetailBlockWire,
  TrashDetailInjectionBlockWire,
  TrashDetailPromptWire,
  TrashDetailTextBlockWire,
  TrashDetailToolBlockWire,
  TrashDetailWire,
  TrashListWire,
  TrashRowWire,
} from './wire-values.js'
export * from './wire-guards.js'
export * from './agent-values.js'
