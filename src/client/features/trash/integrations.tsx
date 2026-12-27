/**
 * 「其他」仅在切入时挂载并自动读清单，离开即取消。宿主变化只提示刷新，写完异步重读，不占用撤销的写闸。
 * 选择只保留在当前筛选内，确认后把看过的版本与会话 id 一起送回，服务端负责最终复核。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { IntegrationSourceWire, SegmentNotesWire, TrashRowWire } from '../../../shared/wire.js'
import { applyFitsRequest } from '../../api/remote.js'
import type { Translate } from '../../lib/copy.js'
import { useClientScene } from '../../scene.js'
import { writeDetail } from '../../state/detail-ledger.js'
import { useGatedRefresh } from '../../state/use-gated-refresh.js'
import { Button } from '../../ui/Button.js'
import { ConfirmDialog } from '../../ui/confirm-dialog.js'
import { IconLinkOutlineRegular, IconSearchOutlineRegular } from '../../ui/icons.js'
import { Notice } from '../../ui/notice.js'
import type { SearchInputRef } from '../search/index.js'
import { deleteSessionsFromBatch, useWriteProgress, WriteProgressLine, type BusyGate } from '../write/index.js'
import { IntegrationDetail, IntegrationPlaceholder } from './integration-detail.js'
import { IntegrationList, useIntegrationList } from './integration-list.js'
import { IntegrationPreview } from './integration-preview.js'
import {
  moveId,
  CLEAR_FILTERS,
  integrationGroups,
  matchTrashGroup,
  type Group,
  associationCounts,
  visibleGroups,
} from './integration-rows.js'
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
import { usePanelListRead } from './use-panel-list-read.js'
import type { TrashQuery } from './use-trash-query.js'

export interface IntegrationSummary {
  count: number | null
  canCollapse: boolean
}

interface Props {
  deps: TrashPanelDeps
  gate: BusyGate
  wide: boolean
  layout: PanelTabFrameLayout
  scope: RefObject<HTMLElement | null>
  searchInputRef: SearchInputRef
  onSummary: (summary: IntegrationSummary | null) => void
  onSettings: () => void
  trashList: Pick<TrashQuery, 'list' | 'refreshing'>
  reloadTrash: () => void
  onManage: (ids: readonly string[], first: TrashRowWire) => void
  onReviewNotes: (preview: SegmentNotesWire, refresh: () => void) => void
  t: Translate
}

interface ListMeta {
  revision: string
  trash: number
  archive: number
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
  trashList,
  reloadTrash,
  onManage,
  onReviewNotes,
  t,
}: Props) {
  const scene = useClientScene()
  const trash = scene.trashRevisions.use()
  const archive = scene.archiveRevisions.use()
  const [failures, setFailures] = useState<ReadonlyMap<string, string>>(new Map())
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map())
  const rememberTitle = useCallback((key: string, title: string) => {
    setTitles((current) => {
      if (current.get(key) === title) return current
      const next = new Map(current)
      writeDetail(next, key, title)
      return next
    })
  }, [])
  const [filters, setFilters] = useState(CLEAR_FILTERS)
  const filterToggleRef = useRef<HTMLButtonElement>(null)
  const [pending, setPending] = useState<readonly Group[] | null>(null)
  const [checking, setChecking] = useState<Group | null>(null)
  const [manageError, setManageError] = useState<string | null>(null)
  const { state, refreshing, reload } = usePanelListRead<IntegrationSourceWire, ListMeta>({
    read: async (signal) => {
      const revisions = { trash: scene.trashRevisions.read(), archive: scene.archiveRevisions.read() }
      const result = await deps.integrations(signal)
      if (!result.ok) return { kind: 'failure', message: result.failure.message }
      return { kind: 'rows', rows: result.value.sources, meta: { ...revisions, revision: result.value.revision } }
    },
    onSuccess: (sources) => {
      setTitles(new Map())
      if (
        (filters.source && !sources.some((source) => source.id === filters.source)) ||
        (filters.group && !integrationGroups(sources).some((group) => group.key === filters.group))
      )
        change(CLEAR_FILTERS)
    },
    onFailure: () => change(CLEAR_FILTERS),
  })
  // 只排首读。宿主修订使勾选过期，不能在用户核对名单时自动替换清单。
  useGatedRefresh({ active: true, revisions: {}, refresh: reload, policy: { initialDirty: true } })
  const list = state.status === 'ready' ? state : null
  const stale = list !== null && (list.meta.trash !== trash || list.meta.archive !== archive)
  const groups = useMemo(() => (list ? integrationGroups(list.rows) : []), [list])
  const counts = useMemo(() => associationCounts(groups), [groups])
  const searchTitles = filters.query && !filters.exact ? titles : undefined
  const { visible, rows, unique, options } = useMemo(
    () => visibleGroups(groups, filters, searchTitles),
    [groups, filters, searchTitles],
  )
  const hasRows = counts.size > 0
  const split = wide && hasRows
  const { ids, guard, tooLarge } = useMemo(() => {
    if (!pending || !list) return { ids: [], guard: undefined, tooLarge: false }
    const ids = [...new Set(pending.flatMap((group) => group.targets.map((row) => row.sessionId)))]
    const guard = {
      extraIds: [],
      ownedIds: ids,
      integrationRevision: list.meta.revision,
      integrationGroups: pending.map((group) => group.id),
    }
    return { ids, guard, tooLarge: !applyFitsRequest('delete', ids, guard) }
  }, [pending, list])
  const progress = useWriteProgress(deps, { action: 'delete', ids }, pending !== null && gate.busy)
  const readBlocked = refreshing || gate.busy || checking !== null
  const writeBlocked = readBlocked || stale
  const browser = useIntegrationList({ rows, groups: visible, split, scope, readBlocked, writeBlocked })
  const { selection, selected, detailMounted } = browser
  const { selectMode, checkedRows, exitSelect } = selection
  const hasChoices = rows.some((item) => moveId(item) !== null)
  useLayoutEffect(() => {
    if (selectMode && !hasChoices) exitSelect()
  }, [selectMode, hasChoices, exitSelect])
  const canCollapse = split && !selectMode && selected !== undefined
  const count = list ? counts.size : null
  // 核对只属于这次筛选与挂载。切档卸载后，迟到的回收站读数只更新缓存，不能把用户拉回去。
  useLayoutEffect(() => {
    if (!checking || trashList.refreshing) return
    setChecking(null)
    const current = trashList.list
    const match = current.status === 'ready' && matchTrashGroup(checking, current.rows)
    if (match && !stale && !gate.busy) onManage(match.ids, match.first)
    else setManageError(current.status === 'unknown' ? current.failure : t('integrations.manageChanged'))
  }, [checking, trashList, stale, gate.busy, onManage, t])
  useLayoutEffect(() => {
    onSummary({ count, canCollapse })
    return () => onSummary(null)
  }, [count, canCollapse, onSummary])

  function change(next: typeof CLEAR_FILTERS) {
    setChecking(null)
    setManageError(null)
    setPending(null)
    setFilters(next)
    selection.resetGroups()
    browser.reset()
  }

  function resetFilters() {
    change(CLEAR_FILTERS)
    filterToggleRef.current?.focus()
  }

  function refresh() {
    setChecking(null)
    setManageError(null)
    setPending(null)
    setFailures(new Map())
    browser.reset()
    void reload()
  }

  function confirmSelected() {
    if (writeBlocked || !checkedRows.length) return
    setPending(checkedRows.map(({ group }) => group))
  }

  usePanelSelectionShortcuts({
    selection,
    scope,
    busy: writeBlocked,
    searchQuery: filters.query,
    onSearchQuery: (query) => change({ ...filters, query, exact: false }),
    onRun: confirmSelected,
    previewOpen: !split && detailMounted,
  })

  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  async function move() {
    if (!guard || writeBlocked || tooLarge || !ids.length) return
    const run = await deleteSessionsFromBatch(
      deps,
      ids,
      gate,
      undefined,
      () => {
        // 刷新期间不占用写闸，撤销横幅可立即使用。
        if (aliveRef.current) refresh()
      },
      scene,
      guard,
    )
    if (run.kind === 'blocked') return
    // 不从回执数推算清册总数。只要有条目落地，即使中途切走页签也须重读一次更新回收站角标。
    if (run.value.size < ids.length) reloadTrash()
    if (!aliveRef.current) return
    setFailures(run.value)
    if (run.value.size === 0) {
      // 这些筛选会让刚入站的对话消失；保留其他条件，重读后仍可直接核对同一组。
      exitSelect()
      setFilters((current) =>
        ['movable', 'session', 'external'].includes(current.status) ? { ...current, status: '' } : current,
      )
    }
  }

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
      busy={gate.busy || checking !== null}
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
      {checking && <div role="status">{t('integrations.checkingTrash')}</div>}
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
            setManageError(null)
            setChecking(group)
            reloadTrash()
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
        !filters.exact && (counts.get(selected.row.sessionId) ?? 0) > selected.links.length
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
