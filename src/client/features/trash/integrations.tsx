/**
 * 「其他」只在切入时挂载并自动读清单，离开即取消。宿主变化只提示刷新，写完异步重读，不占用撤销的写闸。
 * 选择只保留在当前筛选内，确认后把看过的版本与会话 id 一起送回，服务端负责最终复核。
 */
import { useLayoutEffect, type RefObject } from 'react'
import type { SegmentNotesWire, TrashRowWire } from '../../../shared/wire.js'
import type { TrashEntryLike } from '../../api/remote.js'
import type { Translate } from '../../lib/copy.js'
import { Button } from '../../ui/Button.js'
import { ConfirmDialog } from '../../ui/confirm-dialog.js'
import { IconLinkOutlineRegular, IconSearchOutlineRegular } from '../../ui/icons.js'
import { Notice } from '../../ui/notice.js'
import type { SearchInputRef } from '../search/index.js'
import { WriteProgressLine, type BusyGate } from '../write/index.js'
import { IntegrationDetail, IntegrationPlaceholder } from './integration-detail.js'
import { CLEAR_FILTERS } from './integration-rows.js'
import { IntegrationList } from './integration-list.js'
import { IntegrationPreview } from './integration-preview.js'
import { hasFilters, IntegrationRefresh, IntegrationToolbar } from './integration-toolbar.js'
import {
  PANEL_FOOTER_STYLE,
  PanelTabFrame,
  SELECTION_BAR_STYLE,
  SelectionFooterLead,
  usePanelSelectionShortcuts,
  type PanelTabFrameLayout,
} from './panel-tab.js'
import { ListEmpty, ListLoading, ListNotice } from './session-list.js'
import type { TrashPanelDeps } from './trash-panel.js'
import { useIntegrationsController, type IntegrationSummary } from './use-integrations-controller.js'
import type { PanelReadOutcome } from './use-panel-list-read.js'

export type { IntegrationSummary } from './use-integrations-controller.js'

interface Props {
  deps: TrashPanelDeps
  gate: BusyGate
  wide: boolean
  layout: PanelTabFrameLayout
  scope: RefObject<HTMLElement | null>
  searchInputRef: SearchInputRef
  onSummary: (summary: IntegrationSummary | null) => void
  onSettings: () => void
  reloadTrash: () => Promise<PanelReadOutcome<TrashEntryLike, string | null> | null>
  onManage: (ids: readonly string[], first: TrashRowWire) => void
  onReviewNotes: (preview: SegmentNotesWire, refresh: () => void) => void
  t: Translate
}

export function IntegrationsView({
  deps,
  gate,
  layout,
  wide,
  scope,
  searchInputRef,
  onSummary,
  onSettings,
  reloadTrash,
  onManage,
  onReviewNotes,
  t,
}: Props) {
  const controller = useIntegrationsController({ deps, gate, wide, scope, reloadTrash, onManage, t })
  const {
    state,
    refreshing,
    list,
    stale,
    visible,
    rows,
    unique,
    options,
    hasRows,
    split,
    filters,
    change,
    resetFilters,
    refresh,
    pending,
    setPending,
    confirmSelected,
    managing,
    manageError,
    manage,
    move,
    failures,
    titles,
    rememberTitle,
    ids,
    tooLarge,
    progress,
    writeBlocked,
    browser,
    selection,
    selected,
    selectMode,
    detailMounted,
    hasChoices,
    canCollapse,
    count,
    filterToggleRef,
    checkedRows,
  } = controller
  useLayoutEffect(() => {
    onSummary({ count, canCollapse })
    return () => onSummary(null)
  }, [count, canCollapse, onSummary])

  usePanelSelectionShortcuts({
    selection,
    scope,
    busy: writeBlocked,
    searchQuery: filters.query,
    onSearchQuery: (query) => change({ ...filters, query, exact: false }),
    onRun: confirmSelected,
    previewOpen: !split && detailMounted,
  })

  if (!list) {
    return state.status === 'failure' && !refreshing ? (
      <ListNotice
        title={t('integrations.readFailed')}
        detail={state.message}
        tone="error"
        onRetry={refresh}
        retryLabel={t('common.retry')}
      />
    ) : (
      <div role="status">
        <ListLoading label={t('integrations.loading')} />
      </div>
    )
  }

  const toolbar = hasRows ? (
    <IntegrationToolbar
      sources={list.rows}
      groups={options}
      selection={selection}
      searchInputRef={searchInputRef}
      filters={filters}
      change={change}
      filterToggleRef={filterToggleRef}
      onReset={resetFilters}
      refresh={refresh}
      busy={gate.busy || managing}
      refreshing={refreshing}
      hasRows={visible.length > 0}
      hasChoices={!stale && hasChoices}
      t={t}
    />
  ) : null

  const content = (
    <>
      {failures.size > 0 && (
        <div role="alert" className="sd-integration-failures">
          {Array.from(failures, ([id, message]) => (
            <div key={id}>
              <code>{id}</code> · {message}
            </div>
          ))}
        </div>
      )}
      {stale && !gate.busy && !refreshing && <Notice message={t('integrations.stale')} />}
      {managing && <div role="status">{t('integrations.checkingTrash')}</div>}
      {manageError && (
        <div role="alert" className="sd-integration-failures">
          {manageError}
        </div>
      )}
      {hasRows && <p className="sd-integration-guide">{t('integrations.scope')}</p>}
      {list.rows.map((source) =>
        source.status === 'ok' ? null : (
          <Notice key={source.id} message={t(`integrations.source.${source.status}`, { source: source.label })} />
        ),
      )}
      {!hasRows ? (
        <div className="sd-integration-empty">
          <ListEmpty
            icon={<IconLinkOutlineRegular size={20} />}
            title={t('integrations.title')}
            hint={list.rows.length ? t('integrations.noRows') : t('integrations.empty')}
          />
          <Button variant="outline" size="sm" onClick={onSettings}>
            {t('integrations.settings.support')}
          </Button>
          <IntegrationRefresh refreshing={refreshing} busy={gate.busy} refresh={refresh} t={t} />
        </div>
      ) : !rows.length ? (
        <div className="sd-integration-empty">
          <ListEmpty
            icon={<IconSearchOutlineRegular size={20} />}
            title={t('maintenance.filter.none')}
            hint={t('integrations.query')}
          />
          <Button size="sm" onClick={resetFilters}>
            {t('maintenance.filter.reset')}
          </Button>
        </div>
      ) : (
        <IntegrationList
          browser={browser}
          groups={visible}
          refreshing={refreshing}
          failures={failures}
          titles={titles}
          onMove={setPending}
          onReviewNotes={(preview) => onReviewNotes(preview, refresh)}
          onManage={(group) => {
            void manage(group)
          }}
          t={t}
        />
      )}
    </>
  )

  const footer = !hasRows ? null : selectMode ? (
    <div style={SELECTION_BAR_STYLE}>
      <SelectionFooterLead selection={selection} disabled={writeBlocked} allLabel={t('integrations.select')} t={t} />
      <Button size="sm" variant="primary" disabled={writeBlocked || !checkedRows.length} onClick={confirmSelected}>
        {t('maintenance.filter.openConfirm')}
      </Button>
    </div>
  ) : (
    <div style={PANEL_FOOTER_STYLE} role="status">
      {hasFilters(filters)
        ? t('maintenance.filter.allSummary', { total: unique })
        : t('list.group.count', { count: unique })}
    </div>
  )

  const detail = selected ? (
    <IntegrationDetail
      key={selected.id}
      item={selected}
      deps={deps}
      panelWidth={layout.panelWidth}
      wide={split}
      onBack={browser.back}
      previewing={selectMode}
      onTitle={rememberTitle}
      onRelated={
        !filters.exact && (controller.counts.get(selected.row.sessionId) ?? 0) > selected.links.length
          ? () => change({ ...CLEAR_FILTERS, query: selected.row.sessionId, exact: true })
          : undefined
      }
      t={t}
    />
  ) : (
    <IntegrationPlaceholder t={t} />
  )

  return (
    <>
      <PanelTabFrame
        {...layout}
        split={split}
        detailMounted={detailMounted}
        toolbarAttr="integrations-toolbar"
        toolbar={toolbar}
        list={content}
        detail={detail}
        footer={footer}
      />
      {pending && (
        <ConfirmDialog
          title={t('maintenance.filter.confirmTitle', { count: ids.length })}
          closeLabel={t('common.close')}
          cancelLabel={t('common.cancel')}
          confirmLabel={t('menu.delete')}
          busy={gate.busy}
          busyLabel={t('progress.action.delete')}
          confirmDisabled={writeBlocked || tooLarge || !ids.length}
          onCancel={() => setPending(null)}
          onConfirm={() => void move()}
        >
          {tooLarge ? (
            <p role="alert">{t('integrations.selectionTooLarge')}</p>
          ) : (
            <>
              {stale && !gate.busy && <p role="alert">{t('integrations.stale')}</p>}
              <IntegrationPreview groups={pending} titles={titles} t={t} />
            </>
          )}
          <WriteProgressLine face={progress} t={t} />
        </ConfirmDialog>
      )}
    </>
  )
}
