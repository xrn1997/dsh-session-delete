/**
 * 筛选条件收在顶部紧凑工具栏的三个下拉浮层里（来源范围 / 时间与体积 / 项目与会话），
 * 已生效条件以可一键移除的标签展示，为下方命中会话列表留出最大视口空间。
 * 只有提交表单才会发起只读预览。
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react'
import type { Translate } from '../../lib/copy.js'
import { clampInline, fitBlock } from '../../ui/anchor-fit.js'
import { Button } from '../../ui/Button.js'
import { Checkbox } from '../../ui/Checkbox.js'
import {
  IconChevronDownOutlineRegular,
  IconClockOutlineRegular,
  IconCloseOutlineRegular,
  IconFiltersOutlineRegular,
  IconFolderOutlineRegular,
  IconSearchOutlineRegular,
} from '../../ui/icons.js'
import type { FilterMoveView } from './use-filter-move.js'
import { DateRangePicker } from './date-range-picker.js'

type FilterGroupId = 'scope' | 'metrics' | 'match'

interface FilterFieldsProps {
  readonly filter: FilterMoveView
  readonly t: Translate
}

interface ActiveChip {
  readonly key: string
  readonly group: FilterGroupId
  readonly focusName?: string | undefined
  readonly label: string
  readonly value?: string | undefined
  readonly invalid?: boolean | undefined
  readonly onClear: () => void
}

function ThresholdField({
  filter,
  t,
  name,
  errorId,
  describeError,
}: FilterFieldsProps & {
  name: 'idleDays' | 'minSizeMb'
  errorId: string
  describeError: boolean
}): ReactElement {
  const id = useId()
  const days = name === 'idleDays'
  const presets = days ? [7, 30, 90, 180] : [1, 10, 50]
  const value = filter[name]
  const invalid = days ? filter.idleDaysInvalid : filter.minSizeInvalid
  const change = (next: string): void => {
    if (days) filter.setIdleDays(next)
    else filter.setMinSizeMb(next)
  }
  const descriptions = [`${id}-unit`, days ? '' : `${id}-hint`, describeError ? errorId : ''].filter(Boolean)
  return (
    <div className="sd-filter-field">
      <div className="sd-filter-caption">
        <label htmlFor={id}>{t(days ? 'maintenance.filter.idleDays' : 'maintenance.filter.minSizeMb')}</label>
        {days ? null : (
          <span id={`${id}-hint`} className="sd-maint-note">
            {t('maintenance.filter.sizeHint')}
          </span>
        )}
      </div>
      <div className="sd-filter-threshold">
        <div className="sd-settings-value sd-config-input">
          <input
            id={id}
            name={name}
            type="text"
            inputMode={days ? 'numeric' : 'decimal'}
            enterKeyHint="search"
            aria-invalid={invalid || undefined}
            aria-describedby={descriptions.join(' ')}
            value={value}
            placeholder={t(days ? 'maintenance.filter.idleDaysPlaceholder' : 'maintenance.filter.minSizeMbPlaceholder')}
            onChange={(event) => change(event.target.value)}
          />
          <span id={`${id}-unit`} className="sd-settings-unit">
            {t(days ? 'maintenance.filter.unitDays' : 'maintenance.filter.unitMb')}
          </span>
        </div>
        <div className="sd-filter-presets">
          {presets.map((n) => {
            const active = value.trim() === String(n)
            return (
              <button
                key={n}
                type="button"
                className="sd-filter-preset"
                aria-pressed={active}
                onClick={() => change(active ? '' : String(n))}
              >
                {t(days ? 'maintenance.filter.presetDays' : 'maintenance.filter.presetMb', { n })}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function FilterPopover({
  panelId,
  labelId,
  size,
  triggerRef,
  focusRequest,
  layoutSignal,
  onClose,
  children,
}: {
  panelId: string
  labelId: string
  size: 'compact' | 'wide'
  triggerRef: RefObject<HTMLButtonElement | null>
  focusRequest: { readonly name: string | null; readonly seq: number }
  layoutSignal: string | null
  onClose: (refocus: boolean) => void
  children: ReactNode
}): ReactElement {
  const panelRef = useRef<HTMLDivElement | null>(null)

  // Top Layer 的 show/hide 仅跟挂载与卸载走；layoutSignal 变化只重算位置，不反复 hidePopover 抢掉输入框焦点。
  useLayoutEffect(() => {
    const panelEl = panelRef.current
    if (panelEl === null) return
    const supportsPopover = typeof panelEl.showPopover === 'function'
    if (!supportsPopover) return
    panelEl.setAttribute('popover', 'manual')
    try {
      if (!panelEl.matches(':popover-open')) panelEl.showPopover()
    } catch {
      // 节点未挂进活动文档时走 fixed 兜底。
    }
    return () => {
      try {
        if (panelEl.matches(':popover-open')) panelEl.hidePopover()
      } catch {
        // 节点卸载时无需再收起。
      }
    }
  }, [])

  useLayoutEffect(() => {
    const panelEl = panelRef.current
    const triggerEl = triggerRef.current
    if (panelEl === null || triggerEl === null) return

    const EDGE = 8
    const GAP = 6
    const place = (): void => {
      const rect = triggerEl.getBoundingClientRect()
      // jsdom 不做布局计算（全零矩形）：直接显形以通过可见性断言。
      if (rect.width === 0 && rect.height === 0) {
        panelEl.style.visibility = 'visible'
        return
      }
      panelEl.style.maxHeight = ''
      const box = panelEl.getBoundingClientRect()
      const aboveAvail = Math.max(0, rect.top - GAP - EDGE)
      const belowAvail = Math.max(0, window.innerHeight - rect.bottom - GAP - EDGE)
      const fit = fitBlock({
        anchorTop: rect.top,
        anchorBottom: rect.bottom,
        blockSize: box.height,
        preferred: 'bottom',
        gap: GAP,
        edgeMargin: EDGE,
        viewportBlockSize: window.innerHeight,
      })
      // 上下均装不下完整高度时，取可用空间更大的一侧，避免贴底按钮把浮层挤出视口底缘。
      const placement: 'top' | 'bottom' =
        fit.placement === 'bottom' && box.height > belowAvail && aboveAvail > belowAvail ? 'top' : fit.placement
      const chosenAvail = placement === 'top' ? aboveAvail : belowAvail
      const maxHeight = Math.min(window.innerHeight - EDGE * 2, Math.max(120, Math.floor(chosenAvail)))
      const clampedHeight = Math.min(box.height, maxHeight)
      const centerX = rect.left + box.width / 2
      const rawTop = placement === 'top' ? rect.top - GAP - clampedHeight : rect.bottom + GAP
      const top = Math.min(Math.max(EDGE, rawTop), Math.max(EDGE, window.innerHeight - EDGE - clampedHeight))
      panelEl.style.left = `${clampInline(centerX, box.width, EDGE, window.innerWidth)}px`
      panelEl.style.top = `${top}px`
      panelEl.style.maxHeight = `${maxHeight}px`
      panelEl.style.visibility = 'visible'
    }

    const onScroll = (event: Event): void => {
      if (event.target instanceof Node && panelEl.contains(event.target)) return
      place()
    }

    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [triggerRef, layoutSignal])

  useEffect(() => {
    const panelEl = panelRef.current
    if (panelEl === null) return
    const target =
      focusRequest.name !== null
        ? panelEl.querySelector<HTMLElement>(`[name="${focusRequest.name}"]`)
        : panelEl.querySelector<HTMLElement>('input, button')
    target?.focus({ preventScroll: true })

    const inside = (node: EventTarget | null): boolean =>
      node instanceof Node && (panelEl.contains(node) || triggerRef.current?.contains(node) === true)

    const onPointerDown = (event: PointerEvent): void => {
      if (inside(event.target)) return
      onClose(false)
    }
    const onFocusIn = (event: FocusEvent): void => {
      if (inside(event.target)) return
      onClose(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('focusin', onFocusIn)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('focusin', onFocusIn)
    }
  }, [focusRequest, onClose, triggerRef])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if ((event.nativeEvent as { isComposing?: boolean }).isComposing === true) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose(true)
    }
  }

  return (
    <div
      ref={panelRef}
      id={panelId}
      role="group"
      aria-labelledby={labelId}
      data-sd-popover="true"
      data-size={size}
      className="sd-filter-popover"
      style={{ visibility: 'hidden' }}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>
  )
}

function buildActiveChips(filter: FilterMoveView, t: Translate): ActiveChip[] {
  const chips: ActiveChip[] = []
  if (filter.unownedOnly) {
    chips.push({
      key: 'unownedOnly',
      group: 'scope',
      label: t('maintenance.filter.unownedOnly'),
      onClear: () => filter.toggleUnownedOnly(),
    })
  }
  if (filter.archivedOnly) {
    chips.push({
      key: 'archivedOnly',
      group: 'scope',
      label: t('maintenance.filter.archivedOnly'),
      onClear: () => filter.toggleArchivedOnly(),
    })
  }
  if (filter.idleDays.trim() !== '') {
    chips.push({
      key: 'idleDays',
      group: 'metrics',
      focusName: 'idleDays',
      label: t('maintenance.filter.idleDays'),
      value: filter.idleDays.trim(),
      invalid: filter.idleDaysInvalid,
      onClear: () => filter.setIdleDays(''),
    })
  }
  if (filter.minSizeMb.trim() !== '') {
    chips.push({
      key: 'minSizeMb',
      group: 'metrics',
      focusName: 'minSizeMb',
      label: t('maintenance.filter.minSizeMb'),
      value: filter.minSizeMb.trim(),
      invalid: filter.minSizeInvalid,
      onClear: () => filter.setMinSizeMb(''),
    })
  }
  const trimmedAfter = filter.activityAfter.trim()
  const trimmedBefore = filter.activityBefore.trim()
  if (trimmedAfter !== '' || trimmedBefore !== '') {
    chips.push({
      key: 'dates',
      group: 'metrics',
      focusName: 'activityAfter',
      label: t('maintenance.filter.dateRange'),
      value: `${trimmedAfter || '…'} → ${trimmedBefore || '…'}`,
      invalid: filter.dateRangeInvalid,
      onClear: () => filter.clearDates(),
    })
  }
  if (filter.projectQuery.trim() !== '') {
    chips.push({
      key: 'projectQuery',
      group: 'match',
      focusName: 'projectQuery',
      label: t('maintenance.filter.projectQuery'),
      value: filter.projectQuery.trim(),
      onClear: () => filter.setProjectQuery(''),
    })
  }
  if (filter.titleQuery.trim() !== '') {
    chips.push({
      key: 'titleQuery',
      group: 'match',
      focusName: 'titleQuery',
      label: t('maintenance.filter.titleQuery'),
      value: filter.titleQuery.trim(),
      onClear: () => filter.setTitleQuery(''),
    })
  }
  if (filter.idPrefix.trim() !== '') {
    chips.push({
      key: 'idPrefix',
      group: 'match',
      focusName: 'idPrefix',
      label: t('maintenance.filter.idPrefix'),
      value: filter.idPrefix.trim(),
      onClear: () => filter.setIdPrefix(''),
    })
  }
  return chips
}

export function FilterFields({
  filter,
  t,
  formRef,
}: FilterFieldsProps & { formRef: Ref<HTMLFormElement> }): ReactElement {
  const id = useId()
  const errorId = `${id}-error`
  const { busy, validationError } = filter
  const canScan = filter.hasCondition && validationError === null && !busy
  const [openGroup, setOpenGroup] = useState<FilterGroupId | null>(null)
  const [calendarOpen, setCalendarOpen] = useState(false)
  const [focusRequest, setFocusRequest] = useState<{ readonly name: string | null; readonly seq: number }>({
    name: null,
    seq: 0,
  })
  const scopeTriggerRef = useRef<HTMLButtonElement | null>(null)
  const metricsTriggerRef = useRef<HTMLButtonElement | null>(null)
  const matchTriggerRef = useRef<HTMLButtonElement | null>(null)

  const activeGroup = busy ? null : openGroup
  const triggerRefOf = useCallback(
    (group: FilterGroupId): RefObject<HTMLButtonElement | null> =>
      group === 'scope' ? scopeTriggerRef : group === 'metrics' ? metricsTriggerRef : matchTriggerRef,
    [],
  )

  const filterRef = useRef(filter)
  filterRef.current = filter

  const closePopover = useCallback(
    (refocus: boolean): void => {
      filterRef.current.normalizeDates()
      setOpenGroup((current) => {
        if (refocus && current !== null) triggerRefOf(current).current?.focus()
        return null
      })
      setCalendarOpen(false)
      setFocusRequest((current) => ({ name: null, seq: current.seq }))
    },
    [triggerRefOf],
  )

  const toggleGroup = (group: FilterGroupId): void => {
    filterRef.current.normalizeDates()
    setCalendarOpen(false)
    setFocusRequest((current) => ({ name: null, seq: current.seq + 1 }))
    setOpenGroup((current) => (current === group ? null : group))
  }

  const openFor = (group: FilterGroupId, target?: string): void => {
    filterRef.current.normalizeDates()
    setCalendarOpen(false)
    setFocusRequest((current) => ({ name: target ?? null, seq: current.seq + 1 }))
    setOpenGroup(group)
  }

  const scopeCount = Number(filter.unownedOnly) + Number(filter.archivedOnly)
  const metricsCount =
    Number(filter.idleDays.trim() !== '') +
    Number(filter.minSizeMb.trim() !== '') +
    Number(filter.activityAfter.trim() !== '' || filter.activityBefore.trim() !== '')
  const matchCount =
    Number(filter.projectQuery.trim() !== '') +
    Number(filter.titleQuery.trim() !== '') +
    Number(filter.idPrefix.trim() !== '')
  const metricsInvalid = filter.idleDaysInvalid || filter.minSizeInvalid || filter.dateRangeInvalid
  const chips = buildActiveChips(filter, t)

  const matches = [
    ['projectQuery', (value: string) => filter.setProjectQuery(value)],
    ['titleQuery', (value: string) => filter.setTitleQuery(value)],
    ['idPrefix', (value: string) => filter.setIdPrefix(value)],
  ] as const

  const groups: readonly {
    readonly id: FilterGroupId
    readonly label: string
    readonly icon: ReactElement
    readonly count: number
    readonly invalid?: boolean
    readonly size: 'compact' | 'wide'
    readonly ref: RefObject<HTMLButtonElement | null>
  }[] = [
    {
      id: 'scope',
      label: t('maintenance.filter.groupScope'),
      icon: <IconFiltersOutlineRegular size={15} />,
      count: scopeCount,
      size: 'compact',
      ref: scopeTriggerRef,
    },
    {
      id: 'metrics',
      label: t('maintenance.filter.groupMetrics'),
      icon: <IconClockOutlineRegular size={15} />,
      count: metricsCount,
      invalid: metricsInvalid,
      size: 'wide',
      ref: metricsTriggerRef,
    },
    {
      id: 'match',
      label: t('maintenance.filter.groupMatch'),
      icon: <IconFolderOutlineRegular size={15} />,
      count: matchCount,
      size: 'compact',
      ref: matchTriggerRef,
    },
  ]

  const renderGroupContent = (group: FilterGroupId): ReactElement => {
    if (group === 'scope') {
      return (
        <fieldset disabled={busy} className="sd-filter-popover-body sd-filter-scope-list">
          {(['unownedOnly', 'archivedOnly'] as const).map((name) => (
            <label key={name}>
              <Checkbox
                checked={filter[name]}
                label={t(`maintenance.filter.${name}`)}
                disabled={busy}
                onChange={() => (name === 'unownedOnly' ? filter.toggleUnownedOnly() : filter.toggleArchivedOnly())}
              />
              <span>{t(`maintenance.filter.${name}`)}</span>
            </label>
          ))}
        </fieldset>
      )
    }
    if (group === 'metrics') {
      const describeIdle = filter.idleDaysInvalid
      const describeMinSize = !filter.idleDaysInvalid && filter.minSizeInvalid
      const describeDate = !filter.idleDaysInvalid && !filter.minSizeInvalid && filter.dateRangeInvalid
      return (
        <fieldset disabled={busy} className="sd-filter-popover-body">
          <ThresholdField name="idleDays" filter={filter} t={t} errorId={errorId} describeError={describeIdle} />
          <ThresholdField name="minSizeMb" filter={filter} t={t} errorId={errorId} describeError={describeMinSize} />
          <DateRangePicker
            filter={filter}
            t={t}
            errorId={errorId}
            describeError={describeDate}
            onCalendarOpenChange={setCalendarOpen}
          />
          {validationError === null ? null : (
            <div id={errorId} role="alert" className="sd-maint-note sd-config-error">
              {validationError}
            </div>
          )}
        </fieldset>
      )
    }
    return (
      <fieldset disabled={busy} className="sd-filter-popover-body">
        {matches.map(([name, change]) => (
          <div className="sd-filter-field" key={name}>
            <label className="sd-filter-caption" htmlFor={`${id}-${name}`}>
              {t(`maintenance.filter.${name}`)}
            </label>
            <input
              id={`${id}-${name}`}
              name={name}
              className="sd-config-input"
              type="text"
              enterKeyHint="search"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={filter[name]}
              placeholder={t(`maintenance.filter.${name}Placeholder`)}
              onChange={(event) => change(event.target.value)}
            />
          </div>
        ))}
      </fieldset>
    )
  }

  return (
    <form
      ref={formRef}
      role="search"
      aria-label={t('maintenance.filter.title')}
      className="sd-filter-form"
      onSubmit={(event) => {
        event.preventDefault()
        filter.normalizeDates()
        if (!canScan) return
        setOpenGroup(null)
        setCalendarOpen(false)
        setFocusRequest((current) => ({ name: null, seq: current.seq }))
        void filter.runScan()
      }}
      onKeyDown={(event) => {
        // 输入法选词不能触发预览。
        if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault()
      }}
      noValidate
    >
      <div className="sd-filter-bar">
        <div className="sd-filter-triggers">
          {groups.map((group) => {
            const isOpen = activeGroup === group.id
            const labelId = `${id}-label-${group.id}`
            const panelId = `${id}-panel-${group.id}`
            return (
              <div key={group.id} className="sd-filter-group">
                <button
                  ref={group.ref}
                  type="button"
                  className="sd-filter-trigger"
                  data-filter-trigger={group.id}
                  data-active={group.count > 0 || undefined}
                  data-invalid={group.invalid || undefined}
                  aria-expanded={isOpen}
                  aria-controls={isOpen ? panelId : undefined}
                  disabled={busy}
                  onClick={() => toggleGroup(group.id)}
                  onKeyDown={(event) => {
                    if (isOpen && event.key === 'Escape') {
                      event.preventDefault()
                      event.stopPropagation()
                      closePopover(true)
                    }
                  }}
                >
                  <span className="sd-filter-trigger-icon" aria-hidden="true">
                    {group.icon}
                  </span>
                  <span id={labelId}>{group.label}</span>
                  {group.count > 0 ? <span className="sd-filter-badge">{group.count}</span> : null}
                  <span className="sd-filter-chevron" aria-hidden="true">
                    <IconChevronDownOutlineRegular size={14} />
                  </span>
                </button>
                {isOpen ? (
                  <FilterPopover
                    panelId={panelId}
                    labelId={labelId}
                    size={group.size}
                    triggerRef={group.ref}
                    focusRequest={focusRequest}
                    layoutSignal={
                      group.id === 'metrics' ? `${validationError ?? ''}|${calendarOpen ? '1' : '0'}` : null
                    }
                    onClose={closePopover}
                  >
                    {renderGroupContent(group.id)}
                  </FilterPopover>
                ) : null}
              </div>
            )
          })}
        </div>

        <div className="sd-filter-actions">
          <Button
            size="sm"
            disabled={!filter.hasAnyValue || busy}
            onClick={() => {
              setOpenGroup(null)
              setCalendarOpen(false)
              setFocusRequest((current) => ({ name: null, seq: current.seq }))
              filter.resetFilters()
            }}
          >
            {t('maintenance.filter.reset')}
          </Button>
          <Button
            type="submit"
            size="sm"
            variant={filter.report?.totalSessions ? 'outline' : 'primary'}
            disabled={!canScan}
            icon={<IconSearchOutlineRegular size={15} />}
          >
            {t(filter.scanning ? 'maintenance.filter.scanning' : 'maintenance.filter.scan')}
          </Button>
        </div>
      </div>

      {chips.length > 0 ? (
        <div className="sd-filter-chips" data-dsh-session-delete="filter-chips">
          {chips.map((chip) => {
            const fullLabel = chip.value === undefined ? chip.label : `${chip.label} ${chip.value}`
            return (
              <span key={chip.key} className="sd-filter-chip" data-invalid={chip.invalid || undefined}>
                <button
                  type="button"
                  className="sd-filter-chip-edit"
                  disabled={busy}
                  onClick={() => openFor(chip.group, chip.focusName)}
                >
                  <span className="sd-filter-chip-label">{chip.label}</span>
                  {chip.value === undefined ? null : <span className="sd-filter-chip-value">{chip.value}</span>}
                </button>
                <button
                  type="button"
                  className="sd-filter-chip-remove"
                  disabled={busy}
                  aria-label={t('maintenance.filter.remove', { label: fullLabel })}
                  onClick={() => chip.onClear()}
                >
                  <IconCloseOutlineRegular size={11} />
                </button>
              </span>
            )
          })}
        </div>
      ) : validationError === null ? (
        <div className="sd-filter-status">
          <span className="sd-maint-note">{t('maintenance.filter.needCondition')}</span>
        </div>
      ) : null}

      {validationError !== null && activeGroup !== 'metrics' ? (
        <div id={errorId} role="alert" className="sd-maint-note sd-config-error">
          {validationError}
        </div>
      ) : null}
    </form>
  )
}
