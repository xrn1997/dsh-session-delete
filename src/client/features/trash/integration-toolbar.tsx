import { useEffect, useId, useState, type RefObject } from 'react'
import type { IntegrationSourceWire } from '../../../shared/wire.js'
import type { Translate } from '../../lib/copy.js'
import {
  IconCheckCircleOutlineRegular,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconCloseOutlineRegular,
  IconFiltersOutlineRegular,
  IconFolderOutlineRegular,
  IconLinkOutlineRegular,
} from '../../ui/icons.js'
import { Tooltip } from '../../ui/Tooltip.js'
import type { SearchInputRef } from '../search/index.js'
import { CLEAR_FILTERS, STATUS_FILTERS, type Group } from './integration-rows.js'
import { PanelToolbar, type PanelToolbarSelection } from './panel-toolbar.js'
import { GROUP_PAGE_SIZE as PAGE } from './use-list-selection.js'

interface FiltersProps {
  sources: readonly IntegrationSourceWire[]
  groups: Group[]
  filters: typeof CLEAR_FILTERS
  change: (next: typeof CLEAR_FILTERS) => void
  t: Translate
}

export function hasFilters(filters: typeof CLEAR_FILTERS) {
  return Object.values(filters).some(Boolean)
}

const filterIcons = {
  source: IconLinkOutlineRegular,
  group: IconFolderOutlineRegular,
  status: IconCheckCircleOutlineRegular,
}

function FilterRow({
  field,
  value,
  onChange,
  options,
  t,
}: {
  field: keyof typeof filterIcons
  value: string
  onChange: (value: string) => void
  options: readonly { id: string; label: string }[]
  t: Translate
}) {
  const id = useId()
  const Icon = filterIcons[field]
  const any = t('integrations.filter.any')
  const selected = options.find((option) => option.id === value)
  return (
    <label className="sd-integration-filter" htmlFor={id} data-active={!!selected}>
      <Icon size={14} />
      <span>{t(`integrations.filter.${field}`)}</span>
      <span className="sd-integration-filter-value" aria-hidden="true">
        {selected?.label ?? any}
      </span>
      <IconChevronDownOutlineRegular size={12} />
      <select
        id={id}
        name={field}
        title={selected?.label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{any}</option>
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  )
}

function Filters({ sources, groups, filters, change, t }: FiltersProps) {
  const [limit, setLimit] = useState(PAGE)
  const page = groups.slice(0, limit)
  const selected = filters.group && groups.find((group) => group.key === filters.group)
  if (selected && !page.includes(selected)) page.push(selected)
  const options = page.map(({ key, sourceLabel, label }) => ({
    id: key,
    label: filters.source || sourceLabel === label ? label : `${sourceLabel} · ${label}`,
  }))
  if (page.length < groups.length) {
    options.push({
      id: 'more',
      label: t('list.group.showMore', {
        shown: page.length,
        total: groups.length,
        remaining: groups.length - page.length,
      }),
    })
  }
  return (
    <div className="sd-integration-filters" role="group" aria-label={t('integrations.filters')}>
      <FilterRow
        field="source"
        options={sources}
        value={filters.source}
        onChange={(source) => change({ ...filters, source, group: '' })}
        t={t}
      />
      <FilterRow
        field="group"
        options={options}
        value={filters.group}
        onChange={(group) => {
          if (group === 'more') setLimit(limit + PAGE)
          else change({ ...filters, group })
        }}
        t={t}
      />
      <FilterRow
        field="status"
        options={Object.entries(STATUS_FILTERS).map(([id, label]) => ({ id, label: t(label) }))}
        value={filters.status}
        onChange={(status) => change({ ...filters, status })}
        t={t}
      />
    </div>
  )
}

interface Props extends FiltersProps {
  hasRows: boolean
  filterToggleRef: RefObject<HTMLButtonElement | null>
  onReset: () => void
  searchInputRef: SearchInputRef
  selection: PanelToolbarSelection
  refreshing: boolean
  busy: boolean
  refresh: () => void
  hasChoices: boolean
}

export function IntegrationRefresh({
  refreshing,
  busy,
  refresh,
  t,
}: Pick<Props, 'refreshing' | 'busy' | 'refresh' | 't'>) {
  // 只有成功读出的清单才挂载此按钮。即使请求瞬间结束，也给手动刷新留一拍确认。
  const [requested, setRequested] = useState(false)
  const done = requested && !refreshing
  useEffect(() => {
    if (!done) return
    const timer = setTimeout(() => setRequested(false), 1200)
    return () => clearTimeout(timer)
  }, [done])
  const label = refreshing ? t('integrations.refreshing') : t('integrations.refresh')
  const feedback = done ? t('integrations.refreshed') : undefined
  return (
    <Tooltip label={feedback ?? label} side="bottom">
      <button
        type="button"
        className="sd-icon-btn sd-integration-refresh"
        aria-label={label}
        aria-description={feedback}
        aria-busy={refreshing || undefined}
        disabled={refreshing || busy}
        onClick={() => {
          setRequested(true)
          refresh()
        }}
      >
        {done ? (
          <IconCheckOutlineRegular size={16} />
        ) : (
          <svg
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M16.5 8a6.8 6.8 0 1 0 -.5 5M16.5 3.6V8h-4.4" />
          </svg>
        )}
      </button>
    </Tooltip>
  )
}

export function IntegrationToolbar(props: Props) {
  const { selection, searchInputRef, filters, change, hasRows, hasChoices, busy, refreshing, t } = props
  const [open, setOpen] = useState(false)
  const count = [filters.source, filters.group, filters.status].filter(Boolean).length
  const reset = t('maintenance.filter.reset')
  const filterAction = (
    <div className="sd-integration-filter-tools" data-active={count > 0}>
      <button
        ref={props.filterToggleRef}
        type="button"
        className="sd-sort-switch sd-integration-filter-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <IconFiltersOutlineRegular size={14} />
        <span>{t('integrations.filters')}</span>
        {count > 0 && <span className="sd-integration-filter-count">{count}</span>}
        <IconChevronDownOutlineRegular size={12} />
      </button>
      {hasRows && (count > 0 || (open && hasFilters(filters))) && (
        <Tooltip label={reset} side="bottom">
          <button
            type="button"
            className="sd-icon-btn sd-integration-filter-reset"
            aria-label={reset}
            onClick={props.onReset}
          >
            <IconCloseOutlineRegular size={11} />
          </button>
        </Tooltip>
      )}
    </div>
  )
  return (
    <>
      <PanelToolbar
        selection={selection}
        tools={{ filters: filterAction }}
        searchQuery={filters.query}
        searchLabel={t('integrations.query')}
        searchInputRef={searchInputRef}
        onSearchQuery={(query) => change({ ...filters, query, exact: false })}
        collapseDisabled={!hasRows}
        showSelect={hasChoices}
        selectDisabled={!selection.selectMode && (busy || refreshing)}
        action={<IntegrationRefresh refreshing={refreshing} busy={busy} refresh={props.refresh} t={t} />}
        t={t}
      />
      {open && <Filters {...props} />}
    </>
  )
}
