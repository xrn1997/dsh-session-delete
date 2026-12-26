/**
 * 活动日期范围控件：快捷时间段预设 + 可直接粘贴/编辑的 `YYYY-MM-DD` 统一范围输入条 +
 * 内联双点选范围日历（自动排序起止日、悬停预览区间、年月直跳、键盘方向键漫游）。
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import type { Translate } from '../../lib/copy.js'
import { activeLocale } from '../../lib/format.js'
import {
  IconCalendarOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
} from '../../ui/icons.js'
import {
  DATE_MAX_YEAR,
  DATE_MIN_YEAR,
  normalizeLooseDate,
  parseLooseDate,
  toIsoDate,
  type LocalDateParts,
} from './filter-criteria.js'
import type { FilterMoveView } from './use-filter-move.js'

interface YearMonth {
  readonly year: number
  readonly month: number
}

interface CalendarCell {
  readonly iso: string
  readonly day: number
  readonly outside: boolean
  readonly year: number
  readonly month: number
}

function localToday(): LocalDateParts {
  const now = new Date()
  return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() }
}

function shiftDate(parts: LocalDateParts, deltaDays: number): LocalDateParts {
  const shifted = new Date(parts.year, parts.month - 1, parts.day + deltaDays)
  return { year: shifted.getFullYear(), month: shifted.getMonth() + 1, day: shifted.getDate() }
}

function shiftMonth(view: YearMonth, deltaMonths: number): YearMonth {
  const shifted = new Date(view.year, view.month - 1 + deltaMonths, 1)
  const year = shifted.getFullYear()
  const month = shifted.getMonth() + 1
  if (year < DATE_MIN_YEAR) return { year: DATE_MIN_YEAR, month: 1 }
  if (year > DATE_MAX_YEAR) return { year: DATE_MAX_YEAR, month: 12 }
  return { year, month }
}

function isInSupportedYearRange(parts: LocalDateParts): boolean {
  return parts.year >= DATE_MIN_YEAR && parts.year <= DATE_MAX_YEAR
}

/** 固定 6 行 × 7 列（周一至周日），翻月时日历高度恒定不跳动。 */
function buildCalendarCells(year: number, month: number): readonly CalendarCell[] {
  const firstDow = (new Date(year, month - 1, 1).getDay() + 6) % 7
  const cells: CalendarCell[] = []
  for (let index = 0; index < 42; index += 1) {
    const date = new Date(year, month - 1, 1 - firstDow + index)
    const y = date.getFullYear()
    const m = date.getMonth() + 1
    const d = date.getDate()
    cells.push({
      iso: toIsoDate(y, m, d),
      day: d,
      outside: y !== year || m !== month,
      year: y,
      month: m,
    })
  }
  return cells
}

function buildYearOptions(todayYear: number, viewYear: number): readonly number[] {
  const set = new Set<number>()
  const addRange = (start: number, end: number): void => {
    const from = Math.max(DATE_MIN_YEAR, start)
    const to = Math.min(DATE_MAX_YEAR, end)
    for (let y = from; y <= to; y += 1) set.add(y)
  }
  addRange(todayYear - 10, todayYear + 2)
  addRange(viewYear - 2, viewYear + 2)
  return [...set].sort((a, b) => a - b)
}

function localizedWeekdays(locale: string): readonly string[] {
  try {
    const fmt = new Intl.DateTimeFormat(locale, { weekday: 'narrow' })
    // 2024-01-01 是周一。
    return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(2024, 0, 1 + i)))
  } catch {
    return ['M', 'T', 'W', 'T', 'F', 'S', 'S']
  }
}

function localizedMonths(locale: string): readonly string[] {
  try {
    const fmt = new Intl.DateTimeFormat(locale, { month: 'short' })
    return Array.from({ length: 12 }, (_, i) => fmt.format(new Date(2024, i, 1)))
  } catch {
    return Array.from({ length: 12 }, (_, i) => String(i + 1))
  }
}

function localizedLongDate(locale: string, iso: string): string {
  const parts = parseLooseDate(iso)
  if (parts === null) return iso
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'long' }).format(
      new Date(parts.year, parts.month - 1, parts.day),
    )
  } catch {
    return iso
  }
}

export interface DateRangePickerProps {
  readonly filter: FilterMoveView
  readonly t: Translate
  readonly errorId: string
  readonly describeError: boolean
  readonly onCalendarOpenChange?: (open: boolean) => void
}

export function DateRangePicker({
  filter,
  t,
  errorId,
  describeError,
  onCalendarOpenChange,
}: DateRangePickerProps): ReactElement {
  const labelId = useId()
  const calendarId = useId()
  const today = localToday()
  const todayIso = toIsoDate(today.year, today.month, today.day)
  const locale = activeLocale()

  const parsedAfter = parseLooseDate(filter.activityAfter)
  const parsedBefore = parseLooseDate(filter.activityBefore)
  const validAfter = parsedAfter === null ? null : toIsoDate(parsedAfter.year, parsedAfter.month, parsedAfter.day)
  const validBefore = parsedBefore === null ? null : toIsoDate(parsedBefore.year, parsedBefore.month, parsedBefore.day)
  const hasDates = filter.activityAfter.trim() !== '' || filter.activityBefore.trim() !== ''

  const [calendarOpen, setCalendarOpen] = useState(false)
  const [activeSlot, setActiveSlot] = useState<'after' | 'before'>('after')
  const [pickingEnd, setPickingEnd] = useState(false)
  const [hoverIso, setHoverIso] = useState<string | null>(null)
  const [viewMonth, setViewMonth] = useState<YearMonth>(() => {
    const seed = parsedAfter ?? parsedBefore ?? today
    return { year: seed.year, month: seed.month }
  })
  const [focusedIso, setFocusedIso] = useState<string | null>(null)
  const [pendingFocusIso, setPendingFocusIso] = useState<string | null>(null)
  const toggleBtnRef = useRef<HTMLButtonElement | null>(null)
  const gridRef = useRef<HTMLDivElement | null>(null)

  const setOpen = (next: boolean): void => {
    setCalendarOpen(next)
    if (!next) {
      setPickingEnd(false)
      setHoverIso(null)
    }
    onCalendarOpenChange?.(next)
  }

  useEffect(() => {
    if (pendingFocusIso === null || !calendarOpen) return
    const target = gridRef.current?.querySelector<HTMLButtonElement>(`[data-iso="${pendingFocusIso}"]`)
    if (target !== null && target !== undefined) {
      target.focus({ preventScroll: true })
      setPendingFocusIso(null)
    }
  }, [pendingFocusIso, calendarOpen, viewMonth])

  const todayYear = today.year
  const todayMonth = today.month
  const todayDay = today.day
  const presets = useMemo(() => {
    const base: LocalDateParts = { year: todayYear, month: todayMonth, day: todayDay }
    const last7Start = shiftDate(base, -6)
    const last30Start = shiftDate(base, -29)
    const prevMonthEnd = new Date(todayYear, todayMonth - 1, 0)
    const prevMonthYear = prevMonthEnd.getFullYear()
    const prevMonthNum = prevMonthEnd.getMonth() + 1
    return [
      {
        key: 'last7',
        label: t('maintenance.filter.rangeLast7'),
        after: toIsoDate(last7Start.year, last7Start.month, last7Start.day),
        before: todayIso,
      },
      {
        key: 'last30',
        label: t('maintenance.filter.rangeLast30'),
        after: toIsoDate(last30Start.year, last30Start.month, last30Start.day),
        before: todayIso,
      },
      {
        key: 'thisMonth',
        label: t('maintenance.filter.rangeThisMonth'),
        after: toIsoDate(todayYear, todayMonth, 1),
        before: todayIso,
      },
      {
        key: 'lastMonth',
        label: t('maintenance.filter.rangeLastMonth'),
        after: toIsoDate(prevMonthYear, prevMonthNum, 1),
        before: toIsoDate(prevMonthYear, prevMonthNum, prevMonthEnd.getDate()),
      },
    ] as const
  }, [todayYear, todayMonth, todayDay, todayIso, t])

  const weekdays = useMemo(() => localizedWeekdays(locale), [locale])
  const months = useMemo(() => localizedMonths(locale), [locale])
  const cells = useMemo(() => buildCalendarCells(viewMonth.year, viewMonth.month), [viewMonth.year, viewMonth.month])
  const weeks = useMemo(() => Array.from({ length: 6 }, (_, row) => cells.slice(row * 7, row * 7 + 7)), [cells])
  const years = useMemo(() => buildYearOptions(todayYear, viewMonth.year), [todayYear, viewMonth.year])
  const canPrevMonth = viewMonth.year > DATE_MIN_YEAR || viewMonth.month > 1
  const canNextMonth = viewMonth.year < DATE_MAX_YEAR || viewMonth.month < 12

  const syncViewTo = (raw: string): void => {
    const parsed = parseLooseDate(raw)
    if (parsed !== null) setViewMonth({ year: parsed.year, month: parsed.month })
  }

  const onSelectDay = (cell: CalendarCell): void => {
    if (!isInSupportedYearRange(cell)) return
    setFocusedIso(cell.iso)
    if (cell.outside) setViewMonth({ year: cell.year, month: cell.month })
    const iso = cell.iso
    if ((pickingEnd || activeSlot === 'before') && validAfter !== null) {
      if (iso >= validAfter) filter.setDateRange(validAfter, iso)
      else filter.setDateRange(iso, validAfter)
      setPickingEnd(false)
      setHoverIso(null)
      setActiveSlot('after')
      return
    }
    if (activeSlot === 'before' && validAfter === null) {
      filter.setActivityBefore(iso)
      setPickingEnd(false)
      setHoverIso(null)
      return
    }
    filter.setDateRange(iso, '')
    setPickingEnd(true)
    setActiveSlot('before')
  }

  const onDayKeyDown = (event: KeyboardEvent<HTMLButtonElement>, iso: string): void => {
    const delta =
      event.key === 'ArrowLeft'
        ? -1
        : event.key === 'ArrowRight'
          ? 1
          : event.key === 'ArrowUp'
            ? -7
            : event.key === 'ArrowDown'
              ? 7
              : 0
    if (delta === 0) return
    event.preventDefault()
    const parsed = parseLooseDate(iso)
    if (parsed === null) return
    const next = shiftDate(parsed, delta)
    if (!isInSupportedYearRange(next)) return
    const nextIso = toIsoDate(next.year, next.month, next.day)
    setFocusedIso(nextIso)
    if (next.year !== viewMonth.year || next.month !== viewMonth.month) {
      setViewMonth({ year: next.year, month: next.month })
    }
    setPendingFocusIso(nextIso)
  }

  const cellIsos = useMemo(() => new Set(cells.map((cell) => cell.iso)), [cells])
  const tabbableIso =
    (pendingFocusIso !== null && cellIsos.has(pendingFocusIso) ? pendingFocusIso : null) ??
    (focusedIso !== null && cellIsos.has(focusedIso) ? focusedIso : null) ??
    (validAfter !== null && cellIsos.has(validAfter) ? validAfter : null) ??
    (validBefore !== null && cellIsos.has(validBefore) ? validBefore : null) ??
    (cellIsos.has(todayIso) ? todayIso : null) ??
    cells.find((cell) => !cell.outside)?.iso ??
    cells[0]?.iso ??
    ''

  const isPreview = pickingEnd && validAfter !== null && hoverIso !== null
  let rangeStart: string | null = null
  let rangeEnd: string | null = null
  if (validAfter !== null && validBefore !== null && validAfter <= validBefore) {
    rangeStart = validAfter
    rangeEnd = validBefore
  } else if (isPreview) {
    rangeStart = hoverIso < validAfter ? hoverIso : validAfter
    rangeEnd = hoverIso < validAfter ? validAfter : hoverIso
  } else if (validAfter !== null && validBefore === null) {
    rangeStart = validAfter
    rangeEnd = validAfter
  } else if (validAfter === null && validBefore !== null) {
    rangeStart = validBefore
    rangeEnd = validBefore
  }

  const isCurrentMonth = viewMonth.year === today.year && viewMonth.month === today.month

  return (
    <div className="sd-filter-field" role="group" aria-labelledby={labelId}>
      <div className="sd-filter-caption">
        <span id={labelId}>{t('maintenance.filter.dateRange')}</span>
        {hasDates ? (
          <button
            type="button"
            className="sd-sub-btn"
            onClick={() => {
              setPickingEnd(false)
              setHoverIso(null)
              filter.clearDates()
            }}
          >
            <IconCloseOutlineRegular size={12} />
            {t('maintenance.filter.clearDates')}
          </button>
        ) : null}
      </div>

      <div className="sd-filter-presets sd-date-presets">
        {presets.map((preset) => {
          const active = validAfter === preset.after && validBefore === preset.before
          return (
            <button
              key={preset.key}
              type="button"
              className="sd-filter-preset"
              aria-pressed={active}
              onClick={() => {
                setPickingEnd(false)
                setHoverIso(null)
                if (active) {
                  filter.clearDates()
                  return
                }
                filter.setDateRange(preset.after, preset.before)
                syncViewTo(preset.before)
              }}
            >
              {preset.label}
            </button>
          )
        })}
      </div>

      <div className="sd-date-range-bar" data-invalid={filter.dateRangeInvalid || undefined}>
        <input
          className="sd-date-input"
          name="activityAfter"
          type="text"
          inputMode="numeric"
          enterKeyHint="search"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          aria-label={t('maintenance.filter.dateFrom')}
          aria-invalid={filter.dateRangeInvalid || undefined}
          aria-describedby={describeError ? errorId : undefined}
          data-slot-active={calendarOpen && activeSlot === 'after' ? 'true' : undefined}
          placeholder={t('maintenance.filter.dateFrom')}
          value={filter.activityAfter}
          onFocus={() => setActiveSlot('after')}
          onClick={() => {
            setActiveSlot('after')
            if (!calendarOpen) {
              syncViewTo(filter.activityAfter || filter.activityBefore)
              setOpen(true)
            }
          }}
          onChange={(event) => {
            const next = event.target.value
            setPickingEnd(false)
            filter.setActivityAfter(next)
            syncViewTo(next)
          }}
          onBlur={() => {
            const normalized = normalizeLooseDate(filter.activityAfter)
            if (normalized !== filter.activityAfter) {
              filter.normalizeDates()
              syncViewTo(normalized)
            }
          }}
        />
        <span className="sd-date-sep" aria-hidden="true">
          →
        </span>
        <input
          className="sd-date-input"
          name="activityBefore"
          type="text"
          inputMode="numeric"
          enterKeyHint="search"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          aria-label={t('maintenance.filter.dateTo')}
          aria-invalid={filter.dateRangeInvalid || undefined}
          aria-describedby={describeError ? errorId : undefined}
          data-slot-active={calendarOpen && activeSlot === 'before' ? 'true' : undefined}
          placeholder={t('maintenance.filter.dateTo')}
          value={filter.activityBefore}
          onFocus={() => setActiveSlot('before')}
          onClick={() => {
            setActiveSlot('before')
            if (!calendarOpen) {
              syncViewTo(filter.activityBefore || filter.activityAfter)
              setOpen(true)
            }
          }}
          onChange={(event) => {
            const next = event.target.value
            setPickingEnd(false)
            filter.setActivityBefore(next)
            syncViewTo(next)
          }}
          onBlur={() => {
            const normalized = normalizeLooseDate(filter.activityBefore)
            if (normalized !== filter.activityBefore) {
              filter.normalizeDates()
              syncViewTo(normalized)
            }
          }}
        />
        <button
          ref={toggleBtnRef}
          type="button"
          className="sd-date-cal-toggle"
          aria-label={t('maintenance.filter.calendarToggle')}
          aria-expanded={calendarOpen}
          aria-controls={calendarOpen ? calendarId : undefined}
          onClick={() => {
            if (!calendarOpen) syncViewTo(filter.activityAfter || filter.activityBefore)
            setOpen(!calendarOpen)
          }}
        >
          <IconCalendarOutlineRegular size={15} />
        </button>
      </div>

      {calendarOpen ? (
        <div
          id={calendarId}
          className="sd-cal"
          onMouseLeave={() => setHoverIso(null)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setOpen(false)
              toggleBtnRef.current?.focus()
            }
          }}
        >
          <div className="sd-cal-head">
            <button
              type="button"
              className="sd-cal-nav"
              aria-label={t('maintenance.filter.prevMonth')}
              disabled={!canPrevMonth}
              onClick={() => setViewMonth((cur) => shiftMonth(cur, -1))}
            >
              <IconChevronLeftOutlineRegular size={15} />
            </button>
            <div className="sd-cal-ym">
              <select
                className="sd-cal-select"
                aria-label={t('maintenance.filter.year')}
                value={viewMonth.year}
                onChange={(event) => setViewMonth((cur) => ({ ...cur, year: Number(event.target.value) }))}
              >
                {years.map((y) => (
                  <option key={y} value={y}>
                    {y}
                  </option>
                ))}
              </select>
              <select
                className="sd-cal-select"
                aria-label={t('maintenance.filter.month')}
                value={viewMonth.month}
                onChange={(event) => setViewMonth((cur) => ({ ...cur, month: Number(event.target.value) }))}
              >
                {months.map((label, index) => (
                  <option key={label} value={index + 1}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            {isCurrentMonth ? null : (
              <button
                type="button"
                className="sd-cal-today"
                onClick={() => setViewMonth({ year: today.year, month: today.month })}
              >
                {t('maintenance.filter.today')}
              </button>
            )}
            <button
              type="button"
              className="sd-cal-nav"
              aria-label={t('maintenance.filter.nextMonth')}
              disabled={!canNextMonth}
              onClick={() => setViewMonth((cur) => shiftMonth(cur, 1))}
            >
              <IconChevronRightOutlineRegular size={15} />
            </button>
          </div>

          <div className="sd-cal-weekdays" aria-hidden="true">
            {weekdays.map((day, index) => (
              <span key={index}>{day}</span>
            ))}
          </div>

          <div ref={gridRef} className="sd-cal-grid" role="grid" aria-labelledby={labelId}>
            {weeks.map((week, rowIndex) => (
              <div key={rowIndex} role="row" style={{ display: 'contents' }}>
                {week.map((cell) => {
                  const supported = isInSupportedYearRange(cell)
                  let edge: 'start' | 'end' | 'both' | undefined
                  let inRange = false
                  if (rangeStart !== null && rangeEnd !== null) {
                    if (rangeStart === rangeEnd && cell.iso === rangeStart) edge = 'both'
                    else if (cell.iso === rangeStart) edge = 'start'
                    else if (cell.iso === rangeEnd) edge = 'end'
                    else if (cell.iso > rangeStart && cell.iso < rangeEnd) inRange = true
                  }
                  const previewCell =
                    isPreview &&
                    rangeStart !== null &&
                    rangeEnd !== null &&
                    cell.iso >= rangeStart &&
                    cell.iso <= rangeEnd
                  const isSelectedAnchor =
                    cell.iso === validAfter || (validBefore !== null && cell.iso === validBefore && !isPreview)
                  return (
                    <div key={cell.iso} role="gridcell" style={{ display: 'contents' }}>
                      <button
                        type="button"
                        className="sd-cal-day"
                        tabIndex={cell.iso === tabbableIso ? 0 : -1}
                        disabled={!supported}
                        data-iso={cell.iso}
                        data-outside={cell.outside || undefined}
                        data-today={cell.iso === todayIso || undefined}
                        data-edge={edge}
                        data-in-range={inRange || undefined}
                        data-preview={previewCell && !isSelectedAnchor ? 'true' : undefined}
                        aria-label={localizedLongDate(locale, cell.iso)}
                        aria-pressed={isSelectedAnchor}
                        onFocus={() => setFocusedIso(cell.iso)}
                        onMouseEnter={() => {
                          if (pickingEnd && supported) setHoverIso(cell.iso)
                        }}
                        onClick={() => onSelectDay(cell)}
                        onKeyDown={(event) => onDayKeyDown(event, cell.iso)}
                      >
                        <span>{cell.day}</span>
                      </button>
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
