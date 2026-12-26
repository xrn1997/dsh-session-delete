/**
 * 「按条件移入回收站」的纯条件解析、日期归一与待移入范围折叠（零 React / DOM 依赖）：
 * `use-filter-move.ts` 与 `date-range-picker.tsx` 共用同一份日期与条件口径。
 */
import { FILTER_IDLE_DAYS_MAX } from '../../../shared/routes.js'
import { foldCoveredRoots } from '../../../shared/filter-roots.js'
import type { FilterMoveGuard } from '../../../shared/routes.js'
import type { FilterPreviewWire } from '../../../shared/wire.js'

export type FilterPreviewReady = Extract<FilterPreviewWire, { readonly available: true }>

const BYTES_PER_MB = 1024 * 1024
const MAX_MIN_SIZE_MB = 1024 * 1024
const DECIMAL_NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)$/u

export const DATE_MIN_YEAR = 1970
export const DATE_MAX_YEAR = 9999

export interface LocalDateParts {
  readonly year: number
  readonly month: number
  readonly day: number
}

const pad2 = (value: number): string => String(value).padStart(2, '0')
const pad4 = (value: number): string => String(value).padStart(4, '0')

export function toIsoDate(year: number, month: number, day: number): string {
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`
}

/** 解析用户输入的日期：支持 `YYYY-MM-DD`、`YYYY/M/D`、`YYYY.M.D`、`YYYY-M-D` 与 `YYYYMMDD`，限定合法公历与 1970–9999 年。 */
export function parseLooseDate(raw: string): LocalDateParts | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const sep = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/u.exec(trimmed)
  const compact = sep === null ? /^(\d{4})(\d{2})(\d{2})$/u.exec(trimmed) : null
  const match = sep ?? compact
  if (match === null) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < DATE_MIN_YEAR || year > DATE_MAX_YEAR || month < 1 || month > 12 || day < 1 || day > 31) return null
  const probe = new Date(year, month - 1, day)
  if (probe.getFullYear() !== year || probe.getMonth() !== month - 1 || probe.getDate() !== day) return null
  return { year, month, day }
}

/** 归一为 `YYYY-MM-DD`；空白归一为空串，非法日期保持原样交给校验报错。 */
export function normalizeLooseDate(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  const parsed = parseLooseDate(trimmed)
  return parsed === null ? raw : toIsoDate(parsed.year, parsed.month, parsed.day)
}

export type ParsedField<T> = { readonly ok: true; readonly value: T | undefined } | { readonly ok: false }

export function parseIdleDays(raw: string): ParsedField<number> {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, value: undefined }
  if (!/^\d+$/u.test(trimmed)) return { ok: false }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < 1 || value > FILTER_IDLE_DAYS_MAX) return { ok: false }
  return { ok: true, value }
}

export function parseMinBytes(raw: string): ParsedField<number> {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, value: undefined }
  if (!DECIMAL_NUMBER.test(trimmed)) return { ok: false }
  const mb = Number(trimmed)
  if (!Number.isFinite(mb) || mb <= 0 || mb > MAX_MIN_SIZE_MB) return { ok: false }
  const bytes = Math.round(mb * BYTES_PER_MB)
  if (!Number.isSafeInteger(bytes) || bytes < 1) return { ok: false }
  return { ok: true, value: bytes }
}

/** 按用户本地时区折成当日起点（00:00:00.000）或终点（23:59:59.999）毫秒时间戳；兼容松散日期输入。 */
export function parseDateBound(raw: string, endOfDay: boolean): ParsedField<number> {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, value: undefined }
  const parsed = parseLooseDate(trimmed)
  if (parsed === null) return { ok: false }
  const { year, month, day } = parsed
  const date = endOfDay ? new Date(year, month - 1, day, 23, 59, 59, 999) : new Date(year, month - 1, day, 0, 0, 0, 0)
  let time = date.getTime()
  // 东时区下 1970-01-01 00:00:00 本地时间戳略小于 0；钳至 0 以保持起止日对称并符合非负整数契约。
  if (!endOfDay && year === DATE_MIN_YEAR && month === 1 && day === 1 && time < 0) time = 0
  if (
    !Number.isFinite(time) ||
    time < 0 ||
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return { ok: false }
  }
  return { ok: true, value: time }
}

export interface ComputedFilterScope {
  readonly affectedCount: number
  readonly ownedCount: number
  readonly followingIds: ReadonlySet<string>
  readonly chunks: readonly { readonly ids: readonly string[]; readonly guard: FilterMoveGuard }[]
}

/** 由服务端预览报告与当前已勾选集合推导实际影响数、归属数、连带跟随子会话与提交分块。 */
export function computeFilterScope(
  report: FilterPreviewReady | null,
  selectableIds: readonly string[],
): ComputedFilterScope {
  const followingIds = new Set<string>()
  if (report === null) return { affectedCount: 0, ownedCount: 0, followingIds, chunks: [] }
  if (report.moveScope.kind === 'all') {
    return {
      affectedCount: report.moveScope.total,
      ownedCount: report.moveScope.owned,
      followingIds,
      chunks: report.moveScope.chunks,
    }
  }
  const selected = new Set(selectableIds)
  const ownedIds = report.preview.filter((row) => row.owned && selected.has(row.sessionId)).map((row) => row.sessionId)
  const descendantsByParent = new Map<string, string[]>()
  for (const child of report.moveScope.followers) {
    const activeParents = child.via.filter((id) => selected.has(id))
    if (activeParents.length === 0) continue
    if (selected.has(child.sessionId)) {
      for (const parent of activeParents) {
        const list = descendantsByParent.get(parent)
        if (list === undefined) descendantsByParent.set(parent, [child.sessionId])
        else list.push(child.sessionId)
      }
      continue
    }
    followingIds.add(child.sessionId)
    if (child.owned) ownedIds.push(child.sessionId)
  }
  const submitIds = foldCoveredRoots(selectableIds, descendantsByParent)
  const submitSet = new Set(submitIds)
  const coveredIds = selectableIds.filter((id) => !submitSet.has(id))
  return {
    affectedCount: selected.size + followingIds.size,
    ownedCount: ownedIds.length,
    followingIds,
    chunks:
      submitIds.length === 0
        ? []
        : [{ ids: submitIds, guard: { extraIds: [...coveredIds, ...followingIds], ownedIds } }],
  }
}
