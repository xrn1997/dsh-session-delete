/**
 * 归档档的三个纯视图件（清单列 / 工具行 / 页脚）与 adapter：状态面来自 `useArchiveQuery`，
 * 装配线住 `use-panel-tab.ts`、四格版面住 `panel-tab.tsx`；这里只回答归档档与回收站不同的那几格。
 */
import { useCallback, useMemo, useState, type ReactElement, type RefObject } from 'react'
import { absoluteText, agoText, minuteBucket, type Translate } from '../core/copy.js'
import type { ArchiveRowWire, SearchPreviewWire } from '../../shared/wire.js'
import {
  displayNameOf,
  groupRows,
  groupsCollapsible,
  type GroupKeys,
  type ListSortMode,
  type ProjectGroup,
} from '../widgets/trash-view.js'
import { ListEmpty, ListLoading, ListNotice, SessionList, type ListDom, type SessionRowView } from './session-list.js'
import type { ArchiveDetailLike } from '../core/remote.js'
import { NO_DETAIL_RAIL, type ArchiveDetailSubject } from '../detail/index.js'
import type { ArchiveQuery } from './use-archive-query.js'
import { useArchiveQuery } from './use-archive-query.js'
import { useArchiveFill } from './use-archive-fill.js'
import type { ListSelection } from './use-list-selection.js'
import { useArchivePanelController, type ArchivePanelController } from './use-archive-panel-controller.js'
import type { TrashNav } from './trash-nav.js'
import type { DelayedPrefetch } from '../core/use-prefetch.js'
import { ArchiveDetail } from './archive-detail.js'
import { PanelTabFrame, toolbarVisible, type PanelTabFrameLayout } from './panel-tab.js'
import {
  usePanelTab,
  type PanelTab,
  type PanelTabAdapter,
  type PanelTabContext,
  type PanelTabControllerContext,
} from './use-panel-tab.js'
import { Button } from '../ui/Button.js'
import {
  SearchBox,
  SearchPreview,
  SearchResults,
  type BodyResultRow,
  type SearchInputRef,
} from '../search/index.js'
import { SortSwitch, ViewSwitches } from './view-switches.js'
import type { PanelTabDeps } from './use-panel-tab.js'
import { restorePersistOf, useTabSearch } from './use-tab-search.js'
import { Tooltip } from '../ui/Tooltip.js'
import { fileSizeText } from '../ui/format.js'
import {
  IconFolderOpenRegular,
  IconTrashOutlineRegular,
  IconUnarchiveOutlineRegular,
} from '../ui/icons.js'

/** 这一档进 DOM 的身份：行身份是会话 id（回收站那边是条目 id）。 */
export const ARCHIVE_LIST_DOM: ListDom = { kind: 'archive', idAttr: 'data-session-id' }

/** 这一档的语料名：检索状态机与取数都投影它，不在两处各写一个 `'archive'` 字面量。 */
const TAB_SCOPE = 'archive' as const
/** 行身份：模块级稳定引用（面板把导航接在这里）。 */
export const archiveRowIdOf = (row: ArchiveRowWire): string => row.sessionId

/** 归档档的分组键：组内最后活动倒序、组间工作区序位；归档没有「未分组」组。两种排序方式共用。 */
const ARCHIVE_GROUP_KEYS: GroupKeys<ArchiveRowWire> = {
  // 仅排序哨兵：显示口径住本文件（缺席说「时间未知」），不在这里念时间。
  timeOf: (row) => row.updatedAt ?? 0,
  projectDirOf: (row) => row.projectDir,
  rankOf: (row) => row.projectRank,
}

/** 收尾异常只记录不上屏：写入成败已由座位按行 / 横幅落过；此处抛错多发生在 refresh 段，
 *  再发一条失败提示会把「已成功、只是重读失败」反报成失败。 */
function logSettledWriteError(error: unknown): void {
  console.warn('[dsh-session-delete] 归档写收尾异常：', error)
}

export interface ArchiveListProps {
  query: ArchiveQuery
  selection: ListSelection<ArchiveRowWire>
  groups: readonly ProjectGroup<ArchiveRowWire>[]
  controller: Pick<ArchivePanelController, 'selectRow' | 'unarchive' | 'deleteOne' | 'actionFailure' | 'busy'>
  prefetch: DelayedPrefetch<ArchiveRowWire>
  listRef: RefObject<HTMLDivElement | null>
  /** 键盘契约（导航状态住档的装配线，窄档下钻时清单卸载也不丢 Esc 与焦点交还）。 */
  nav: TrashNav
  /** 当前活动行（选中优先，回落光标）：只在非多选态参与 `aria-selected`。 */
  activeId: string | null
  onRetry: () => void
  t: Translate
}

export function ArchiveList({ query, selection, groups, controller, prefetch, listRef, nav, activeId, onRetry, t }: ArchiveListProps) {
  const state = query.list
  const notice = state.status === 'loading' ? <ListLoading label={t('archive.loading')} />
    : state.status === 'failure' ? (
      <ListNotice
        title={t('archive.readFailed')}
        detail={state.message}
        tone="error"
        onRetry={onRetry}
        retryLabel={t('common.retry')}
      />
    ) : state.status === 'corpus-missing' ? (
      <ListNotice
        title={t('archive.corpusMissing.title')}
        detail={t('archive.corpusMissing.hint')}
        tone="muted"
        onRetry={onRetry}
        retryLabel={t('common.retry')}
      />
    ) : state.rows.length === 0 ? (
      <ListEmpty
        icon={<IconFolderOpenRegular size={20} />}
        title={t('archive.empty.title')}
        hint={t('archive.empty.hint')}
      />
    ) : null
  /** 行读数的时刻桶：行是 memo 的，分钟粒度与 `agoText` 一致（选中/勾选不重算整列）。 */
  const nowMinute = minuteBucket()
  /** 行读数：`useCallback` 按真实依赖收住，`SessionList` 才敢按行缓存。 */
  // 行读数只认这几格：拆开取，`rowOf` 的身份才不随整个控制器对象每帧换新（行是 memo 的，见 session-list）。
  const { busy: rowBusy, actionFailure: rowFailures } = controller
  const { selectRow: selectListRow, unarchive: unarchiveRows, deleteOne: deleteRow } = controller

  const rowOf = useCallback((row: ArchiveRowWire): SessionRowView => {
    const displayName = displayNameOf(row, t)
    const sizeText = row.sizeBytes === undefined ? t('archive.size.absent') : fileSizeText(row.sizeBytes)
    const meta = [
      // 时间格缺席不拿 0 冒充 1970：用一句话说明「时间未知」，与大小缺席的「—」同一条口径。
      row.updatedAt === undefined
        ? t('archive.row.timeAbsent')
        : `${row.updatedAtSource === 'prompt' ? t('archive.row.lastActivity') : t('archive.row.created')} `
          + agoText(row.updatedAt, nowMinute, t),
      sizeText,
      row.subagent ? t('archive.row.subagent') : '',
    ].filter(Boolean).join(' · ')
    return {
      id: row.sessionId,
      title: displayName,
      titleTip: displayName,
      meta,
      metaTip: row.updatedAt === undefined ? '' : absoluteText(row.updatedAt),
      checkLabel: displayName,
      failure: rowFailures[row.sessionId] ?? null,
      onSelect: () => { void selectListRow(row, { drill: true }) },
      actions: (
        <>
          <button
            type="button"
            className="sd-icon-btn"
            aria-label={t('archive.row.unarchive')}
            title={t('archive.row.unarchive')}
            disabled={rowBusy}
            onClick={(event) => {
              event.stopPropagation()
              void unarchiveRows([row.sessionId]).catch(logSettledWriteError)
            }}
          >
            <IconUnarchiveOutlineRegular size={14} />
          </button>
          <button
            type="button"
            className="sd-icon-btn sd-icon-btn-danger"
            aria-label={t('archive.row.delete')}
            title={t('archive.row.deleteHint')}
            disabled={rowBusy}
            onClick={(event) => {
              event.stopPropagation()
              void deleteRow(row).catch(logSettledWriteError)
            }}
          >
            <IconTrashOutlineRegular size={14} />
          </button>
        </>
      ),
    }
  }, [t, nowMinute, rowFailures, rowBusy, selectListRow, unarchiveRows, deleteRow])
  return (
    <SessionList
      listRef={listRef}
      dom={ARCHIVE_LIST_DOM}
      gridLabel={t('archive.tab')}
      refreshing={query.refreshing}
      notice={notice}
      groups={groups}
      selection={selection}
      nav={nav}
      prefetch={prefetch}
      activeId={activeId}
      rowOf={rowOf}
      t={t}
    />
  )
}

export interface ArchiveToolbarProps {
  selection: ListSelection<ArchiveRowWire>
  groups: readonly ProjectGroup<ArchiveRowWire>[]
  sortMode: ListSortMode
  onCycleSort: () => void
  searchQuery: string
  onSearchQuery: (next: string) => void
  searchInputRef: SearchInputRef
  t: Translate
}

/** 工具行的**内容**（三件），容器归 `PanelTabFrame`（`toolbarAttr="archive-toolbar"`）与回收站档同一份。
 *  不在这里再包一层：自宽 flex 包裹作为帧工具行的 flex item 会按内容宽收缩，检索框拿不到自己的
 *  240px basis、两颗开关被压窄并左移（2026-12-02 真机反馈的「走形」）。 */
export function ArchiveToolbar({
  selection, groups, sortMode, onCycleSort, searchQuery, onSearchQuery, searchInputRef, t,
}: ArchiveToolbarProps) {
  return (
    <>
      {selection.selectMode
        ? null
        : <SearchBox query={searchQuery} onQuery={onSearchQuery} inputRef={searchInputRef} t={t} />}
      {/* 排序方式：紧挨检索框右侧，与回收站档同一颗（状态按档各记一份）。 */}
      {selection.selectMode ? null : <SortSwitch mode={sortMode} onCycle={onCycleSort} t={t} />}
      <ViewSwitches
        allCollapsed={selection.allCollapsed}
        selectMode={selection.selectMode}
        // 平铺方式没有组可折叠（与回收站档同一条判据，住 `groupsCollapsible`）。
        collapseDisabled={groups.length === 0 || !groupsCollapsible(sortMode)}
        // 与回收站档同一颗判据：没东西可选时不进多选，但已经进来的要能自己退出去。
        selectDisabled={groups.length === 0 && !selection.selectMode}
        onToggleAll={() => { selection.toggleAllGroups() }}
        onToggleSelect={() => {
          if (selection.selectMode) selection.exitSelect()
          else {
            // 两套批量心智不并存：进多选先清检索（否则结果视图留在原地、检索框已退场，界面成死状态）。
            onSearchQuery('')
            selection.enterSelect()
          }
        }}
        t={t}
      />
    </>
  )
}

export interface ArchiveFooterProps {
  selection: ListSelection<ArchiveRowWire>
  controller: Pick<ArchivePanelController, 'unarchive' | 'deleteMany' | 'busy'>
  t: Translate
}

/** 页脚随档位：多选态 = 「解除所选」（无确认框）/「移入回收站所选」（普通主按钮，可恢复动作不用实心红）。
 *  勾中行读 `checkedRows` 派生，不从 groups 重算。 */
export function ArchiveFooter({ selection, controller, t }: ArchiveFooterProps) {
  const [moving, setMoving] = useState(false)
  if (!selection.selectMode) return null
  const checkedRows = selection.checkedRows
  const runDelete = async (): Promise<void> => {
    setMoving(true)
    try {
      await controller.deleteMany(checkedRows.map((row) => row.sessionId))
    } finally {
      setMoving(false)
    }
  }
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '12px 2px',
        borderTop: '0.5px solid var(--dsw-alias-border-l2)',
      }}
    >
      <span style={{ marginLeft: 'auto', flex: 'none', display: 'flex', alignItems: 'center', gap: 8 }}>
        <Tooltip label={t('list.select.needOne')} side="top" portal disabled={checkedRows.length > 0}>
          <span>
            <Button
              variant="outline"
              size="sm"
              disabled={checkedRows.length === 0 || controller.busy}
              onClick={() => {
                void controller.unarchive(checkedRows.map((row) => row.sessionId)).catch(logSettledWriteError)
              }}
            >
              {t('archive.select.unarchive', { count: checkedRows.length })}
            </Button>
          </span>
        </Tooltip>
        <Tooltip label={t('list.select.needOne')} side="top" portal disabled={checkedRows.length > 0}>
          <span>
            <Button
              variant="primary"
              size="sm"
              icon={moving ? undefined : <IconTrashOutlineRegular size={13} />}
              disabled={checkedRows.length === 0 || controller.busy}
              onClick={() => {
                void runDelete().catch(logSettledWriteError)
              }}
            >
              {moving ? (
                <>
                  <span className="sd-spinner" aria-hidden="true" />
                  {t('progress.action.delete')}
                </>
              ) : (
                t('archive.select.delete', { count: checkedRows.length })
              )}
            </Button>
          </span>
        </Tooltip>
      </span>
    </div>
  )
}

function useArchiveTabQuery(ctx: PanelTabContext): ArchiveQuery {
  return useArchiveQuery({ deps: ctx.deps, active: ctx.active })
}

function useArchiveTabController(
  ctx: PanelTabControllerContext<ArchiveQuery, ArchiveRowWire>,
): ArchivePanelController {
  return useArchivePanelController({
    deps: ctx.deps,
    gate: ctx.gate,
    query: ctx.query,
    ordered: ctx.ordered,
    active: ctx.active,
    split: ctx.split,
    t: ctx.t,
  })
}

/** 归档档 adapter：两档差异里属于归档的那一半。 */
export const ARCHIVE_TAB_ADAPTER: PanelTabAdapter<
  ArchiveQuery, ArchiveRowWire, ArchiveDetailSubject, ArchiveDetailLike, ArchivePanelController
> = {
  dom: ARCHIVE_LIST_DOM,
  idOf: archiveRowIdOf,
  // 行派生只住 `useArchiveQuery`（补丁在那里合一次）：视图与控制器读同一份，别在这里重算第二遍。
  viewOf: (query) => ({ rows: query.rows, refreshing: query.refreshing }),
  groupsOf: (rows, t, mode) => groupRows(rows, t, ARCHIVE_GROUP_KEYS, mode),
  useQuery: useArchiveTabQuery,
  useController: useArchiveTabController,
}

export type ArchivePanelTab = PanelTab<
  ArchiveQuery, ArchiveRowWire, ArchiveDetailSubject, ArchiveDetailLike, ArchivePanelController
>

/** 进入检索前的视图态（归档没有独立 drilled 位：选中即窄档下钻，孩子视图 id 一并存）。 */
export interface ArchiveSearchView {
  readonly row: ArchiveRowWire | null
  readonly childSessionId: string | null
}

export interface ArchiveTabViewProps {
  readonly tab: ArchivePanelTab
  readonly layout: PanelTabFrameLayout
  readonly deps: PanelTabDeps
  readonly searchQuery: string
  readonly onSearchQuery: (next: string) => void
  readonly searchInputRef: SearchInputRef
  /** 跨卸载的持久位置（切档往返时视图卸载，值本身住检索接线那一层）。 */
  readonly searchRestoreRef: RefObject<ArchiveSearchView | null>
  readonly t: Translate
}

/** 归档档的四格视图：清单列 / 工具行 / 页脚三件住本文件，详情 `ArchiveDetail` 原样转交；
 *  四格容器与分栏/下钻分支由 `PanelTabFrame` 画（与回收站档同一份）。 */
export function ArchiveTabView({
  tab, layout, deps, searchQuery, onSearchQuery, searchInputRef, searchRestoreRef, t,
}: ArchiveTabViewProps) {
  const { query, selection, controller, groups } = tab
  const listRows = query.list.status === 'ready' ? query.list.rows : null
  // 行索引吃合并过补丁的那一份（检索结果标题 / 撤销提示都要看到补读回来的名字）；但 `listVersion` 与
  // `listReady` 仍认 `listRows`——补丁每次落地都换 `query.rows` 的身份，拿它当「清单换版」会重跑检索。
  const archiveRows = useMemo(() => tab.rows ?? [], [tab.rows])
  /** 结果行按 `sessionId` 取标题：归档档平铺，`groupId` 就是会话 id。 */
  const rowsById = useMemo(() => new Map(archiveRows.map((row) => [row.sessionId, row])), [archiveRows])
  const titleOf = useMemo(
    () => (sessionId: string): string | null => {
      const row = rowsById.get(sessionId)
      if (row === undefined) return null
      return displayNameOf(row, t)
    },
    [rowsById, t],
  )
  /** 还原点跨卸载持久在面板壳；值的主人只有 `use-tab-search.ts` 一个（壳只存不解释）。 */
  const persist = useMemo(() => restorePersistOf(searchRestoreRef), [searchRestoreRef])

  /** 检索接线两档共用（状态机 / 结果行 / 预览 / 跳转 / 还原点）；这里只交归档档的几格。 */
  const search = useTabSearch<ArchiveRowWire, ArchiveSearchView>({
    deps: { search: deps.search, searchPreview: deps.searchPreview },
    scope: TAB_SCOPE,
    query: searchQuery,
    onQuery: onSearchQuery,
    selectMode: selection.selectMode,
    split: tab.split,
    previewMounted: tab.detailMounted,
    // 补丁每次落地都换 `query.rows` 的身份，拿它当「清单换版」会重跑检索：这里仍认 `listRows`。
    listVersion: listRows,
    rowOfGroup: (sessionId) => rowsById.get(sessionId) ?? null,
    titleOfGroup: titleOf,
    select: (row, drill) => controller.selectRow(row, { drill }),
    capture: () => ({
      row: controller.selected,
      childSessionId: controller.childView?.child.sessionId ?? null,
    }),
    /** 还原进入检索前的视图（选中 + 孩子视图）；孩子交给接线在父详情就绪后打开。 */
    restore: (saved) => {
      if (controller.childView !== null) controller.closeChild()
      const row = saved.row === null ? undefined : rowsById.get(saved.row.sessionId)
      if (row === undefined) {
        // 检索前没有选中（或那一行已被写走）：回到清单。
        controller.drop()
        return null
      }
      // 窄档必须 drill=true 才会真正 pick；宽档 drill 不改变结果（split 本来就 pick）。
      void controller.selectRow(row, { drill: !tab.split })
      return saved.childSessionId === null
        ? null
        : { parentId: row.sessionId, childId: saved.childSessionId, time: null, query: '' }
    },
    persist,
    // 先退回清单，结果才在眼前。
    enterNarrow: () => {
      if (controller.childView !== null) controller.closeChild()
      controller.drop()
    },
    // 归档检索平铺、只有会话一级（ADR-0074 决定 6）：命中不开孩子视图。
    childOfTarget: () => null,
    childExists: (childId) => rowsById.has(childId)
      || (controller.detail.kind === 'ready'
        && (controller.detail.detail.subagents?.some((kid) => kid.sessionId === childId) ?? false)),
    detailSubjectId: controller.detail.kind === 'ready' ? controller.detail.subject.sessionId : null,
    detailFailed: controller.detail.kind === 'failed',
    canNavigate: controller.canNavigate,
    selectedId: controller.selected?.sessionId ?? null,
    openChild: controller.openChild,
    t,
  })

  const list = search.active ? (
    <SearchResults
      controller={search.controller}
      rows={search.rows}
      selectedKey={search.selectedKey}
      onSelect={search.onSelectRow}
      onMove={search.moveRow}
      onSelectHit={search.onSelectHit}
      onOpenDetail={search.onOpenDetail}
      onClearQuery={() => { onSearchQuery('') }}
      listReady={listRows !== null}
      t={t}
    />
  ) : (
    <ArchiveList
      query={query}
      selection={selection}
      groups={groups}
      controller={controller}
      prefetch={tab.prefetch}
      listRef={tab.listRef}
      nav={tab.nav}
      activeId={tab.activeId}
      onRetry={() => { void query.reload() }}
      t={t}
    />
  )
  /** 命中预览节点：导航走服务端给的相邻命中下标（会话域事实），不拿「搜索页加载了几条」当边界。 */
  const previewNode = (row: BodyResultRow, value: SearchPreviewWire, root: ArchiveRowWire): ReactElement => (
    <SearchPreview
      preview={value}
      groupTitle={titleOf(row.groupId) ?? ''}
      fromChild={false}
      {...search.previewActions(row, value)}
      onOpenDetail={() => { search.onOpenDetail(row) }}
      // 归档档的主动作是解除归档（幂等、无确认框），「彻底删除」在这里是移入回收站（可恢复，带撤销）。
      failure={controller.actionFailure[root.sessionId] ?? null}
      {...(tab.split ? {} : { onBack: () => { controller.back() } })}
      onRestore={() => { void controller.unarchive([root.sessionId]).catch(logSettledWriteError) }}
      onPurge={() => { void controller.deleteOne(root).catch(logSettledWriteError) }}
      restoreLabel={t('search.preview.unarchive')}
      restoreIcon={<IconUnarchiveOutlineRegular size={13} />}
      purgeLabel={t('search.preview.moveToTrash')}
      purgeDanger={false}
      busy={controller.busy}
      t={t}
    />
  )

  const detail = search.active && search.selectedRow?.kind === 'body' && search.rootRow !== null ? {
    kind: ARCHIVE_LIST_DOM.kind,
    scrollRef: search.previewScrollRef,
    rail: NO_DETAIL_RAIL,
    children: search.preview.status === 'ready' && search.preview.preview !== null
      ? previewNode(search.selectedRow, search.preview.preview, search.rootRow)
      : search.preview.status === 'failed' ? (
      <p style={{ margin: 0, fontSize: 12, lineHeight: '17px', color: 'var(--dsw-alias-state-error-primary)' }} role="status">
        {search.preview.message}
      </p>
    ) : (
      <p style={{ margin: 0, fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }} role="status">
        {t('search.loading')}
      </p>
    ),
  } : {
    kind: ARCHIVE_LIST_DOM.kind,
    scrollRef: tab.scrollRef,
    rail: tab.frame.rail,
    children: (
      <ArchiveDetail
        frame={tab.frame}
        busy={controller.busy}
        wide={tab.split}
        detailNav={controller.detailNav}
        onRetry={() => controller.retry()}
        onBack={() => controller.back()}
        {...(search.jump === null ? {} : { jump: search.jump })}
        onJumpDone={search.onJumpDone}
        notice={search.childNotice}
        t={t}
      />
    ),
  }
  return (
    <PanelTabFrame
      split={tab.split}
      detailMounted={tab.detailMounted}
      listWidth={layout.listWidth}
      handleProps={layout.handleProps}
      toolbarAttr="archive-toolbar"
      // 工具行出场判据住 `panel-tab.tsx` 的 `toolbarVisible`（清单没有行时整条退场；多选态 / 检索词例外）。
      toolbar={toolbarVisible({ hasRows: archiveRows.length > 0, selectMode: selection.selectMode, searchQuery }) ? (
        <ArchiveToolbar
          selection={selection}
          groups={groups}
          sortMode={tab.sortMode}
          onCycleSort={tab.cycleSortMode}
          searchQuery={searchQuery}
          onSearchQuery={onSearchQuery}
          searchInputRef={searchInputRef}
          t={t}
        />
      ) : null}
      list={list}
      detail={detail}
      footer={<ArchiveFooter selection={selection} controller={controller} t={t} />}
      t={t}
    />
  )
}

export function useArchiveTab(ctx: PanelTabContext): ArchivePanelTab {
  const tab = usePanelTab(ARCHIVE_TAB_ADAPTER, ctx)
  // 窗口补读挂在档装配之后：它要用 `selection.ordered`（真正渲染出来的那批行），又要把补丁写回查询，
  // 让下一次分组拿到的就是带新标题的行对象。
  useArchiveFill({
    deps: ctx.deps,
    active: ctx.active,
    rows: tab.selection.ordered,
    titles: tab.query.titles,
    mergeTitles: tab.query.setTitles,
  })
  return tab
}
