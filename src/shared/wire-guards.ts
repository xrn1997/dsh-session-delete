/**
 * 线上值的轻量运行期判形（浏览器半落地前问一次）。键集与段名表逐段对齐；
 * 字段表本身住 `wire-values.ts` / `apply-values.ts`，这里不抄第二遍。
 */
import type { ApplyAction, ROUTES } from './routes.js'
import { isValueOf } from './schema.js'
import {
  APPLY_VALUE_SCHEMAS,
  ATTACHMENT_CLEANUP_SCHEMA,
  PURGE_STATS_SCHEMA,
  TRASH_ENTRY_SCHEMA,
} from './apply-values.js'
import {
  ARCHIVE_CHILD_VALUE,
  ARCHIVE_LIST_VALUE,
  FILTER_MOVE_SCOPE,
  PURGE_SELECTION_VALUE,
  RELEASE_PREVIEW_VALUE,
  TRASH_ROWS_VALUE,
} from './wire-values.js'
import { isRemoteFailure, WRITE_PROGRESS_STEPS } from './wire-envelope.js'
import type { ApplyOutcome, WriteProgressAction, WriteProgressStep, WriteProgressWire } from './wire-envelope.js'
import type {
  ArchiveDetailWire,
  ArchiveListWire,
  AttachmentCleanupWire,
  AttachmentOrphanReportWire,
  FilterPreviewWire,
  OrphanReportWire,
  ProjectionCacheCleanupWire,
  ProjectionCacheOrphanReportWire,
  PurgeStatsWire,
  PurgeSelectionWire,
  ReleasePreviewWire,
  SearchPageWire,
  SearchPreviewWire,
  TrashDetailWire,
  TrashRowWire,
  CapabilitiesWire,
  ProjectionWarmWire,
  RowTitlesWire,
} from './wire-rows.js'

/* ── 线上值的轻量运行期判形（浏览器半落地前问一次） ────────────────────────────────
 * 只校到「数组 / 对象 / 判别键 / 渲染必读的那几格」，不复制完整类型；形状漂移在界面上是静默
 * `undefined` 上屏，运行期只有取数通道能当场折成固定诊断。
 *
 * 键集与段名表逐段对齐：加一段 JSON 段就必须在这里补一格（`Record` 闸编译不过）。 */
export type WireValueGuard<T> = (value: unknown) => value is T

/** 走 JSON 信封的段名（段名表的键；二进制段以后若改走 JSON，这里与表一起改）。 */
type JsonRouteName = Exclude<keyof typeof ROUTES, 'attachment'>

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringValue(value: unknown): value is string {
  return typeof value === 'string'
}

function isFiniteNumberValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isBooleanValue(value: unknown): value is boolean {
  return typeof value === 'boolean'
}

/** 可选字符串字段：缺席（`undefined`）放行，在场必须是字符串。 */
function isOptionalStringValue(value: unknown): boolean {
  return value === undefined || typeof value === 'string'
}

/** 可选数字字段：缺席放行，在场必须是有限数字（`NaN` / `Infinity` 不算读数）。 */
function isOptionalNumberValue(value: unknown): boolean {
  return value === undefined || isFiniteNumberValue(value)
}

function isStringArrayValue(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isStringValue)
}

/** 检索的一处高亮：`[start, end)` 的二元组，两个非负数且 start < end。 */
function isSearchRangeValue(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    isFiniteNumberValue(value[0]) &&
    isFiniteNumberValue(value[1]) &&
    value[0] >= 0 &&
    value[1] > value[0]
  )
}

function isSearchRangesValue(value: unknown): boolean {
  return Array.isArray(value) && value.every(isSearchRangeValue)
}

/** 命中两区的形状判据分开：标题区 / 正文区各自校自己那一支（不是「任意命中」都收）。 */
function isSearchTitleHitValue(value: unknown): boolean {
  if (!isRecordValue(value)) return false
  return (
    value.kind === 'title' &&
    isStringValue(value.rowId) &&
    isStringValue(value.groupId) &&
    isStringValue(value.snippet) &&
    isSearchRangesValue(value.ranges) &&
    isBooleanValue(value.isChild)
  )
}

function isSearchBodyHitValue(value: unknown): boolean {
  if (!isRecordValue(value)) return false
  return (
    value.kind === 'body' &&
    isStringValue(value.rowId) &&
    isStringValue(value.groupId) &&
    (value.role === 'user' || value.role === 'assistant') &&
    isFiniteNumberValue(value.time) &&
    isFiniteNumberValue(value.messageIndex) &&
    isStringValue(value.snippet) &&
    isSearchRangesValue(value.ranges) &&
    isBooleanValue(value.isChild)
  )
}

function isSearchSkippedValue(value: unknown): boolean {
  if (!isRecordValue(value)) return false
  return (
    isStringValue(value.rowId) &&
    isStringValue(value.groupId) &&
    (value.reason === 'unreadable' || value.reason === 'too-large')
  )
}

function isSearchPageValue(value: unknown): value is SearchPageWire {
  if (!isRecordValue(value)) return false
  return (
    Array.isArray(value.titleHits) &&
    value.titleHits.every(isSearchTitleHitValue) &&
    Array.isArray(value.bodyHits) &&
    value.bodyHits.every(isSearchBodyHitValue) &&
    (value.cursor === null || isStringValue(value.cursor)) &&
    isFiniteNumberValue(value.scanned) &&
    isFiniteNumberValue(value.total) &&
    Array.isArray(value.skipped) &&
    value.skipped.every(isSearchSkippedValue) &&
    (value.incomplete === undefined || value.incomplete === true)
  )
}

function isSearchPreviewMessageValue(value: unknown): boolean {
  if (!isRecordValue(value)) return false
  return (
    isFiniteNumberValue(value.messageIndex) &&
    (value.role === 'user' || value.role === 'assistant') &&
    isFiniteNumberValue(value.time) &&
    isStringValue(value.text) &&
    isBooleanValue(value.truncated) &&
    isBooleanValue(value.isHit) &&
    isSearchRangesValue(value.ranges)
  )
}

function isSearchPreviewValue(value: unknown): value is SearchPreviewWire {
  if (!isRecordValue(value)) return false
  return (
    isStringValue(value.groupId) &&
    isStringValue(value.rowId) &&
    isFiniteNumberValue(value.hitIndex) &&
    isFiniteNumberValue(value.hitCount) &&
    (value.previousHitMessageIndex === null || isFiniteNumberValue(value.previousHitMessageIndex)) &&
    (value.nextHitMessageIndex === null || isFiniteNumberValue(value.nextHitMessageIndex)) &&
    Array.isArray(value.messages) &&
    value.messages.every(isSearchPreviewMessageValue)
  )
}

/** 详情的一块附件（`TrashDetailAttachmentWire` 的必填三格 + 可选读数）。 */
function isAttachmentValue(value: unknown): boolean {
  if (!isRecordValue(value)) return false
  return (
    isStringValue(value.attachmentId) &&
    (value.kind === 'image' || value.kind === 'file') &&
    isFiniteNumberValue(value.bytes) &&
    isOptionalStringValue(value.name) &&
    isOptionalStringValue(value.mediaType) &&
    isOptionalNumberValue(value.width) &&
    isOptionalNumberValue(value.height)
  )
}

/** 详情的一块正文：`kind` 是判别键，判别键那几支的渲染必读字段逐支校。 */
function isDetailBlockValue(value: unknown): boolean {
  if (!isRecordValue(value)) return false
  if (!isStringValue(value.id) || !isFiniteNumberValue(value.time)) return false
  if (!Array.isArray(value.attachments) || !value.attachments.every(isAttachmentValue)) return false
  switch (value.kind) {
    case 'user':
    case 'assistant':
    case 'reasoning':
    case 'system':
    case 'compaction':
      return isStringValue(value.text) && isBooleanValue(value.truncated)
    case 'injection':
      return isStringValue(value.sourceKind) && isStringValue(value.text) && isBooleanValue(value.truncated)
    case 'tool':
      return (
        isStringValue(value.callId) &&
        isStringValue(value.name) &&
        (value.status === 'ok' || value.status === 'error' || value.status === 'unfinished') &&
        isStringValue(value.args) &&
        isStringValue(value.result) &&
        isBooleanValue(value.argsTruncated) &&
        isBooleanValue(value.resultTruncated)
      )
    default:
      return false
  }
}

/** 提问目录的一格（`TrashDetailPromptWire`）。 */
function isPromptValue(value: unknown): boolean {
  if (!isRecordValue(value)) return false
  return isStringValue(value.id) && isFiniteNumberValue(value.at) && isStringValue(value.preview)
}

/** 会话详情公共基座（`SessionDetailWire`）：两档详情共用的必填读数。 */
function isDetailBaseFields(value: Record<string, unknown>): boolean {
  return (
    isStringValue(value.cwd) &&
    isFiniteNumberValue(value.createdAt) &&
    isFiniteNumberValue(value.lastActivity) &&
    isStringValue(value.logTitle) &&
    isOptionalStringValue(value.label) &&
    isStringArrayValue(value.models) &&
    isFiniteNumberValue(value.turnCount) &&
    isFiniteNumberValue(value.userMessageCount) &&
    isFiniteNumberValue(value.assistantMessageCount) &&
    isFiniteNumberValue(value.toolCallCount) &&
    isFiniteNumberValue(value.injectedCount) &&
    Array.isArray(value.blocks) &&
    value.blocks.every(isDetailBlockValue) &&
    (value.olderCursor === null || isFiniteNumberValue(value.olderCursor)) &&
    (value.prompts === undefined || (Array.isArray(value.prompts) && value.prompts.every(isPromptValue)))
  )
}

/** 清册行：判形读 `TRASH_ENTRY_SCHEMA`，字段清单不在这里抄第二遍。 */
function isTrashEntryValue(value: unknown): boolean {
  return isValueOf(TRASH_ENTRY_SCHEMA, value)
}

function isFilterPreviewItemFields(value: Record<string, unknown>): boolean {
  return (
    isStringValue(value.sessionId) &&
    isStringValue(value.projectDir) &&
    isStringValue(value.title) &&
    isOptionalStringValue(value.label) &&
    isOptionalNumberValue(value.updatedAt) &&
    (value.updatedAtSource === undefined ||
      value.updatedAtSource === 'prompt' ||
      value.updatedAtSource === 'created') &&
    isOptionalNumberValue(value.sizeBytes) &&
    isBooleanValue(value.archived) &&
    isBooleanValue(value.owned) &&
    isBooleanValue(value.subagent)
  )
}

function isFilterPreviewValue(value: unknown): value is FilterPreviewWire {
  if (!isRecordValue(value)) return false
  if (value.available === false) return true
  if (value.available !== true) return false
  return (
    isStringArrayValue(value.sessionIds) &&
    isFiniteNumberValue(value.totalSessions) &&
    value.sessionIds.length === value.totalSessions &&
    isFiniteNumberValue(value.totalBytes) &&
    isFiniteNumberValue(value.missingSizeCount) &&
    isFiniteNumberValue(value.archivedCount) &&
    isFiniteNumberValue(value.unownedCount) &&
    isValueOf(FILTER_MOVE_SCOPE, value.moveScope) &&
    isFiniteNumberValue(value.subagentCount) &&
    Array.isArray(value.groups) &&
    value.groups.every(
      (group) =>
        isRecordValue(group) &&
        isStringValue(group.projectDir) &&
        isFiniteNumberValue(group.count) &&
        isFiniteNumberValue(group.bytes),
    ) &&
    Array.isArray(value.preview) &&
    (value.moveScope.kind === 'all'
      ? value.preview.length < value.totalSessions &&
        value.moveScope.owned <= value.moveScope.total &&
        value.moveScope.chunks.reduce((count, chunk) => count + chunk.ids.length, 0) <= value.totalSessions
      : value.preview.length === value.totalSessions) &&
    value.preview.every((item) => isRecordValue(item) && isFilterPreviewItemFields(item))
  )
}

/** 附件清理读数（`AttachmentCleanupWire`）：字段清单住 `ATTACHMENT_CLEANUP_SCHEMA`。 */
function isAttachmentCleanupValue(value: unknown): value is AttachmentCleanupWire {
  return isValueOf(ATTACHMENT_CLEANUP_SCHEMA, value)
}

/** 永久删除 / 清空的聚合回执（`PurgeStatsWire`）：字段清单住 `PURGE_STATS_SCHEMA`。 */
function isPurgeStatsValue(value: unknown): value is PurgeStatsWire {
  return isValueOf(PURGE_STATS_SCHEMA, value)
}

function isOrphanReportValue(value: unknown): value is OrphanReportWire {
  if (!isRecordValue(value)) return false
  return (
    isStringArrayValue(value.roots) &&
    isFiniteNumberValue(value.totalSessions) &&
    isFiniteNumberValue(value.totalBytes) &&
    isFiniteNumberValue(value.missingParents) &&
    Array.isArray(value.groups) &&
    value.groups.every(
      (group) =>
        isRecordValue(group) &&
        isStringValue(group.projectDir) &&
        isFiniteNumberValue(group.sessions) &&
        isFiniteNumberValue(group.bytes),
    )
  )
}

function isAttachmentOrphanReportValue(value: unknown): value is AttachmentOrphanReportWire {
  if (!isRecordValue(value)) return false
  return (
    isFiniteNumberValue(value.count) &&
    isFiniteNumberValue(value.totalBytes) &&
    Array.isArray(value.items) &&
    value.items.every(
      (item) => isRecordValue(item) && isStringValue(item.attachmentId) && isFiniteNumberValue(item.bytes),
    )
  )
}

/** 动作是否在册：判形与成功值查表共用这一句，不在调用点各写一份名单。 */
function isApplyActionValue(value: unknown): value is ApplyAction {
  return typeof value === 'string' && Object.hasOwn(APPLY_VALUE_SCHEMAS, value)
}

/** `/apply` 的一条逐条结果：按 `action` 查 `APPLY_VALUE_SCHEMAS` 校成功值。 */
function isApplyOutcomeValue(value: unknown): boolean {
  if (!isRecordValue(value)) return false
  if (!isStringValue(value.id) || !isBooleanValue(value.ok)) return false
  if (!isApplyActionValue(value.action)) return false
  return value.ok ? isValueOf(APPLY_VALUE_SCHEMAS[value.action], value.value) : isRemoteFailure(value.error)
}

/** 构造面的按动作收窄（`ApplyOutcome` 的辅助判别）：`Extract` 那格是条件类型，泛型装配的字面量
 *  TS 证不过它——收窄统一走这一枚谓词（装配即验），装配处不留窄化断言。信封判形复用
 *  `isApplyOutcomeValue`，形状不在这里抄第二份。 */
export function isApplyOutcomeOf<A extends ApplyAction>(
  value: unknown,
  action: A,
): value is Extract<ApplyOutcome, { action: A }> {
  return isRecordValue(value) && value.action === action && isApplyOutcomeValue(value)
}

/** 写入进度的动作在册：`empty` 归 `/empty`，其余是 `/apply` 的写动作（`count` 纯读不报进度）。
 *  在册判据复用 `isApplyActionValue`，动作名单不在这里抄第二份。 */
function isWriteProgressActionValue(value: unknown): value is WriteProgressAction {
  return value === 'empty' || (isApplyActionValue(value) && value !== 'count')
}

/** 步骤码在册：名单住 `WRITE_PROGRESS_STEPS`。 */
function isWriteProgressStepValue(value: unknown): value is WriteProgressStep {
  return typeof value === 'string' && (WRITE_PROGRESS_STEPS as readonly string[]).includes(value)
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** 写入进度（`WriteProgressWire`）的判形：遥测快照不走 `/apply` 值那套 schema DSL，
 *  与 `list`/`ping` 同法手写——只校判别键与渲染必读的那几格。 */
export function isWriteProgressWire(value: unknown): value is WriteProgressWire {
  if (!isRecordValue(value)) return false
  if (value.status === 'idle') return true
  if (value.status !== 'running') return false
  return (
    isWriteProgressActionValue(value.action) &&
    isStringArrayValue(value.ids) &&
    isSafeNonNegativeInteger(value.done) &&
    isSafeNonNegativeInteger(value.total) &&
    value.done <= value.total &&
    isWriteProgressStepValue(value.step) &&
    isSafeNonNegativeInteger(value.startedAt)
  )
}

/** 冷行判据的唯一一处（两半共用）：`cold` 只由 `cachedSessionRows` 派生；缺席 = 暖行（或探针读错），
 *  **不是「旧宿主」**。`ArchiveRowWire` 与宿主行的 `cold` 都走这一枚，调用侧别再写第二份判据。 */
export function isColdRow(row: { readonly cold?: true | undefined }): boolean {
  return row.cold === true
}

/** `/row-titles` 回包判形：`available:false` 不带行集；就绪态只要那两格（label 可选）。 */
export function isRowTitlesValue(value: unknown): value is RowTitlesWire {
  if (!isRecordValue(value)) return false
  if (value.available === false) return value.rows === undefined
  if (value.available !== true) return false
  return (
    Array.isArray(value.rows) &&
    value.rows.every(
      (row) =>
        isRecordValue(row) &&
        isStringValue(row.sessionId) &&
        isStringValue(row.title) &&
        isOptionalStringValue(row.label),
    )
  )
}

/** `/capabilities` 回包判形：`warm` 必填布尔，`purgeSelection` 可选布尔（旧服务端缺席）。 */
export function isCapabilitiesValue(value: unknown): value is CapabilitiesWire {
  return (
    isRecordValue(value) &&
    isBooleanValue(value.warm) &&
    (value.purgeSelection === undefined || isBooleanValue(value.purgeSelection))
  )
}

/** `/projection-warm` 回包判形：两个计数都是安全非负整数；游标可缺席；缺席面必带在册原因、不许带计数。 */
export function isProjectionWarmValue(value: unknown): value is ProjectionWarmWire {
  if (!isRecordValue(value)) return false
  if (value.available === false) {
    return (
      (value.reason === 'unsupported' || value.reason === 'unreadable') &&
      value.filled === undefined &&
      value.failed === undefined &&
      value.nextCursor === undefined
    )
  }
  if (value.available !== true) return false
  return (
    isSafeNonNegativeInteger(value.filled) &&
    isSafeNonNegativeInteger(value.failed) &&
    (value.nextCursor === undefined || typeof value.nextCursor === 'string')
  )
}

/** 段名表逐段的 JSON 值判形（`src/client/api/remote.ts` 的成功支只在这里问一次）。 */
export const WIRE_VALUE_GUARDS = {
  list: (value): value is TrashRowWire[] => isValueOf(TRASH_ROWS_VALUE, value),
  ping: isStringValue,
  capabilities: isCapabilitiesValue,
  detail: (value): value is TrashDetailWire =>
    isRecordValue(value) &&
    isDetailBaseFields(value) &&
    isStringValue(value.entryId) &&
    (value.subagents === undefined || (Array.isArray(value.subagents) && value.subagents.every(isTrashEntryValue))) &&
    isOptionalNumberValue(value.subagentsTotal) &&
    isOptionalNumberValue(value.subagentsSizeBytes),
  apply: (value): value is ApplyOutcome[] => Array.isArray(value) && value.every(isApplyOutcomeValue),
  releasePreview: (value): value is ReleasePreviewWire => isValueOf(RELEASE_PREVIEW_VALUE, value),
  purgeSelection: (value): value is PurgeSelectionWire => isValueOf(PURGE_SELECTION_VALUE, value),
  empty: isPurgeStatsValue,
  orphans: isOrphanReportValue,
  attachmentOrphans: isAttachmentOrphanReportValue,
  attachmentClean: isAttachmentCleanupValue,
  projectionOrphans: (value): value is ProjectionCacheOrphanReportWire =>
    isRecordValue(value) && isFiniteNumberValue(value.count),
  projectionClean: (value): value is ProjectionCacheCleanupWire =>
    isRecordValue(value) && isFiniteNumberValue(value.removed) && isFiniteNumberValue(value.failed),
  archiveList: (value): value is ArchiveListWire => isValueOf(ARCHIVE_LIST_VALUE, value),
  archiveDetail: (value): value is ArchiveDetailWire =>
    isRecordValue(value) &&
    isDetailBaseFields(value) &&
    isStringValue(value.sessionId) &&
    isBooleanValue(value.archived) &&
    (value.subagents === undefined ||
      (Array.isArray(value.subagents) && value.subagents.every((child) => isValueOf(ARCHIVE_CHILD_VALUE, child)))) &&
    isOptionalNumberValue(value.subagentsTotal) &&
    isOptionalNumberValue(value.subagentsSizeBytes),
  progress: isWriteProgressWire,
  search: isSearchPageValue,
  archiveSearch: isSearchPageValue,
  searchPreview: isSearchPreviewValue,
  archiveSearchPreview: isSearchPreviewValue,
  filterPreview: isFilterPreviewValue,
  rowTitles: isRowTitlesValue,
  projectionWarm: isProjectionWarmValue,
} satisfies Record<JsonRouteName, WireValueGuard<unknown>>
