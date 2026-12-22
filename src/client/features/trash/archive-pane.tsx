/**
 * 归档档的三个纯视图件（清单列 / 工具行 / 页脚）与 adapter：状态面来自 `useArchiveQuery`，
 * 装配线住 `use-panel-tab.ts`、四格版面住 `panel-tab.tsx`；这里只回答归档档与回收站不同的那几格。
 */
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react'
import { absoluteText, agoText, minuteBucket, type Translate } from '../../lib/copy.js'
import type { ArchiveRowWire, SearchPreviewWire } from '../../../shared/wire.js'
import {
  displayNameOf,
  filterGroups,
  groupRows,
  groupsCollapsible,
  type GroupKeys,
  type ProjectGroup,
} from '../../ui/trash-view.js'
import { ListEmpty, ListLoading, ListNotice, SessionList, type ListDom, type SessionRowView } from './session-list.js'
import type { ArchiveDetailLike } from '../../api/remote.js'
import { NO_DETAIL_OUTLINE, type ArchiveDetailSubject } from '../detail/index.js'
import type { ArchiveQuery } from './use-archive-query.js'
import { useArchiveQuery } from './use-archive-query.js'
import { useArchiveFill } from './use-archive-fill.js'
import type { ListSelection } from './use-list-selection.js'
import { useArchivePanelController, type ArchivePanelController } from './use-archive-panel-controller.js'
import type { TrashNav } from './trash-nav.js'
import type { DelayedPrefetch } from '../../state/use-prefetch.js'
import { ArchiveDetail } from './archive-detail.js'
import {
  PANEL_FOOTER_STYLE,
  PanelTabFrame,
  SELECTION_BAR_STYLE,
  SelectionFooterLead,
  toolbarVisible,
  usePanelSelectionShortcuts,
  type PanelTabFrameLayout,
} from './panel-tab.js'
import { withKeyHint } from '../../ui/selection-keys.js'
import {
  usePanelTab,
  type PanelTab,
  type PanelTabAdapter,
  type PanelTabContext,
  type PanelTabControllerContext,
} from './use-panel-tab.js'
import { Button } from '../../ui/Button.js'
import { SearchPageFooter, SearchPreview, type BodyResultRow, type SearchInputRef } from '../search/index.js'
import type { PanelTabDeps } from './use-panel-tab.js'
import { restorePersistOf, useTabSearch } from './use-tab-search.js'
import { PanelSearchResults, SearchPreviewDetail } from './panel-search-results.js'
import { PanelToolbar } from './panel-toolbar.js'
import { Tooltip } from '../../ui/Tooltip.js'
import { fileSizeText } from '../../lib/format.js'
import {
  IconDriveOutlineRegular,
  IconFolderOpenRegular,
  IconSearchOutlineRegular,
  IconTrashOutlineRegular,
  IconUnarchiveOutlineRegular,
} from '../../ui/icons.js'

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
  /** 多选态行内「预览」：换右栏详情 / 窄档下钻，不改勾选。 */
  previewRow: (row: ArchiveRowWire) => void
  prefetch: DelayedPrefetch<ArchiveRowWire>
  listRef: RefObject<HTMLDivElement | null>
  /** 键盘契约（导航状态住档的装配线，窄档下钻时清单卸载也不丢 Esc 与焦点交还）。 */
  nav: TrashNav
  /** 当前活动行（选中优先，回落光标）：只在非多选态参与 `aria-selected`。 */
  activeId: string | null
  onRetry: () => void
  /** 多选态里按检索命中的清单：检索状态卡的覆盖层（undefined = 走归档清单自己的状态卡）。 */
  noticeOverride?: ReactNode
  t: Translate
}

export function ArchiveList({
  query,
  selection,
  groups,
  controller,
  previewRow,
  prefetch,
  listRef,
  nav,
  activeId,
  onRetry,
  noticeOverride,
  t,
}: ArchiveListProps) {
  const state = query.list
  const notice =
    state.status === 'loading' ? (
      <ListLoading label={t('archive.loading')} />
    ) : state.status === 'failure' ? (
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
  const listNotice = noticeOverride !== undefined ? noticeOverride : notice
  /** 行读数的时刻桶：行是 memo 的，分钟粒度与 `agoText` 一致（选中/勾选不重算整列）。 */
  const nowMinute = minuteBucket()
  /** 行读数：`useCallback` 按真实依赖收住，`SessionList` 才敢按行缓存。 */
  // 行读数只认这几格：拆开取，`rowOf` 的身份才不随整个控制器对象每帧换新（行是 memo 的，见 session-list）。
  const { busy: rowBusy, actionFailure: rowFailures } = controller
  const { selectRow: selectListRow, unarchive: unarchiveRows, deleteOne: deleteRow } = controller

  const rowOf = useCallback(
    (row: ArchiveRowWire): SessionRowView => {
      const displayName = displayNameOf(row, t)
      const sizeText = row.sizeBytes === undefined ? t('archive.size.absent') : fileSizeText(row.sizeBytes)
      const meta = [
        // 时间格缺席不拿 0 冒充 1970：用一句话说明「时间未知」，与大小缺席的「—」同一条口径。
        row.updatedAt === undefined
          ? t('archive.row.timeAbsent')
          : `${row.updatedAtSource === 'prompt' ? t('archive.row.lastActivity') : t('archive.row.created')} ` +
            agoText(row.updatedAt, nowMinute, t),
        sizeText,
        row.subagent ? t('archive.row.subagent') : '',
      ]
        .filter(Boolean)
        .join(' · ')
      return {
        id: row.sessionId,
        title: displayName,
        titleTip: displayName,
        meta,
        metaTip: row.updatedAt === undefined ? '' : absoluteText(row.updatedAt),
        checkLabel: displayName,
        previewLabel: t('list.select.preview', { title: displayName }),
        previewText: t('list.select.previewShort'),
        onPreview: () => {
          previewRow(row)
        },
        failure: rowFailures[row.sessionId] ?? null,
        onSelect: () => {
          void selectListRow(row, { drill: true })
        },
        actions: (
          <>
            <button
              type="button"
              className="sd-icon-btn sd-row-action sd-icon-btn-danger"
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
            <button
              type="button"
              className="sd-icon-btn sd-row-action"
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
          </>
        ),
      }
    },
    [t, nowMinute, rowFailures, rowBusy, selectListRow, unarchiveRows, deleteRow, previewRow],
  )
  return (
    <SessionList
      listRef={listRef}
      dom={ARCHIVE_LIST_DOM}
      gridLabel={t('archive.tab')}
      refreshing={query.refreshing}
      notice={listNotice}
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

export interface ArchiveFooterProps {
  selection: ListSelection<ArchiveRowWire>
  readonly busy: boolean
  readonly moving: boolean
  readonly onDelete: () => void
  readonly onUnarchive: () => void
  /** 归档清单的合计读数（`ready` 才有）；非多选态页脚用它，缺席就不摆假 0。 */
  readonly totalBytes?: number
  readonly missingSizeCount?: number
  t: Translate
}

/** 页脚随档位：多选态 = 三态全选 + 「已选 N / M」+ 解除所选 / 移入回收站所选；
 *  非多选态 = 归档合计（大小缺席条数另标）。按钮和快捷键共用同一份名单与执行动作。 */
export function ArchiveFooter({
  selection,
  busy,
  moving,
  onDelete,
  onUnarchive,
  totalBytes,
  missingSizeCount = 0,
  t,
}: ArchiveFooterProps) {
  if (!selection.selectMode && totalBytes === undefined) return null
  const checkedRows = selection.checkedRows
  return (
    <div style={selection.selectMode ? SELECTION_BAR_STYLE : PANEL_FOOTER_STYLE}>
      {selection.selectMode ? (
        <SelectionFooterLead selection={selection} t={t} />
      ) : (
        <>
          <span style={{ display: 'inline-flex', flex: 'none', alignItems: 'center' }} aria-hidden="true">
            <IconDriveOutlineRegular size={15} />
          </span>
          <span style={{ minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {totalBytes === undefined
              ? null
              : `${t('archive.footer.total', { size: fileSizeText(totalBytes) })}${
                  missingSizeCount > 0 ? t('archive.summary.missingSize', { count: missingSizeCount }) : ''
                }`}
          </span>
        </>
      )}
      {selection.selectMode ? (
        <span style={{ marginLeft: 'auto', flex: 'none', display: 'flex', alignItems: 'center', gap: 8 }}>
          <Tooltip
            label={
              checkedRows.length > 0
                ? withKeyHint(t('archive.select.unarchive', { count: checkedRows.length }), 'alt')
                : t('list.select.needOne')
            }
            side="top"
            portal
          >
            <span>
              <Button variant="primary" size="sm" disabled={checkedRows.length === 0 || busy} onClick={onUnarchive}>
                {t('archive.select.unarchive', { count: checkedRows.length })}
              </Button>
            </span>
          </Tooltip>
          <Tooltip
            label={
              checkedRows.length > 0
                ? withKeyHint(t('archive.select.delete', { count: checkedRows.length }), 'run')
                : t('list.select.needOne')
            }
            side="top"
            portal
          >
            <span>
              <Button variant="outline" size="sm" disabled={checkedRows.length === 0 || busy} onClick={onDelete}>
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
      ) : null}
    </div>
  )
}

function useArchiveTabQuery(ctx: PanelTabContext): ArchiveQuery {
  return useArchiveQuery({ deps: ctx.deps, active: ctx.active })
}

function useArchiveTabController(ctx: PanelTabControllerContext<ArchiveQuery, ArchiveRowWire>): ArchivePanelController {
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
  ArchiveQuery,
  ArchiveRowWire,
  ArchiveDetailSubject,
  ArchiveDetailLike,
  ArchivePanelController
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
  ArchiveQuery,
  ArchiveRowWire,
  ArchiveDetailSubject,
  ArchiveDetailLike,
  ArchivePanelController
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
  tab,
  layout,
  deps,
  searchQuery,
  onSearchQuery,
  searchInputRef,
  searchRestoreRef,
  t,
}: ArchiveTabViewProps) {
  const { query, selection, controller, groups, previewRow } = tab
  const listRows = query.list.status === 'ready' ? query.list.rows : null
  // 行索引吃合并过补丁的那一份（检索结果标题 / 撤销提示都要看到补读回来的名字）；但 `listVersion` 与
  // `listReady` 仍认 `listRows`——补丁每次落地都换 `query.rows` 的身份，拿它当「清单换版」会重跑检索。
  const archiveRows = useMemo(() => tab.rows ?? [], [tab.rows])
  /** 结果行按 `sessionId` 取标题：归档档平铺，`groupId` 就是会话 id。 */
  const rowsById = useMemo(() => new Map(archiveRows.map((row) => [row.sessionId, row])), [archiveRows])
  const titleOf = useMemo(
    () =>
      (sessionId: string): string | null => {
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
    childExists: (childId) =>
      rowsById.has(childId) ||
      (controller.detail.kind === 'ready' &&
        (controller.detail.detail.subagents?.some((kid) => kid.sessionId === childId) ?? false)),
    detailSubjectId: controller.detail.kind === 'ready' ? controller.detail.subject.sessionId : null,
    detailFailed: controller.detail.kind === 'failed',
    canNavigate: controller.canNavigate,
    selectedId: controller.selected?.sessionId ?? null,
    openChild: controller.openChild,
    t,
  })

  /** 多选态 + 检索词：结果视图让位给清单，用命中 groupId 过滤行；勾选与已选集合不动。 */
  const multiSearch = selection.selectMode && searchQuery.trim() !== ''
  const searchState = search.controller.state
  const searchReady = multiSearch && searchState.status === 'ready'
  const searchMatchIds = useMemo(() => new Set(search.rows.map((row) => row.groupId)), [search.rows])
  const listGroups = useMemo(
    () => (searchReady ? filterGroups(groups, archiveRowIdOf, searchMatchIds) : groups),
    [searchReady, groups, searchMatchIds],
  )
  /** 多选态检索过滤后，键盘序与 Shift 范围也只走可见命中行；勾选集合与页脚仍读全量。 */
  const setScopeGroups = selection.setScopeGroups
  useLayoutEffect(() => {
    setScopeGroups(multiSearch ? (searchReady ? listGroups : []) : null)
    return () => {
      setScopeGroups(null)
    }
  }, [setScopeGroups, multiSearch, searchReady, listGroups])
  const searchNotice: ReactNode = !multiSearch ? null : searchState.status === 'loading' ||
    searchState.status === 'idle' ? (
    <ListLoading label={t('search.loading')} />
  ) : searchState.status === 'failed' ? (
    <ListNotice
      title={t('search.failed')}
      detail={searchState.message}
      tone="error"
      onRetry={() => {
        search.controller.refresh()
      }}
      retryLabel={t('common.retry')}
    />
  ) : listRows === null ? (
    <ListNotice
      title={t('search.failed')}
      detail={t('search.listNotReady')}
      tone="muted"
      onRetry={() => {
        void query.reload()
      }}
      retryLabel={t('common.retry')}
    />
  ) : search.rows.length === 0 && searchState.page.cursor === null && searchState.page.incomplete !== true ? (
    <ListEmpty
      icon={<IconSearchOutlineRegular size={20} />}
      title={t('search.empty.title', { query: searchState.query })}
      hint={t('search.empty.hint')}
    />
  ) : null

  const list = search.active ? (
    <PanelSearchResults
      search={search}
      listReady={listRows !== null}
      onClearQuery={() => {
        onSearchQuery('')
      }}
      t={t}
    />
  ) : (
    <ArchiveList
      query={query}
      selection={selection}
      groups={listGroups}
      noticeOverride={multiSearch ? searchNotice : undefined}
      controller={controller}
      previewRow={previewRow}
      prefetch={tab.prefetch}
      listRef={tab.listRef}
      nav={tab.nav}
      activeId={tab.activeId}
      onRetry={() => {
        void query.reload()
      }}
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
      onOpenDetail={() => {
        search.onOpenDetail(row)
      }}
      // 归档档的主动作是解除归档（幂等、无确认框），「彻底删除」在这里是移入回收站（可恢复，带撤销）。
      failure={controller.actionFailure[root.sessionId] ?? null}
      {...(tab.split
        ? {}
        : {
            onBack: () => {
              controller.back()
            },
          })}
      onRestore={() => {
        void controller.unarchive([root.sessionId]).catch(logSettledWriteError)
      }}
      onPurge={() => {
        void controller.deleteOne(root).catch(logSettledWriteError)
      }}
      restoreLabel={t('search.preview.unarchive')}
      restoreIcon={<IconUnarchiveOutlineRegular size={13} />}
      purgeLabel={t('search.preview.moveToTrash')}
      purgeDanger={false}
      busy={controller.busy}
      t={t}
    />
  )

  const detail =
    search.active && search.selectedRow?.kind === 'body' && search.rootRow !== null
      ? {
          kind: ARCHIVE_LIST_DOM.kind,
          scrollRef: search.previewScrollRef,
          outline: NO_DETAIL_OUTLINE,
          children: (
            <SearchPreviewDetail
              status={search.preview.status}
              message={search.preview.message}
              loading={t('search.loading')}
            >
              {search.preview.preview === null
                ? null
                : previewNode(search.selectedRow, search.preview.preview, search.rootRow)}
            </SearchPreviewDetail>
          ),
        }
      : {
          kind: ARCHIVE_LIST_DOM.kind,
          scrollRef: tab.scrollRef,
          outline: tab.frame.outline,
          children: (
            <ArchiveDetail
              frame={tab.frame}
              busy={controller.busy}
              wide={tab.split}
              previewing={selection.selectMode}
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
  const [moving, setMoving] = useState(false)
  const moveChecked = (): void => {
    setMoving(true)
    void controller
      .deleteMany(selection.checkedIds)
      .catch(logSettledWriteError)
      .finally(() => setMoving(false))
  }
  const unarchiveChecked = (): void => {
    void controller.unarchive(selection.checkedIds).catch(logSettledWriteError)
  }
  usePanelSelectionShortcuts({
    selection,
    scope: tab.scope,
    busy: controller.busy,
    searchQuery,
    onSearchQuery,
    onRun: moveChecked,
    onAlt: unarchiveChecked,
    previewOpen: tab.previewOpen,
  })
  return (
    <PanelTabFrame
      split={tab.split}
      detailMounted={tab.detailMounted}
      {...layout}
      toolbarAttr="archive-toolbar"
      // 工具行出场判据住 `panel-tab.tsx` 的 `toolbarVisible`（清单没有行时整条退场；多选态 / 检索词例外）。
      toolbar={
        toolbarVisible({ hasRows: archiveRows.length > 0, selectMode: selection.selectMode, searchQuery }) ? (
          <PanelToolbar
            selection={selection}
            sortMode={tab.sortMode}
            onSelectSort={tab.setSortMode}
            searchQuery={searchQuery}
            onSearchQuery={onSearchQuery}
            searchInputRef={searchInputRef}
            collapseDisabled={groups.length === 0 || !groupsCollapsible(tab.sortMode)}
            selectDisabled={groups.length === 0 && !selection.selectMode}
            t={t}
          />
        ) : null
      }
      list={
        <>
          {list}
          {searchReady && listRows !== null ? <SearchPageFooter controller={search.controller} t={t} /> : null}
        </>
      }
      detail={detail}
      footer={
        <ArchiveFooter
          selection={selection}
          busy={controller.busy}
          moving={moving}
          onDelete={moveChecked}
          onUnarchive={unarchiveChecked}
          {...(query.list.status === 'ready'
            ? { totalBytes: query.list.totalBytes, missingSizeCount: query.list.missingSizeCount }
            : {})}
          t={t}
        />
      }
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
