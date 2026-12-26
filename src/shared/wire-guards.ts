/**
 * 线上值的轻量运行期判形（浏览器半落地前问一次）。键集与段名表逐段对齐；
 * zod 字段表与派生类型住 `wire-values.ts` / `apply-values.ts`，带跨分支排除的手写联合与其判形同住此处。
 */
import type { z } from 'zod'
import type { ApplyAction, ROUTES } from './routes.js'
import { isValueOf } from './schema.js'
import {
  APPLY_VALUE_SCHEMAS,
  ATTACHMENT_CLEANUP_SCHEMA,
  PURGE_STATS_SCHEMA,
  TRASH_ENTRY_SCHEMA,
} from './apply-values.js'
import {
  ARCHIVE_DETAIL_SCHEMA,
  ARCHIVE_LIST_VALUE,
  ATTACHMENT_ORPHAN_REPORT_SCHEMA,
  CAPABILITIES_SCHEMA,
  INTEGRATIONS_SCHEMA,
  INTEGRATION_DETAIL_SCHEMA,
  SEGMENT_NOTE_CLEANUP_SCHEMA,
  EXPORT_MARKDOWN_SCHEMA,
  FILTER_MOVE_SCOPE,
  FILTER_PREVIEW_GROUP_SCHEMA,
  FILTER_PREVIEW_ITEM_SCHEMA,
  ORPHAN_REPORT_SCHEMA,
  PROJECTION_CACHE_CLEANUP_SCHEMA,
  PROJECTION_CACHE_ORPHAN_REPORT_SCHEMA,
  PURGE_SELECTION_VALUE,
  RELEASE_PREVIEW_VALUE,
  ROW_TITLE_SCHEMA,
  SEARCH_PAGE_SCHEMA,
  SEARCH_PREVIEW_SCHEMA,
  TRASH_DETAIL_SCHEMA,
  TRASH_ROWS_VALUE,
  type CapabilitiesWire,
  type FilterMoveScopeWire,
  type FilterPreviewGroupWire,
  type FilterPreviewItemWire,
  type ReadonlyDeep,
  type RowTitleWire,
} from './wire-values.js'
import { isRemoteFailure, WRITE_PROGRESS_STEPS } from './wire-envelope.js'
import type { ApplyOutcome, WriteProgressAction, WriteProgressStep, WriteProgressWire } from './wire-envelope.js'

/* ── 线上值的轻量运行期判形（浏览器半落地前问一次） ────────────────────────────────
 * 键集与段名表逐段对齐：加一段 JSON 段就必须在这里补一格（`Record` 闸编译不过）。 */
export type WireValueGuard<T> = (value: unknown) => value is T

/** 走 JSON 信封的段名（段名表的键；二进制段以后若改走 JSON，这里与表一起改）。 */
type JsonRouteName = Exclude<keyof typeof ROUTES, 'attachment'>

function guardOf<S extends z.ZodType>(schema: S): WireValueGuard<z.infer<S>> {
  return (value): value is z.infer<S> => isValueOf(schema, value)
}

function readonlyGuardOf<S extends z.ZodType>(schema: S): WireValueGuard<ReadonlyDeep<z.infer<S>>> {
  return (value): value is ReadonlyDeep<z.infer<S>> => isValueOf(schema, value)
}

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

function isStringArrayValue(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isStringValue)
}

/** 按条件筛选预览的返回值：命中项与随组移入的影响范围分别表达；与下方的手写判形同源维护。 */
export type FilterPreviewWire =
  | {
      readonly available: true
      readonly sessionIds: readonly string[]
      readonly totalSessions: number
      readonly totalBytes: number
      readonly missingSizeCount: number
      readonly archivedCount: number
      readonly unownedCount: number
      readonly subagentCount: number
      readonly groups: readonly FilterPreviewGroupWire[]
      readonly moveScope: FilterMoveScopeWire
      readonly preview: readonly FilterPreviewItemWire[]
    }
  | { readonly available: false }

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
    value.groups.every((group) => isValueOf(FILTER_PREVIEW_GROUP_SCHEMA, group)) &&
    Array.isArray(value.preview) &&
    (value.moveScope.kind === 'all'
      ? value.preview.length < value.totalSessions &&
        value.moveScope.owned <= value.moveScope.total &&
        value.moveScope.chunks.reduce((count, chunk) => count + chunk.ids.length, 0) <= value.totalSessions
      : value.preview.length === value.totalSessions) &&
    value.preview.every((item) => isValueOf(FILTER_PREVIEW_ITEM_SCHEMA, item))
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

/** 窗口补读的回包：宿主没有 `coldSnapshot` 这一面时 `{available:false}`（旧宿主降级），不是空表。 */
export type RowTitlesWire = { available: true; rows: RowTitleWire[] } | { available: false }

/** `/row-titles` 回包判形：`available:false` 不带行集；就绪态只要那两格（label 可选）。 */
export function isRowTitlesValue(value: unknown): value is RowTitlesWire {
  if (!isRecordValue(value)) return false
  if (value.available === false) return value.rows === undefined
  if (value.available !== true) return false
  return Array.isArray(value.rows) && value.rows.every((row) => isValueOf(ROW_TITLE_SCHEMA, row))
}

/** `/capabilities` 回包判形：`warm` 必填布尔，`purgeSelection` 可选布尔（旧服务端缺席）。 */
export function isCapabilitiesValue(value: unknown): value is CapabilitiesWire {
  return isValueOf(CAPABILITIES_SCHEMA, value)
}

/** 补暖不可用的两种原因，**不并成一个布尔**：`unsupported` = 宿主没有补暖面（升级才有）；
 *  `unreadable` = 语料读面当前不可用（重试才有）。两者给用户的动作不同。 */
export type ProjectionWarmUnavailableReason = 'unsupported' | 'unreadable'

/** 维护卡补暖一趟的结果：`filled` = 折出并把写回交给宿主（fail-soft）；`failed` = 打不开或折不出的条数；
 *  `nextCursor` 缺席 = 扫完了。`available:false` 必带 `reason`、不许带计数。 */
export type ProjectionWarmWire =
  | { available: false; reason: ProjectionWarmUnavailableReason }
  | { available: true; filled: number; failed: number; nextCursor?: string }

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
  list: guardOf(TRASH_ROWS_VALUE),
  ping: isStringValue,
  capabilities: isCapabilitiesValue,
  integrations: guardOf(INTEGRATIONS_SCHEMA),
  integrationDetail: guardOf(INTEGRATION_DETAIL_SCHEMA),
  cleanSegmentNotes: guardOf(SEGMENT_NOTE_CLEANUP_SCHEMA),
  detail: guardOf(TRASH_DETAIL_SCHEMA),
  export: guardOf(EXPORT_MARKDOWN_SCHEMA),
  entry: guardOf(TRASH_ENTRY_SCHEMA),
  apply: (value): value is ApplyOutcome[] => Array.isArray(value) && value.every(isApplyOutcomeValue),
  releasePreview: guardOf(RELEASE_PREVIEW_VALUE),
  purgeSelection: guardOf(PURGE_SELECTION_VALUE),
  empty: guardOf(PURGE_STATS_SCHEMA),
  orphans: readonlyGuardOf(ORPHAN_REPORT_SCHEMA),
  attachmentOrphans: guardOf(ATTACHMENT_ORPHAN_REPORT_SCHEMA),
  attachmentClean: guardOf(ATTACHMENT_CLEANUP_SCHEMA),
  projectionOrphans: guardOf(PROJECTION_CACHE_ORPHAN_REPORT_SCHEMA),
  projectionClean: guardOf(PROJECTION_CACHE_CLEANUP_SCHEMA),
  archiveList: guardOf(ARCHIVE_LIST_VALUE),
  archiveDetail: guardOf(ARCHIVE_DETAIL_SCHEMA),
  archiveExport: guardOf(EXPORT_MARKDOWN_SCHEMA),
  progress: isWriteProgressWire,
  search: readonlyGuardOf(SEARCH_PAGE_SCHEMA),
  archiveSearch: readonlyGuardOf(SEARCH_PAGE_SCHEMA),
  searchPreview: readonlyGuardOf(SEARCH_PREVIEW_SCHEMA),
  archiveSearchPreview: readonlyGuardOf(SEARCH_PREVIEW_SCHEMA),
  filterPreview: isFilterPreviewValue,
  rowTitles: isRowTitlesValue,
  projectionWarm: isProjectionWarmValue,
} satisfies Record<JsonRouteName, WireValueGuard<unknown>>
