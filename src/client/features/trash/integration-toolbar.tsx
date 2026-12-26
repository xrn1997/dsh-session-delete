import { useEffect, useState } from 'react'
import type { IntegrationSourceWire } from '../../../shared/wire.js'
import type { Translate } from '../../lib/copy.js'
import { Button } from '../../ui/Button.js'
import { IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconFiltersOutlineRegular } from '../../ui/icons.js'
import { Tooltip } from '../../ui/Tooltip.js'
import type { SearchInputRef } from '../search/index.js'
import { CLEAR_FILTERS, STATUS_FILTERS, type Group } from './integration-rows.js'
import { PanelToolbar, type PanelToolbarSelection } from './panel-toolbar.js'
import { GROUP_PAGE_SIZE as PAGE } from './use-list-selection.js'

interface FiltersProps {
  hasRows: boolean
  sources: readonly IntegrationSourceWire[]
  groups: Group[]
  filters: typeof CLEAR_FILTERS
  change: (next: typeof CLEAR_FILTERS) => void
  t: Translate
}

export function hasFilters(filters: typeof CLEAR_FILTERS) {
  return Object.values(filters).some(Boolean)
}

function Filters({ sources, groups, filters, change, hasRows, t }: FiltersProps) {
  const [limit, setLimit] = useState(PAGE)
  const options = groups.slice(0, limit)
  const selected = filters.group && groups.find((group) => group.key === filters.group)
  if (selected && !options.includes(selected)) options.push(selected)
  return (
    <div className="sd-integration-filters">
      <select
        className="sd-config-input"
        aria-label={t('integrations.sources')}
        value={filters.source}
        onChange={(event) => change({ ...filters, source: event.target.value, group: '' })}
      >
        <option value="">{t('integrations.sources')}</option>
        {sources.map((source) => (
          <option key={source.id} value={source.id}>
            {source.label}
          </option>
        ))}
      </select>
      <select
        className="sd-config-input"
        aria-label={t('integrations.groups')}
        value={filters.group}
        onChange={(event) => {
          if (event.target.value === 'more') setLimit(limit + PAGE)
          else change({ ...filters, group: event.target.value })
        }}
      >
        <option value="">{t('integrations.groups')}</option>
        {options.map((group) => (
          <option key={group.key} value={group.key}>
            {filters.source || group.sourceLabel === group.label
              ? group.label
              : `${group.sourceLabel} · ${group.label}`}
          </option>
        ))}
        {options.length < groups.length && (
          <option value="more">
            {t('list.group.showMore', {
              shown: options.length,
              total: groups.length,
              remaining: groups.length - options.length,
            })}
          </option>
        )}
      </select>
      <select
        className="sd-config-input"
        aria-label={t('integrations.status')}
        value={filters.status}
        onChange={(event) => change({ ...filters, status: event.target.value })}
      >
        <option value="">{t('integrations.status')}</option>
        {Object.entries(STATUS_FILTERS).map(([id, label]) => (
          <option key={id} value={id}>
            {t(label)}
          </option>
        ))}
      </select>

      {hasRows && (
        <Button size="sm" onClick={() => change(CLEAR_FILTERS)} disabled={!hasFilters(filters)}>
          {t('maintenance.filter.reset')}
        </Button>
      )}
    </div>
  )
}

interface Props extends FiltersProps {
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
  const filterAction = (
    <button
      type="button"
      className="sd-sort-switch sd-integration-filter-toggle"
      aria-expanded={open}
      onClick={() => setOpen(!open)}
    >
      <IconFiltersOutlineRegular size={14} />
      <span>
        {t('integrations.filters')}
        {count ? ` (${count})` : ''}
      </span>
      <IconChevronDownOutlineRegular size={12} />
    </button>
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
