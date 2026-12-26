/**
 * 一档的版面：**清单货架 / 详情 / 页脚**。内容档共用容器与分栏/下钻分支，视图件只交槽位与布局事实。
 * 版面事实：搜索、工具、清单与页脚同住浅色货架；只有列表在货架内滚动，搜索/工具/页脚不随长清单滚走。
 * 两栏成立时清单可拖定宽、详情吃余下，否则铺满。工具行**不是常驻格**：清单没有行时整条不画
 * （{@link toolbarVisible}），视图交 `null`，本组件连容器一起不渲染。
 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react'
import type { SearchPreviewWire } from '../../../shared/wire.js'
import type { Translate } from '../../lib/copy.js'
import { Checkbox } from '../../ui/Checkbox.js'
import { IconSearchOutlineRegular } from '../../ui/icons.js'
import { Tooltip } from '../../ui/Tooltip.js'
import { isEditableTarget, keyHint, selectionKeyIntent } from '../../ui/selection-keys.js'
import { hasTopLayer } from '../../ui/top-layer.js'
import { filterGroups, groupsCollapsible, type ProjectGroup } from '../../ui/trash-view.js'
import { DetailPane } from './detail-pane.js'
import { ListEmpty, ListLoading, ListNotice, type ListDom } from './session-list.js'
import type { ListSelection } from './use-list-selection.js'
import { isPanelKeyTarget } from './trash-nav.js'
import type { ColumnResizeHandleProps } from './use-column-resize.js'
import { NO_DETAIL_OUTLINE, type DetailJump, type DetailOutline, type OutlineDetailLike } from '../detail/index.js'
import {
  SearchPageFooter,
  SearchResults,
  type BodyResultRow,
  type SearchInputRef,
  type SearchPreviewState,
} from '../search/index.js'
import { PanelToolbar } from './panel-toolbar.js'
import type { PanelTab, PanelTabController, PanelTabDeps } from './use-panel-tab.js'
import { useTabSearch, type TabSearch, type TabSearchSpec } from './use-tab-search.js'

/** 页脚条的唯一版式：住清单货架底部，两档的清空/合计都落在这一条上。 */
export const PANEL_FOOTER_STYLE: CSSProperties = {
  display: 'flex',
  flex: 'none',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 6,
  minHeight: 48,
  padding: '8px 10px 8px 14px',
  borderTop: '1px solid var(--dsw-alias-border-l2)',
  fontSize: 11.5,
  lineHeight: '17px',
  color: 'var(--sd-label-tertiary)',
}

/** 多选态的批量条：比普通页脚高一档、带向上投影与白底，和「移入时共…」区分开。 */
export const SELECTION_BAR_STYLE: CSSProperties = {
  display: 'flex',
  flex: 'none',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 6,
  minHeight: 52,
  padding: '9px 10px',
  borderTop: '1px solid var(--dsw-alias-border-l2)',
  background: 'var(--dsw-alias-bg-layer-2)',
  boxShadow: 'var(--sd-elevation-prominent)',
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--sd-label-tertiary)',
}

/** 清单货架：清单是一块浅色货架（搜索、工具、列表、页脚同住其中），不再是白底上摊开的一列。 */
const SHELF: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  boxSizing: 'border-box',
  minWidth: 0,
  minHeight: 0,
  overflow: 'hidden',
  background: 'var(--dsw-specific-sidebar-fill)',
}

/** 货架内滚动层：只有列表滚，搜索/工具/页脚留在原位。 */
const SHELF_SCROLL: CSSProperties = {
  flex: '1 1 auto',
  minHeight: 0,
  overflow: 'auto',
  padding: '0 9px 10px',
  // 自定义属性不在 csstype 的属性表里，走断言（与详情滚动列同一处写法）。
  '--dsh-scrollbar-thumb': 'var(--sd-scrollbar-bg-l2)',
  '--dsh-scrollbar-thumb-hover': 'var(--sd-scrollbar-hover-l2)',
} as CSSProperties

/** 两栏/下钻那一行（货架与详情并排，自收滚动）。 */
const BODY: CSSProperties = {
  display: 'flex',
  flex: '1 1 auto',
  minHeight: 0,
  minWidth: 0,
}

/**
 * 工具行（搜索行 + 排序/折叠/多选行）：住货架顶部、不进滚动容器，长清单滚到底也不滚走。
 * 内容由 `PanelToolbar` 分两行交进来。
 */
const TOOLBAR: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'stretch',
  gap: 0,
  flex: 'none',
  minWidth: 0,
  width: '100%',
}

/** 工具行出场判据的三个事实：清单这一帧有没有行、是否在多选态、有没有检索词。 */
export interface ToolbarVisibility {
  /** 清单这一帧有行（`ready` 且非空）——空表 / 读失败 / 语料不可见 / 首读在飞都没有可操作的东西。 */
  readonly hasRows: boolean
  readonly selectMode: boolean
  readonly searchQuery: string
}

/**
 * 工具行的出场判据（两档共用，视图在交槽位前先问一次）：清单**没有行**时整条工具行退场——
 * 检索框、折叠与多选一起，连容器都不画。清单没有行还摆出整行，只会让宽档（此时不分栏）的
 * 检索框按整块面板铺开，而折叠与多选本来也无事可做。
 *
 * 两个例外，各是一条出口：
 * - **多选态**：清单被清空或读失败后「退出多选」仍要能点——退出入口只在工具行里（回收站档页脚此时也已退场）；
 * - **带检索词**：切档保留检索词，检索在填词那一刻已经跑起来；检索框是唯一可见的清空入口
 *   （结果区只有焦点在里面时的 Esc），藏掉它会把「切档 + 新档首读」变成一个没有出口的结果页。
 */
export function toolbarVisible({ hasRows, selectMode, searchQuery }: ToolbarVisibility): boolean {
  return hasRows || selectMode || searchQuery !== ''
}

/** 总勾选框只算可见行。若有隐藏勾选，另列取消入口，合计与写入名单保持一致。 */
export function SelectionFooterLead<R>({
  selection,
  t,
  allLabel,
  disabled,
}: {
  selection: ListSelection<R>
  t: Translate
  allLabel?: string
  disabled?: boolean
}): ReactElement {
  const { checkedIds, hiddenCheckedIds } = selection
  const ordered = selection.choices?.visible ?? selection.ordered
  const checkedCount = checkedIds.length
  const visibleCount = ordered.length
  const hiddenCount = hiddenCheckedIds.length
  const visibleChecked = checkedCount - hiddenCount
  const allVisibleChecked = visibleCount > 0 && visibleChecked === visibleCount
  return (
    <span className="sd-selection-lead">
      <Tooltip label={keyHint('all')} side="top" portal disabled={visibleCount === 0}>
        <span style={{ display: 'inline-flex', alignItems: 'center' }}>
          <Checkbox
            checked={allVisibleChecked}
            indeterminate={visibleChecked > 0 && !allVisibleChecked}
            disabled={disabled || visibleCount === 0}
            label={allLabel ?? (allVisibleChecked ? t('list.select.unselectAll') : t('list.select.all'))}
            onChange={() => selection.toggleVisible(ordered)}
          />
        </span>
      </Tooltip>
      <span className="sd-selection-count">
        {selection.selectedOnly || hiddenCount > 0
          ? t('list.select.count', { count: checkedCount })
          : visibleCount > 0
            ? t('list.select.countOf', { count: checkedCount, visible: visibleCount })
            : t('list.select.count', { count: checkedCount })}
      </span>
      {hiddenCount > 0 ? (
        <button
          type="button"
          className="sd-selection-hidden-btn"
          onClick={() => selection.uncheckIds(hiddenCheckedIds)}
        >
          {t('list.select.hiddenCount', { count: hiddenCount })}
        </button>
      ) : null}
    </span>
  )
}

interface PanelSelectionShortcutsInput<R> {
  readonly selection: ListSelection<R>
  readonly scope: RefObject<HTMLElement | null>
  readonly busy: boolean
  readonly searchQuery: string
  readonly onSearchQuery: (next: string) => void
  readonly onRun: () => void
  readonly onAlt?: () => void
  /** 窄档多选态打开了行内预览详情：Esc 先由下钻层返回清单，不退出多选。 */
  readonly previewOpen: boolean
}

/**
 * 内容档共用的多选态快捷键：Esc 分层退出、Ctrl/⌘+A 全选可见、Delete 删除侧动作，按需接恢复侧动作。
 * 冒泡顺序是控件 → document 上的面板 → window 上的侧栏浮条，已处理的键由 preventDefault 标记。
 */
export function usePanelSelectionShortcuts<R>(input: PanelSelectionShortcutsInput<R>): void {
  const { selection, scope, busy, searchQuery, onSearchQuery, onRun, onAlt, previewOpen } = input
  // 最新选择面经 ref 读：勾选变化不换 effect 依赖，keydown 监听不在渲染 / 勾选时反复重绑。
  const selectionRef = useRef(selection)
  selectionRef.current = selection
  const selectMode = selection.selectMode
  useEffect(() => {
    // 只有当前档的视图挂载。
    if (!selectMode) return
    const onKeyDown = (event: KeyboardEvent): void => {
      const current = selectionRef.current
      if (event.defaultPrevented || !isPanelKeyTarget(event, scope) || isEditableTarget(event.target)) return
      const intent = selectionKeyIntent(event)
      if (intent === null || hasTopLayer(document)) return
      // 预览详情盖在清单上时，Esc 先归下钻返回那一层（由它标记已处理）；这里不抢事件。
      if (intent === 'exit' && previewOpen) return
      // 忙、没勾选或长按重复时也不能漏给宿主侧栏。
      event.preventDefault()
      if (event.repeat) return
      if (intent === 'exit') {
        if (searchQuery.trim() !== '') onSearchQuery('')
        else current.exitSelect()
        return
      }
      if (busy) return
      if (intent === 'all') {
        current.toggleVisible(current.choices?.visible ?? current.ordered)
        return
      }
      if (current.checkedIds.length === 0) return
      if (intent === 'run') onRun()
      else onAlt?.()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [selectMode, scope, busy, searchQuery, onSearchQuery, onRun, onAlt, previewOpen])
}

/** 同一种语料的正文与检索预览共用详情外壳。 */
export interface PanelTabDetail {
  readonly kind: ListDom['kind']
  readonly scrollRef: RefObject<HTMLDivElement | null>
  readonly outline: DetailOutline
  readonly children: ReactNode
}

/** 一档视图要的布局事实（几何住面板：断点与列宽拖拽不搬进档里；帧与视图共用）。 */
export interface PanelTabFrameLayout {
  readonly panelWidth: number
  readonly listHidden: boolean
  readonly listWidth: number
  readonly handleProps: ColumnResizeHandleProps
}

export interface PanelTabFrameProps extends Omit<PanelTabFrameLayout, 'panelWidth'> {
  /** 两栏成立（宽槽 + 清单有行）。 */
  readonly split: boolean
  /** 窄档下详情栏在 DOM 里（宽档恒真，本组件按 `split` 先用）。 */
  readonly detailMounted: boolean
  /** 工具行的 DOM 身份由帧这一层带，
   *  档自己的视图件只交内容——再包一层自宽 flex 会按内容宽收缩，把检索框与视图开关压窄。 */
  readonly toolbarAttr?: string
  /** 工具行内容；`null` = 这一帧不画工具行（{@link toolbarVisible} 判为退场）——容器一并省掉，
   *  不留一条空行。 */
  readonly toolbar: ReactNode | null
  readonly list: ReactNode
  readonly detail: ReactNode
  readonly footer: ReactNode
}

/** 四格版面本体。`split` 时清单定宽 + 把手 + 详情；否则 `detailMounted` 时详情铺满，其余清单铺满。 */
export function PanelTabFrame({
  split,
  detailMounted,
  listHidden,
  listWidth,
  handleProps,
  toolbarAttr,
  toolbar,
  list,
  detail,
  footer,
}: PanelTabFrameProps) {
  const shelf = (
    <div
      className="sd-shelf"
      style={{
        ...SHELF,
        ...(listHidden ? { display: 'none' } : {}),
        ...(split
          ? {
              flex: `0 0 ${listWidth}px`,
              width: listWidth,
              borderRight: '1px solid var(--dsw-alias-border-l2)',
            }
          : { flex: '1 1 auto' }),
      }}
    >
      {toolbar === null ? null : (
        <div
          className="sd-toolbar sd-shelf-head"
          style={TOOLBAR}
          {...(toolbarAttr === undefined ? {} : { 'data-dsh-session-delete': toolbarAttr })}
        >
          {toolbar}
        </div>
      )}
      <div className="sd-stable-scroll sd-shelf-scroll" style={SHELF_SCROLL}>
        {list}
      </div>
      {footer}
    </div>
  )
  return (
    <div style={BODY}>
      {split ? (
        <>
          {shelf}
          {listHidden ? null : <span className="sd-width-handle" {...handleProps} />}
          {detail}
        </>
      ) : detailMounted ? (
        detail
      ) : (
        // 单列时铺满 BODY：不给 flex，这一列会按内容宽缩在行的左边（空态时约 390px）
        shelf
      )}
    </div>
  )
}

/** 命中预览的右栏状态壳：ready 画预览、failed 画原文、其余画加载。两档共用。 */
function SearchPreviewDetail({
  status,
  message,
  loading,
  children,
}: {
  status: SearchPreviewState['status']
  message: string | null
  loading: string
  children: ReactNode
}): ReactElement {
  if (status === 'ready' && children !== null) return <>{children}</>
  const failed = status === 'failed'
  return (
    <p
      className="sd-search-preview"
      style={{
        margin: 0,
        fontSize: 12,
        lineHeight: '17px',
        color: failed ? 'var(--dsw-alias-state-error-primary)' : 'var(--sd-label-tertiary)',
      }}
      role="status"
    >
      {failed ? message : loading}
    </p>
  )
}

export interface PanelTabShellProps<
  Row,
  Saved,
  Q,
  S,
  D extends OutlineDetailLike,
  C extends PanelTabController<Row, S, D>,
> {
  readonly tab: PanelTab<Q, Row, S, D, C>
  readonly deps: Pick<PanelTabDeps, 'search' | 'searchPreview'>
  readonly layout: PanelTabFrameLayout
  readonly kind: ListDom['kind']
  readonly toolbarAttr: string
  readonly searchQuery: string
  readonly onSearchQuery: (next: string) => void
  readonly searchInputRef: SearchInputRef
  readonly idOf: (row: Row) => string
  readonly listRows: readonly Row[] | null
  readonly hasRows: boolean
  readonly onReloadList: () => void
  readonly searchSpec: TabSearchSpec<Row, Saved>
  readonly importAction?: ReactNode
  readonly reviewAction?: ReactNode
  /** 清单为空时工具栏退场后的替代条（如回收站空表的「导入清单」入口）。 */
  readonly emptyToolbar?: ReactNode
  readonly onShortcutRun: () => void
  readonly onShortcutAlt: () => void
  readonly renderList: (args: {
    readonly groups: readonly ProjectGroup<Row>[]
    readonly multiSearch: boolean
    readonly searchNotice: ReactNode
  }) => ReactNode
  readonly renderDetail: (args: {
    readonly jump: DetailJump | null
    readonly onJumpDone: () => void
    readonly notice: string | null
  }) => ReactNode
  readonly renderPreview: (
    row: BodyResultRow,
    value: SearchPreviewWire,
    root: Row,
    search: TabSearch<Row>,
  ) => ReactElement
  readonly footer: ReactNode
  readonly t: Translate
}

/**
 * 面板一档的**深壳**（回收站与归档共用）：收口挂载期检索接线、多选+检索过滤与范围同步、
 * 四分支 `searchNotice`、结果/清单切换与续页页脚、预览/详情切换、工具栏出场判据与多选快捷键。
 * 两档视图只交各自的行/详情/预览/页脚投影，不再各写一套 160 行编排。
 */
export function PanelTabShell<Row, Saved, Q, S, D extends OutlineDetailLike, C extends PanelTabController<Row, S, D>>({
  tab,
  deps,
  layout,
  kind,
  toolbarAttr,
  searchQuery,
  onSearchQuery,
  searchInputRef,
  idOf,
  listRows,
  hasRows,
  onReloadList,
  searchSpec,
  importAction,
  reviewAction,
  emptyToolbar,
  onShortcutRun,
  onShortcutAlt,
  renderList,
  renderDetail,
  renderPreview,
  footer,
  t,
}: PanelTabShellProps<Row, Saved, Q, S, D, C>): ReactElement {
  const { selection, controller } = tab
  const search = useTabSearch<Row, Saved>({
    ...searchSpec,
    deps,
    query: searchQuery,
    onQuery: onSearchQuery,
    selectMode: selection.selectMode,
    split: tab.split,
    previewMounted: tab.detailMounted,
    listVersion: listRows,
    detailFailed: controller.detail.kind === 'failed',
    canNavigate: controller.canNavigate,
    openChild: controller.openChild,
    t,
  })

  const multiSearch = selection.selectMode && searchQuery.trim() !== ''
  const searchState = search.controller.state
  const searchReady = multiSearch && searchState.status === 'ready'
  const searchMatchIds = useMemo(() => new Set(search.rows.map((row) => row.groupId)), [search.rows])
  const selectedGroups = useMemo(
    () => (selection.selectedOnly ? filterGroups(tab.groups, idOf, selection.checked) : tab.groups),
    [selection.selectedOnly, tab.groups, idOf, selection.checked],
  )
  const listGroups = useMemo(
    () => (searchReady ? filterGroups(selectedGroups, idOf, searchMatchIds) : selectedGroups),
    [searchReady, selectedGroups, idOf, searchMatchIds],
  )

  const setScopeGroups = selection.setScopeGroups
  useLayoutEffect(() => {
    setScopeGroups(!multiSearch && !selection.selectedOnly ? null : multiSearch && !searchReady ? [] : listGroups)
    return () => {
      setScopeGroups(null)
    }
  }, [setScopeGroups, multiSearch, searchReady, listGroups, selection.selectedOnly])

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
      onRetry={onReloadList}
      retryLabel={t('common.retry')}
    />
  ) : listGroups.length === 0 && searchState.page.cursor === null && searchState.page.incomplete !== true ? (
    <ListEmpty
      icon={<IconSearchOutlineRegular size={20} />}
      title={t('search.empty.title', { query: searchState.query })}
      hint={t('search.empty.hint')}
    />
  ) : null

  usePanelSelectionShortcuts({
    selection,
    scope: tab.scope,
    busy: controller.busy,
    searchQuery,
    onSearchQuery,
    onRun: onShortcutRun,
    onAlt: onShortcutAlt,
    previewOpen: tab.previewOpen,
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
      onClearQuery={() => {
        onSearchQuery('')
      }}
      listReady={listRows !== null}
      t={t}
    />
  ) : (
    renderList({ groups: listGroups, multiSearch, searchNotice })
  )

  const detail: PanelTabDetail =
    search.active && search.selectedRow?.kind === 'body' && search.rootRow !== null
      ? {
          kind,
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
                : renderPreview(search.selectedRow, search.preview.preview, search.rootRow, search)}
            </SearchPreviewDetail>
          ),
        }
      : {
          kind,
          scrollRef: tab.scrollRef,
          outline: tab.frame.outline,
          children: renderDetail({ jump: search.jump, onJumpDone: search.onJumpDone, notice: search.childNotice }),
        }

  const toolbar = toolbarVisible({ hasRows, selectMode: selection.selectMode, searchQuery }) ? (
    <PanelToolbar
      action={importAction}
      reviewAction={reviewAction}
      selection={selection}
      tools={{ sortMode: tab.sortMode, onSelectSort: tab.setSortMode }}
      searchQuery={searchQuery}
      onSearchQuery={onSearchQuery}
      searchInputRef={searchInputRef}
      collapseDisabled={!hasRows || !groupsCollapsible(tab.sortMode)}
      selectDisabled={!hasRows && !selection.selectMode}
      t={t}
    />
  ) : (
    (emptyToolbar ?? null)
  )

  return (
    <PanelTabFrame
      split={tab.split}
      detailMounted={tab.detailMounted}
      {...layout}
      toolbarAttr={toolbarAttr}
      toolbar={toolbar}
      list={
        <>
          {list}
          {searchReady && listRows !== null ? <SearchPageFooter controller={search.controller} t={t} /> : null}
        </>
      }
      detail={
        <DetailPane
          panelWidth={layout.panelWidth}
          kind={detail.kind}
          scrollRef={detail.scrollRef}
          outline={detail.outline}
          t={t}
        >
          {detail.children}
        </DetailPane>
      }
      footer={footer}
    />
  )
}
