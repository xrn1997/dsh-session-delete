/**
 * 回收站档：adapter（两档差异的回收站那一半）+ 本档四个视图件（清单行读数 / 详情投影 / 工具行 / 页脚）。
 * 装配线住 `use-panel-tab.ts`，四格版面住 `panel-tab.tsx`；判据与 DOM 身份不变。
 */
import {
  useCallback, useEffect, useMemo, useRef, useState,
  type ReactElement, type RefObject,
} from 'react'
import { TRASH_DIR_LABEL, type SearchBodyHitWire, type SearchPreviewWire, type TrashEntryWire } from '../../shared/wire.js'
import type { Translate } from '../core/copy.js'
import { absoluteText, splitOn, unitWord } from '../core/copy.js'
import { fileSizeText, relativeTime } from '../ui/format.js'
import { IconRestoreOutlineRegular, IconTrashOutlineRegular } from '../ui/icons.js'
import { Button } from '../ui/Button.js'
import { Tooltip } from '../ui/Tooltip.js'
import { TrashDetail } from './trash-detail.js'
import type { TrashDetailLike } from '../core/remote.js'
import type { TrashEntryLike } from '../core/remote.js'
import { rowsOf, useTrashQuery, type TrashQuery } from './use-trash-query.js'
import { useTrashPanelController, type TrashPanelController } from './use-trash-panel-controller.js'
import {
  BULK_DANGER,
  groupRows,
  groupsCollapsible,
  type GroupKeys,
} from '../widgets/trash-view.js'
import { ListEmpty, ListLoading, ListNotice, SessionList, type ListDom, type SessionRowView } from './session-list.js'
import {
  usePanelTab,
  type PanelTab,
  type PanelTabAdapter,
  type PanelTabContext,
  type PanelTabControllerContext,
} from './use-panel-tab.js'
import { PanelTabFrame, toolbarVisible, type PanelTabFrameLayout } from './panel-tab.js'
import { SortSwitch, ViewSwitches } from './view-switches.js'
import {
  SearchBox,
  SearchPreview,
  SearchResults,
  resultRowsOf,
  useSearch,
  useSearchViewState,
  type BodyResultRow,
  type ResultRow,
  type SearchInputRef,
} from '../search/index.js'
import { NO_DETAIL_RAIL, type DetailJump } from '../detail/index.js'
import type { PanelTabDeps } from './use-panel-tab.js'

/** 回收站相对宿主**数据根**的位置。**不写 `~/.dsh/`**：数据根可以是 `$DSH_HOME` 指的别处；
 *  字面量住 `shared/wire.ts` 的 `TRASH_DIR_LABEL`（ADR-0003）。 */
const TRASH_DIR = TRASH_DIR_LABEL

const TRASH_LIST_DOM: ListDom = { kind: 'trash', idAttr: 'data-entry-id' }

/** 这一档的语料名：检索状态机与取数都投影它，不在两处各写一个 `'trash'` 字面量。 */
const TAB_SCOPE = 'trash' as const

const entryIdOf = (entry: TrashEntryWire): string => entry.id

/** 回收站档的分组键：组内删除时间倒序、组间工作区序位、工作区已删的归「未分组」。两种排序方式共用。 */
const TRASH_GROUP_KEYS: GroupKeys<TrashEntryLike> = {
  timeOf: (entry) => entry.deletedAt,
  projectDirOf: (entry) => entry.projectDir,
  rankOf: (entry) => entry.projectRank,
  // 原工作区已被删掉的条目直接归入「未分组」组（沉底）；行上不再挂一句提示。
  ungroupedOf: (entry) => entry.workspaceMissing === true,
}

/** 行那句「3小时前移入回收站」：整句模板住字典（两种语言各钉语序），单位词走 `unitWord` / `relativeTime`；
 *  `now` 桶不套模板。 */
function deletedAgo(at: number, now: number, t: Translate): string {
  const { unit, n } = relativeTime(at, now)
  return unit === 'now'
    ? t('trash.row.deletedNow')
    : t('trash.row.deletedAgo', { n, unit: unitWord(unit, t) })
}

function useTrashTabQuery(ctx: PanelTabContext): TrashQuery {
  return useTrashQuery({ deps: ctx.deps, t: ctx.t, gate: ctx.gate })
}

function useTrashTabController(
  ctx: PanelTabControllerContext<TrashQuery, TrashEntryLike>,
): TrashPanelController {
  return useTrashPanelController({
    deps: ctx.deps,
    gate: ctx.gate,
    query: ctx.query,
    ordered: ctx.ordered,
    canAutoSelect: ctx.canAutoSelect,
    readOnPick: ctx.split,
    active: ctx.active,
  })
}

export const TRASH_TAB_ADAPTER: PanelTabAdapter<
  TrashQuery, TrashEntryLike, TrashEntryWire, TrashDetailLike, TrashPanelController
> = {
  dom: TRASH_LIST_DOM,
  idOf: entryIdOf,
  viewOf: (query) => ({ rows: rowsOf(query.list), refreshing: query.refreshing }),
  groupsOf: (rows, t, mode) => groupRows(rows, t, TRASH_GROUP_KEYS, mode),
  useQuery: useTrashTabQuery,
  useController: useTrashTabController,
  activeRowId: (controller) => controller.selectedId,
  navDrilled: (controller) => controller.drilled,
  navSelect: (controller) => controller.select,
  prefetchOf: (controller) => controller.prefetch,
  detailMountedNarrow: (controller) => controller.drilled && controller.selected !== null,
}

export type TrashPanelTab = PanelTab<
  TrashQuery, TrashEntryLike, TrashEntryWire, TrashDetailLike, TrashPanelController
>

/**
 * 进入检索前的视图态。`childId` 必须一起存：检索前在看孩子视图时，只还原父行会把那层详情丢掉。
 * 面板壳持有它（`searchRestoreRef`），切档卸载后仍能还原。
 */
export interface TrashSearchView {
  readonly entry: TrashEntryLike | null
  readonly drilled: boolean
  readonly childId: string | null
}

export interface TrashTabViewProps {
  readonly tab: TrashPanelTab
  readonly layout: PanelTabFrameLayout
  /** 检索两段要从这里取；面板壳把同一份 deps 交下来（与装配线同源，不另造一份通道）。 */
  readonly deps: PanelTabDeps
  /** 受控查询串与输入框 ref：两档共用一个检索框，查询归面板壳。 */
  readonly searchQuery: string
  readonly onSearchQuery: (next: string) => void
  readonly searchInputRef: SearchInputRef
  /** 面板壳持有的还原点：切档往返时视图会卸载，本地 ref 活不过去。 */
  readonly searchRestoreRef: RefObject<TrashSearchView | null>
  readonly t: Translate
}

/** 回收站档的四格视图：清单、详情、工具行（折叠 / 多选）、页脚（「不自动过期」+ 清空 / 批量两颗）。 */
export function TrashTabView({
  tab, layout, deps, searchQuery, onSearchQuery, searchInputRef, searchRestoreRef, t,
}: TrashTabViewProps) {
  const { controller, selection, query, view } = tab
  const entries = view.rows
  const listRows = query.list.status === 'ready' ? query.list.rows : null
  const hasEntries = entries !== null && entries.length > 0

  /**
   * 检索态：多选时不出现（两套批量心智不并存）。`query` 非空即把清单列换成结果视图，
   * 清空后回到原来的清单与选中（选中归控制器，检索不动它）。
   */
  const search = useSearch({
    search: deps.search,
    scope: TAB_SCOPE,
    active: !selection.selectMode,
    query: searchQuery,
  })
  const searchActive = !selection.selectMode && searchQuery.trim() !== ''
  /** 「在完整详情中打开」留下的跳转目标：详情就绪后对齐到命中块（只对齐、不画落地框），落地即清。 */
  const [jump, setJump] = useState<DetailJump | null>(null)
  /** 跳转落地回调：身份恒稳，`SessionDetail` 的对齐 effect 不因父组件每次渲染重跑。 */
  const onJumpDone = useCallback((): void => { setJump(null) }, [])
  /**
   * 子会话命中要打开的是**那条孩子视图**（ui-spec §3.2）：先选中父行、等父详情就绪，再走既有
   * `openChild` 链路。目标先存着，下钻成功后由 effect 清掉。
   */
  const [pendingChild, setPendingChild] = useState<{
    readonly parentId: string
    readonly childId: string
    readonly time: number | null
    readonly query: string
  } | null>(null)
  /** 子会话命中打不开（父详情摘要里没有它 / 已被写走）时的明确提示，不静默停在父详情。 */
  const [childNotice, setChildNotice] = useState<string | null>(null)
  const previewScrollRef = useRef<HTMLDivElement>(null)

  /** 清单行按组根 id 索引：结果行要按 `groupId` 取标题与动作的对象。 */
  const entriesById = useMemo(() => new Map((entries ?? []).map((entry) => [entry.id, entry])), [entries])
  const titleOf = useMemo(
    () => (groupId: string): string | null => {
      const entry = entriesById.get(groupId)
      if (entry === undefined) return null
      return entry.title === '' ? t('common.untitled') : entry.title
    },
    [entriesById, t],
  )

  /** 结果行：标题命中一行一条，正文命中按会话收一行（判据住 `resultRowsOf`）。 */
  const resultRows = useMemo(
    () => search.state.status === 'ready' ? resultRowsOf(search.state.page, titleOf) : [],
    [search.state, titleOf],
  )
  /** 还原进入检索前的视图（选中 + 窄档下钻位 + 孩子视图）；调用方负责清面板壳的还原点。 */
  const restoreView = useCallback((saved: TrashSearchView): void => {
    searchRestoreRef.current = null
    const entry = saved.entry === null ? undefined : entriesById.get(saved.entry.id)
    if (entry === undefined) {
      // 检索前没有选中（或那一行已被写走）：回到清单；孩子视图、下钻位与选中一并收掉。
      controller.clearDrill()
      controller.drop()
      return
    }
    void controller.select(entry, { drill: saved.drilled })
    // `select` 只会在 drill=true 时置位，复位这一半要显式做（`back` 在孩子视图里只退一层）。
    if (!saved.drilled) controller.clearDrill()
    if (saved.childId !== null) {
      // 父详情就绪后再开孩子（与命中跳转共用同一条 pendingChild 链路）；摘要里没有就出明确提示。
      setPendingChild({ parentId: entry.id, childId: saved.childId, time: null, query: '' })
    }
  }, [controller, entriesById, searchRestoreRef])

  /** 选中 / 预览 / 清空还原的状态机两档共用（差异走回调：行→条目、选中动作、标题行喂右栏）。 */
  const viewState = useSearchViewState<TrashSearchView>({
    active: searchActive,
    rows: resultRows,
    searchPreview: deps.searchPreview,
    scope: TAB_SCOPE,
    query: search.resultQuery ?? '',
    pageVersion: search.state.status === 'ready' ? search.state.version : 0,
    listVersion: listRows,
    // 窄档清单里右栏不在眼前：自动选中/方向键不取预览，也不改控制器选中。
    previewMounted: tab.detailMounted,
    refresh: search.refresh,
    savedSelection: searchRestoreRef.current,
    captureSelection: () => {
      const saved: TrashSearchView = {
        entry: controller.selected,
        drilled: controller.drilled,
        childId: controller.childView?.id ?? null,
      }
      // 还原点住面板壳：视图卸载（切档）后仍能还原进入检索前的详情层。
      searchRestoreRef.current = saved
      return saved
    },
    restoreSelection: restoreView,
    selectTitleRow: (row) => {
      const entry = entriesById.get(row.groupId)
      if (entry !== undefined) void controller.select(entry, { drill: false })
    },
  })
  const {
    selectedKey: selectedRowKey, selectedRow, preview, selectRow, moveRow,
    previewActions, openTargetOf, cancelRestore,
  } = viewState

  /**
   * 窄档从详情里开始检索：先退回清单，结果才在眼前。只认「本次检索第一次激活」——
   * 之后单击结果行下钻到预览不算（`searchOpenedRef` 已置位）。还原点在上面 capture 时已存好。
   */
  const searchOpenedRef = useRef(false)
  useEffect(() => {
    if (!searchActive) {
      searchOpenedRef.current = false
      return
    }
    if (tab.split || searchOpenedRef.current) return
    searchOpenedRef.current = true
    if (tab.detailMounted) controller.clearDrill()
  }, [searchActive, tab.split, tab.detailMounted, controller])

  /** 检索期间不写跨挂载快照：临时选中不该在面板重开后冒充「上次看的那条」。 */
  useEffect(() => {
    controller.setSnapshotPaused(searchActive)
  }, [controller, searchActive])

  /** 检索词在另一档被清掉（本视图当时已卸载）时，补做一次还原。 */
  useEffect(() => {
    if (searchActive) return
    const saved = searchRestoreRef.current
    if (saved === null) return
    restoreView(saved)
  }, [searchActive, restoreView, searchRestoreRef])

  /** 换选中 = 上一次「开不了孩子」的提示不再适用。 */
  useEffect(() => { setChildNotice(null) }, [controller.selected?.id])

  /** 单击结果行：宽档标题行直接喂右栏详情；窄档没有右栏，单击即下钻（正文行走进命中预览）。 */
  const onSelectRow = (row: ResultRow): void => {
    selectRow(row)
    const entry = entriesById.get(row.groupId)
    if (entry === undefined) return
    if (!tab.split) {
      void controller.select(entry, { drill: true })
      return
    }
    if (row.kind === 'title') void controller.select(entry, { drill: false })
  }

  /** 点行内某条摘录 = 把预览目标换到那一处（组行可能混着父 / 子会话的命中，各走各的会话命中序）。 */
  const onSelectHit = (row: BodyResultRow, hit: SearchBodyHitWire): void => {
    selectRow(row, hit)
    const entry = entriesById.get(row.groupId)
    if (entry !== undefined && !tab.split) void controller.select(entry, { drill: true })
  }

  /**
   * 「在完整详情中打开」：**先退出检索、再选中那一条**。子会话命中打开的是那条孩子视图：
   * 先选父行、等父详情就绪后由 effect 走 `openChild`；标题命中没有命中位置，不开跳转。
   */
  const onOpenDetail = (row: ResultRow): void => {
    const entry = entriesById.get(row.groupId)
    if (entry === undefined) return
    const target = row.kind === 'body' ? openTargetOf(row) : null
    const resultQuery = search.resultQuery ?? searchQuery.trim()
    // 「在完整详情中打开」是显式跳目标：不该被「清空检索还原选中」覆盖；先清旧跳转态，免得标题命中或拿不到时间时留着上次的目标。
    cancelRestore()
    // 显式跳目标不是「清空还原」：面板壳的还原点就此作废，别在下次检索/挂载时冒出来。
    searchRestoreRef.current = null
    setPendingChild(null)
    setJump(null)
    onSearchQuery('')
    if (target !== null && target.rowId !== row.groupId) {
      // 时间可能还拿不到（预览在飞）：孩子视图照开，只是先不对齐命中块。
      setPendingChild({ parentId: row.groupId, childId: target.rowId, time: target.time, query: resultQuery })
      void controller.select(entry, { drill: !tab.split })
      return
    }
    if (target?.time !== null && target?.time !== undefined) {
      setJump({ time: target.time, query: resultQuery, subjectId: row.groupId })
    }
    void controller.select(entry, { drill: !tab.split })
  }

  /** 子会话命中：父详情到位后才拿得到孩子行；拿到就切孩子视图，随后跳转按孩子详情对齐。 */
  useEffect(() => {
    if (pendingChild === null) return
    if (controller.selected?.id !== pendingChild.parentId) {
      setPendingChild(null)
      return
    }
    if (!controller.canNavigate) return
    const detail = controller.detail
    if (detail.kind === 'failed') {
      setPendingChild(null)
      return
    }
    if (detail.kind !== 'ready' || detail.subject.id !== pendingChild.parentId) return
    const target = pendingChild
    setPendingChild(null)
    const kids = detail.detail.subagents
    if (kids === undefined || !kids.some((kid) => kid.id === target.childId)) {
      setJump(null)
      // 摘要最多列 `SUBAGENT_SUMMARY_LIMIT` 条；超出或孩子已写走时不能静默停在父详情。
      setChildNotice(t('search.childMissing'))
      return
    }
    setChildNotice(null)
    setJump(target.time === null ? null : { time: target.time, query: target.query, subjectId: target.childId })
    void controller.openChild(target.childId)
  }, [pendingChild, controller, t])

  /** 恢复 / 彻底删除作用于**组根**（与清单行同一口径：命中在子会话时也是整组）。 */
  const rootEntry = selectedRow === null ? undefined : entriesById.get(selectedRow.groupId)
  /**
   * 分桶在**每次渲染**时按当前时刻算，但本面板**没有计时器**：一条"59分钟"可以挂到下次重读或失效
   * 通告为止（桶最细到分钟，而回收站不是盯着看的界面）。这是取舍，不是"不会停在旧读数"。
   */
  const now = Date.now()
  /**
   * 页脚那句两种模式共用：多选态能删也能恢复，"选中的 N 条不可恢复"是假话——具体警告归确认框，
   * 这里只留两件事：回收站在哪、不自动过期。
   */
  const noteParts = splitOn(t('trash.footer.note', { dir: TRASH_DIR }), TRASH_DIR)

  /**
   * 清单列：grid 容器、组头、行壳与三张状态卡住 `session-list.tsx`，这一档只交行读数与动作。
   * 非「有行」的三档各是一块普通内容，不是「空的 grid」（ADR-0028）；刷新在飞只挂 `aria-busy`（ADR-0048）。
   */
  const notice = query.list.status === 'unknown' ? (
    <ListNotice
      title={t('trash.readFailed')}
      detail={query.list.failure}
      tone="error"
      onRetry={() => { void query.reload() }}
      retryLabel={t('common.retry')}
    />
  ) : query.list.status === 'loading' ? <ListLoading label={t('trash.loading')} />
    : query.list.rows.length === 0 ? (
      <ListEmpty
        icon={<IconTrashOutlineRegular size={20} />}
        title={t('trash.empty.title')}
        hint={t('trash.empty.hint')}
      />
    ) : null

  const rowOf = (entry: TrashEntryLike): SessionRowView => {
    const title = entry.title === '' ? t('common.untitled') : entry.title
    const kids = entry.subagentCount ?? 0
    const stranded = entry.strandedSubagents ?? 0
    return {
      id: entry.id,
      title,
      titleTip: entry.title === '' ? null : entry.title,
      meta: [
        deletedAgo(entry.deletedAt, now, t),
        fileSizeText(entry.sizeBytes),
        // 两个数各说各的：进了回收站的说"含"，还在盘上的说"还剩"——混成一个就是假话
        kids > 0 ? t('trash.row.subagents', { n: kids }) : '',
        stranded > 0 ? t('trash.row.strandedSubagents', { n: stranded }) : '',
      ].filter(Boolean).join(' · '),
      metaTip: absoluteText(entry.deletedAt),
      checkLabel: t('trash.select.row', { title }),
      // 恢复/彻底删除的失败原文留在这一行：动作与原因同一行（docs/ui-spec.md「失败落点」）。
      failure: controller.actionFailure[entry.id] ?? null,
      onSelect: () => { void controller.select(entry, { drill: !tab.split }) },
      // 两颗动作常驻但默认低强调，悬停/聚焦/选中时提亮，窄档常亮（触屏没有 hover）；多选态整排退场由
      // `SessionList` 决定。
      actions: (
        <>
          <button
            type="button"
            className="sd-icon-btn"
            title={t('trash.row.restore')}
            aria-label={t('trash.row.restore')}
            disabled={controller.busy}
            onClick={(event) => {
              event.stopPropagation()
              void controller.restore(entry)
            }}
          >
            <IconRestoreOutlineRegular size={14} />
          </button>
          <button
            type="button"
            className="sd-icon-btn sd-icon-btn-danger"
            title={t('trash.row.purge')}
            aria-label={t('trash.row.purgeOne', { title })}
            disabled={controller.busy}
            onClick={(event) => {
              event.stopPropagation()
              controller.request({ kind: 'entry', entry })
            }}
          >
            <IconTrashOutlineRegular size={14} />
          </button>
        </>
      ),
    }
  }
  const searchBox = selection.selectMode
    ? null
    : <SearchBox query={searchQuery} onQuery={onSearchQuery} inputRef={searchInputRef} t={t} />

  const list = searchActive ? (
    <SearchResults
      controller={search}
      titleOf={titleOf}
      selectedKey={selectedRowKey}
      onSelect={onSelectRow}
      onMove={moveRow}
      onSelectHit={onSelectHit}
      onOpenDetail={onOpenDetail}
      onClearQuery={() => { onSearchQuery('') }}
      listReady={entries !== null}
      t={t}
    />
  ) : (
    <SessionList
      listRef={tab.listRef}
      dom={TRASH_LIST_DOM}
      gridLabel={t('detail.list.label')}
      refreshing={view.refreshing}
      notice={notice}
      groups={tab.groups}
      selection={selection}
      nav={tab.nav}
      prefetch={tab.prefetch}
      activeId={tab.activeId}
      rowOf={rowOf}
      t={t}
    />
  )

  /**
   * 视图开关住面板体顶端，不进滚动容器；宽度上限跟清单列走。**清单没有行时整条不画**（空表 /
   * 读失败 / 首读在飞；多选态与带检索词是例外，判据住 `panel-tab.tsx` 的 `toolbarVisible`）。
   * 检索框排最左（这一行里唯一可编辑的控件）；多选态整条退场（两套批量心智不并存）。
   * 不设「刷新」按钮：每次读清单都会先对账。
   */
  const toolbar = (
    <>
      {searchBox}
      {/* 排序方式：紧挨检索框右侧，两档共用一颗；多选态随检索框一起退场。 */}
      {selection.selectMode
        ? null
        : <SortSwitch mode={tab.sortMode} onCycle={tab.cycleSortMode} t={t} />}
      <ViewSwitches
        allCollapsed={selection.allCollapsed}
        selectMode={selection.selectMode}
        // 平铺方式没有组可折叠：那颗开关置灰（理由同例外帧的禁用态，不住 tooltip）。判据住 `groupsCollapsible`。
        collapseDisabled={!hasEntries || !groupsCollapsible(tab.sortMode)}
        // 多选态永远留出口：清单被清空或读失败后 `hasEntries` 为假，退出按钮仍要能点。
        selectDisabled={!hasEntries && !selection.selectMode}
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

  /**
   * 页脚：非多选态「清空回收站…」，多选态「恢复 N 条」+ 彻底删除（实心红，永远排最后）。
   */
  const footer = !hasEntries ? null : (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '12px 2px',
        borderTop: '0.5px solid var(--dsw-alias-border-l2)',
      }}
    >
      {/* 「不自动过期」必须完整可见，所以不用 ELLIPSIS；句子整体一个 key，渲染时按 {dir} 切一刀把目录包成 code。 */}
      <span style={{ minWidth: 0, fontSize: 11, lineHeight: '16px', color: 'var(--sd-label-tertiary)' }}>
        {noteParts[0]}
        <span style={{ fontFamily: 'var(--ds-font-family-code)', fontSize: 11 }}>{noteParts[1]}</span>
        {noteParts[2]}
      </span>
      <span style={{ marginLeft: 'auto', flex: 'none', display: 'flex', alignItems: 'center', gap: 8 }}>
        {/* 多选态两颗：恢复（描边款，带确认框）与彻底删除（实心红）；一条没勾时置灰，原因走 Tooltip——
            置灰按钮自己不吃 hover，anchor 用一层 span。 */}
        {selection.selectMode ? (
          <>
            <Tooltip label={t('list.select.needOne')} side="top" portal disabled={selection.checkedIds.length > 0}>
              <span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={selection.checkedIds.length === 0 || controller.busy}
                  onClick={() => controller.request({ kind: 'restore', ids: selection.checkedIds })}
                >
                  {t('trash.select.restore', { count: selection.checkedIds.length })}
                </Button>
              </span>
            </Tooltip>
            <Tooltip label={t('list.select.needOne')} side="top" portal disabled={selection.checkedIds.length > 0}>
              <span>
                <Button
                  variant="primary"
                  size="sm"
                  style={BULK_DANGER}
                  icon={<IconTrashOutlineRegular size={13} />}
                  disabled={selection.checkedIds.length === 0 || controller.busy}
                  onClick={() => controller.request({ kind: 'entries', ids: selection.checkedIds })}
                >
                  {t('trash.select.purge', { count: selection.checkedIds.length })}
                </Button>
              </span>
            </Tooltip>
          </>
        ) : (
          <Button
            variant="primary"
            size="sm"
            style={BULK_DANGER}
            icon={<IconTrashOutlineRegular size={13} />}
            disabled={controller.busy}
            onClick={() => controller.request({ kind: 'all', ids: entries.map((entry) => entry.id) })}
          >
            {t('trash.emptyAll')}
          </Button>
        )}
      </span>
    </div>
  )

  /** 命中预览节点：导航走服务端给的相邻命中下标（会话域事实），不拿「搜索页加载了几条」当边界。 */
  const previewNode = (row: BodyResultRow, value: SearchPreviewWire): ReactElement => (
    <SearchPreview
      preview={value}
      groupTitle={titleOf(row.groupId) ?? ''}
      fromChild={value.rowId !== row.groupId}
      {...previewActions(row, value)}
      onOpenDetail={() => { onOpenDetail(row) }}
      failure={controller.actionFailure[row.groupId] ?? null}
      {...(tab.split ? {} : { onBack: () => { controller.back() } })}
      onRestore={() => {
        const root = entriesById.get(row.groupId)
        if (root !== undefined) void controller.restore(root)
      }}
      onPurge={() => {
        const root = entriesById.get(row.groupId)
        if (root !== undefined) controller.request({ kind: 'entry', entry: root })
      }}
      restoreLabel={t('search.preview.restore')}
      purgeLabel={t('search.preview.purge')}
      purgeDanger
      busy={controller.busy}
      t={t}
    />
  )

  /**
   * 右栏两种内容：检索态选中正文命中 ⇒ 命中预览（不进详情读路、不画提问轨）；其余照旧是详情投影
   * （标题命中行选中时走的就是这条，打开它那条的正常详情）。
   */
  const detail = searchActive && selectedRow?.kind === 'body' && rootEntry !== undefined ? {
    kind: TRASH_LIST_DOM.kind,
    scrollRef: previewScrollRef,
    rail: NO_DETAIL_RAIL,
    children: preview.status === 'ready' && preview.preview !== null ? previewNode(selectedRow, preview.preview) : preview.status === 'failed' ? (
      <p style={{ margin: 0, fontSize: 12, lineHeight: '17px', color: 'var(--dsw-alias-state-error-primary)' }} role="status">
        {preview.message}
      </p>
    ) : (
      <p style={{ margin: 0, fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }} role="status">
        {t('search.loading')}
      </p>
    ),
  } : {
    kind: TRASH_LIST_DOM.kind,
    scrollRef: tab.scrollRef,
    rail: tab.frame.rail,
    children: (
      <TrashDetail
        frame={tab.frame}
        busy={controller.busy}
        wide={tab.split}
        onRetry={() => controller.retry()}
        onBack={() => controller.back()}
        detailNav={controller.detailNav}
        {...(jump === null ? {} : { jump })}
        onJumpDone={onJumpDone}
        notice={childNotice}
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
      toolbarAttr="trash-toolbar"
      // 工具行出场判据住 `panel-tab.tsx` 的 `toolbarVisible`（清单没有行时整条退场；多选态 / 检索词例外）。
      toolbar={toolbarVisible({ hasRows: hasEntries, selectMode: selection.selectMode, searchQuery }) ? toolbar : null}
      list={list}
      detail={detail}
      footer={footer}
      t={t}
    />
  )
}

export function useTrashTab(ctx: PanelTabContext): TrashPanelTab {
  return usePanelTab(TRASH_TAB_ADAPTER, ctx)
}
