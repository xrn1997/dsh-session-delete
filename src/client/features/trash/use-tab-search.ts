/**
 * 两档共用的**检索接线**：检索状态机取数、结果行收口、选中/预览状态机、命中跳转、还原点、
 * 「在完整详情中打开」与子会话命中的开孩子链路——两档原先在各自视图里各写一遍（156 行 / 24 段
 * 逐字相同）。差异只交 adapter 回答：本档的行从哪来、组根标题是什么、选中与还原怎么落。
 *
 * 三条承重规矩：
 * ① **还原点只有一个主人**：这一层持有进入检索前的视图态，`persist` 只是跨卸载的持久缝（面板壳）；
 *    状态机不再私存第二份（见 `use-search-view.ts` 的 `SearchRestorePoint`）。
 * ② **结果行只算一次**：`resultRowsOf` 在这里按「检索页 + 本档标题」收好，视图把同一份交给
 *    `SearchResults`，不在结果组件里按 `controller.state.page` 再算一遍。
 * ③ **状态按档各一份**：两个实例互不读写（ADR-0060 决定第 4 条）；查询串仍归面板壳。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { SearchPreviewWire, SearchScopeWire } from '../../../shared/wire.js'
import type { Translate } from '../../lib/copy.js'
import type { DetailJump } from '../detail/index.js'
import { useLatest } from '../../state/value-store.js'
import {
  resultRowsOf,
  useSearch,
  useSearchViewState,
  type OpenTarget,
  type PreviewActions,
  type ResultRow,
  type SearchController,
  type SearchPreviewState,
  type SearchRestorePoint,
} from '../search/index.js'
import type { ChildOpenOutcome, PanelTabDeps } from './use-panel-tab.js'

/** 命中要打开的那条孩子：父行 + 孩子 id（先选中父行，再按 id 打开孩子，不依赖父详情摘要）。 */
export interface TabSearchChild {
  readonly parentId: string
  readonly childId: string
  /** 命中位置拿得到时详情就绪后对齐到那一块；`null` = 只开视图不对齐。 */
  readonly time: number | null
  readonly query: string
  /** 这次打开对应的查询串；用户把查询改成别的值时，这次打开作废（显式打开 / 清空还原写的是清空后的值）。 */
  readonly expectedQuery: string
}

/** 每档只回答**本档不同**的那几格；共享的面板/控制器现场由 `PanelTabShell` 统一补齐。 */
export interface TabSearchSpec<Row, Saved> {
  readonly scope: SearchScopeWire
  /** 组根 id → 本档的行；`null` = 这一行不在手上（整条结果丢弃）。 */
  readonly rowOfGroup: (groupId: string) => Row | null
  /** 组根 id → 显示名（标题 / 会话 id 行 / 预览头）。 */
  readonly titleOfGroup: (groupId: string) => string | null
  /** 选中本档的一行；`drill` = 窄档下钻。 */
  readonly select: (row: Row, drill: boolean) => void | Promise<void>
  /** 进入检索前的视图态（本档形状）。 */
  readonly capture: () => Saved
  /** 还原一份视图态；命中孩子时把要开的那个孩子交回来。 */
  readonly restore: (saved: Saved) => TabSearchChild | null
  /** 跨卸载的持久缝：面板壳只存，不解释。 */
  readonly persist: {
    readonly read: () => Saved | null
    readonly write: (next: Saved | null) => void
  }
  /** 窄档第一次进入检索：先退回清单。 */
  readonly enterNarrow: () => void
  /** 检索期间暂停跨挂载的选中快照（回收站有，归档没有）。 */
  readonly pauseSnapshot?: (paused: boolean) => void
  /** 归档档的孩子行只随父详情摘要过线：打开前要等父详情就绪；回收站可按 id 直接查清册。 */
  readonly childNeedsParentDetail: boolean
  /** 父详情当前主体的身份；未就绪 = null。 */
  readonly detailSubjectId: string | null
  /** 当前选中行身份（子会话命中要等父行选中才动）。 */
  readonly selectedId: string | null
}

/** 面板壳统一接上的共享现场 + 本档特化（单测仍可直接传平铺对象）。 */
export interface TabSearchFacts<Row, Saved> extends TabSearchSpec<Row, Saved> {
  readonly deps: Pick<PanelTabDeps, 'search' | 'searchPreview'>
  /** 受控查询串（归面板壳）。 */
  readonly query: string
  readonly onQuery: (next: string) => void
  /** 多选态：检索词保留，结果视图继续显示，勾选直接作用于命中会话；清空查询仍回分组清单。 */
  readonly selectMode: boolean
  readonly selectedOnly?: ReadonlySet<string> | null
  /** 两栏成立（宽档）：结果行单击走右栏，窄档单击即下钻。 */
  readonly split: boolean
  /** 右栏在不在眼前：不在时自动选中与方向键不取预览、也不改控制器选中。 */
  readonly previewMounted: boolean
  /** 写后重跑认的清单身份（每帧新建的对象会让 effect 每帧重跑）；不可用 = null。 */
  readonly listVersion: unknown
  readonly detailFailed: boolean
  readonly canNavigate: boolean
  readonly openChild: (childId: string, signal?: AbortSignal) => Promise<ChildOpenOutcome>
  readonly t: Translate
}

/** 两档视图读的那一份现场。 */
export interface TabSearch<Row> {
  readonly controller: SearchController
  /** 检索态是否活动（查询词非空；多选态也显示结果视图，勾选在结果行上进行）。 */
  readonly active: boolean
  /** 收好的结果行（标题 + 会话 id + 正文，按会话聚合）：视图只透传，不再重算。 */
  readonly rows: readonly ResultRow[]
  readonly selectedKey: string | null
  readonly selectedRow: ResultRow | null
  /** 方向键只移动结果区选中（不激活）：窄档清单不因此下钻。 */
  readonly moveRow: (row: ResultRow) => void
  readonly previewing: boolean
  /** 普通详情正在展示当前命中的会话，允许挂载对应的组级动作。 */
  readonly detailMatches: boolean
  /** 相邻命中可能在已加载页之外，需要等预览返回消息时间才能跳转。 */
  readonly waitingForTime: boolean
  readonly preview: SearchPreviewState
  /** 选中结果行对应的组根行（预览动作与右栏判据读它）。 */
  readonly rootRow: Row | null
  readonly jump: DetailJump | null
  readonly onJumpDone: () => void
  /** 子会话命中打不开时的明确提示（不静默停在父详情）。 */
  readonly childNotice: string | null
  readonly previewActions: (row: ResultRow, value: SearchPreviewWire) => PreviewActions
  readonly onSelectRow: (row: ResultRow, target?: OpenTarget) => void
  readonly onOpenDetail: (row: ResultRow, target?: OpenTarget) => void
  /** 命中预览的滚动容器（预览与详情正文共用右栏几何，各有一个容器）。 */
  readonly previewScrollRef: RefObject<HTMLDivElement | null>
}

/** 还原点的跨卸载持久缝：面板壳只持一个 ref，读 / 写两格两档共用这一份实现。 */
export function restorePersistOf<Saved>(ref: RefObject<Saved | null>): {
  readonly read: () => Saved | null
  readonly write: (next: Saved | null) => void
} {
  return {
    read: () => ref.current,
    write: (next) => {
      ref.current = next
    },
  }
}

export function useTabSearch<Row, Saved>(facts: TabSearchFacts<Row, Saved>): TabSearch<Row> {
  const { deps, query: searchQuery, onQuery } = facts
  const latest = useLatest(facts)

  // 多选态也持续检索，按返回的组根勾选。
  const current = useSearch({
    search: deps.search,
    scope: facts.scope,
    active: true,
    query: searchQuery,
  })
  // 换词当帧撤下旧结果，避免在去抖期间操作上一次查询的会话。
  const search: SearchController =
    current.state.status === 'ready' && current.state.query !== searchQuery.trim()
      ? { ...current, state: { status: 'loading' }, resultQuery: null }
      : current
  // 结果视图在检索词非空时都露面（含多选态，多选直接勾选命中的会话）；多选态不抢右栏预览。
  const active = searchQuery.trim() !== ''
  // 进 effect 依赖的只有**本档身份**这几格；回调一律经 `latest` 现读，facts 的身份不进依赖。
  const {
    split,
    previewMounted,
    selectedId,
    canNavigate,
    childNeedsParentDetail,
    detailSubjectId,
    detailFailed,
    t: translate,
  } = facts

  /** 「在完整详情中打开」留下的跳转目标：详情就绪后对齐到命中块（只对齐、不画落地框），落地即清。 */
  const [jump, setJump] = useState<DetailJump | null>(null)
  /** 孩子打开请求的代次：新一次选择 / 清空检索会作废在飞的旧请求，晚到的结果不许再切右栏。 */
  const childOpenSeq = useRef(0)
  /** 在飞的孩子请求（随查询变化 / 新请求中止）；`childExpectedQuery` 是它对应的查询串。 */
  const childAbortRef = useRef<AbortController | null>(null)
  const childExpectedQuery = useRef<string | null>(null)
  const onJumpDone = useCallback((): void => {
    setJump(null)
  }, [])
  /** 子会话命中要打开的是那条孩子视图：先选中父行，再由下面的 effect 按 id 打开孩子。 */
  const [pendingChild, setPendingChild] = useState<TabSearchChild | null>(null)
  const [childNotice, setChildNotice] = useState<string | null>(null)
  const previewScrollRef = useRef<HTMLDivElement>(null)

  /** 排一个待开的孩子（`null` = 取消）；调用即作废上一趟打开，避免旧结果晚到覆盖新选中。 */
  const queueChild = useCallback((child: TabSearchChild | null): void => {
    childOpenSeq.current += 1
    childAbortRef.current?.abort()
    childAbortRef.current = null
    childExpectedQuery.current = child?.expectedQuery ?? null
    setPendingChild(child)
    setChildNotice(null)
  }, [])

  /** 查询换了，结果行的孩子打开就作废（显式清空 / 还原写入的 expectedQuery 与变化后的查询同值，不受影响）。 */
  useEffect(() => {
    const expected = childExpectedQuery.current
    if (expected !== null && expected !== searchQuery) queueChild(null)
  }, [searchQuery, queueChild])

  /** 还原点是这一层唯一持有的值；持久缝只负责跨卸载。 */
  const savedRef = useRef<Saved | null>(facts.persist.read())
  const restorePoint = useMemo<SearchRestorePoint<Saved>>(
    () => ({
      read: () => savedRef.current,
      capture: () => {
        const saved = latest.current.capture()
        savedRef.current = saved
        latest.current.persist.write(saved)
      },
      restore: () => {
        const saved = savedRef.current
        savedRef.current = null
        latest.current.persist.write(null)
        if (saved === null) return
        const child = latest.current.restore(saved)
        queueChild(child === null ? null : { ...child, expectedQuery: latest.current.query })
      },
    }),
    [latest, queueChild],
  )

  /** 结果行只算一次：本档标题 + 这一页命中（标题与会话 id 区首页给全、正文区按游标追加由状态机管）。 */
  const page = search.state.status === 'ready' ? search.state.page : null
  const allRows = useMemo(() => (page ? resultRowsOf(page, facts.titleOfGroup) : []), [page, facts.titleOfGroup])
  const { selectedOnly } = facts
  const rows = useMemo(
    () => (selectedOnly ? allRows.filter((row) => selectedOnly.has(row.groupId)) : allRows),
    [selectedOnly, allRows],
  )

  const viewState = useSearchViewState<Saved>({
    active,
    rows,
    searchPreview: deps.searchPreview,
    scope: facts.scope,
    query: search.resultQuery ?? '',
    pageVersion: search.state.status === 'ready' ? search.state.version : 0,
    listVersion: facts.listVersion,
    previewMounted: facts.previewMounted && !facts.selectMode,
    refresh: search.refresh,
    restorePoint,
    showSubject: (row, target) => {
      if (target.messageIndex !== null) {
        queueChild(null)
        return
      }
      const root = latest.current.rowOfGroup(row.groupId)
      if (root === null) return
      queueChild(
        target.rowId === row.groupId
          ? null
          : {
              parentId: row.groupId,
              childId: target.rowId,
              time: null,
              query: search.resultQuery ?? '',
              expectedQuery: searchQuery,
            },
      )
      if (latest.current.split) void latest.current.select(root, false)
    },
  })
  const { selectedKey, selectedRow, preview, previewing, selectRow, previewActions, openTargetOf, cancelRestore } =
    viewState
  const selectedTarget = selectedRow && openTargetOf(selectedRow)
  // 切换时可能仍在显示上一条的正文，手动打开孩子时选中行也仍指向父会话。
  const detailMatches = selectedRow?.groupId === selectedId && selectedTarget?.rowId === detailSubjectId
  // 预览读失败时仍允许打开会话详情，只有在飞的页外命中需要等待。
  const waitingForTime = preview.status === 'loading' && selectedTarget?.time === null

  /**
   * 窄档从详情里开始检索：先退回清单，结果才在眼前。只认「本次检索第一次激活」——
   * 之后单击结果行下钻到预览不算（`searchOpenedRef` 已置位）。
   */
  const searchOpenedRef = useRef(false)
  useEffect(() => {
    if (!active) {
      searchOpenedRef.current = false
      return
    }
    if (split || searchOpenedRef.current) return
    searchOpenedRef.current = true
    if (previewMounted) latest.current.enterNarrow()
    // 判据只认这三格翻转；回调经 `useLatest` 现读（facts 逐渲染换身份，进依赖会让 effect 每帧重跑）。
  }, [active, split, previewMounted, latest])

  /** 检索期间不写跨挂载快照：临时选中不该在面板重开后冒充「上次看的那条」；多选态不算退出检索。 */
  useEffect(() => {
    latest.current.pauseSnapshot?.(active)
  }, [active, latest])

  /** 检索词在另一档被清掉（本视图当时已卸载）时，补做一次还原；多选态不算清掉检索。 */
  useEffect(() => {
    if (active) return
    if (savedRef.current === null) return
    restorePoint.restore()
  }, [active, restorePoint])

  /** 换选中 = 上一次「开不了孩子」的提示不再适用。 */
  useEffect(() => {
    setChildNotice(null)
  }, [selectedId])

  // 窄档点击才下钻；宽档、自动选中与方向键都由光标同步详情。
  const onSelectRow = (row: ResultRow, target?: OpenTarget): void => {
    selectRow(row, target ?? (row.key === selectedKey ? openTargetOf(row) : undefined))
    if (!facts.split) {
      const root = facts.rowOfGroup(row.groupId)
      if (root !== null) void facts.select(root, true)
    }
  }

  /** 显式打开完整详情，保留具体子会话及消息位置。 */
  const onOpenDetail = (row: ResultRow, destination?: OpenTarget): void => {
    if (!destination && row.key === selectedKey && waitingForTime) return
    const target = facts.rowOfGroup(row.groupId)
    if (target === null) {
      queueChild(null)
      return
    }
    const openTarget = destination ?? openTargetOf(row)
    const resultQuery = search.resultQuery ?? searchQuery.trim()
    // 「在完整详情中打开」是显式跳目标：不该被「清空检索还原选中」覆盖；先清旧跳转态。
    cancelRestore()
    // 显式跳目标不是「清空还原」：还原点就此作废，别在下次检索/挂载时冒出来。
    savedRef.current = null
    latest.current.persist.write(null)
    setJump(null)
    onQuery('')
    if (openTarget.rowId !== row.groupId) {
      queueChild({
        parentId: row.groupId,
        childId: openTarget.rowId,
        time: openTarget.time,
        query: resultQuery,
        expectedQuery: '',
      })
    } else {
      queueChild(null)
      if (openTarget.time !== null) setJump({ time: openTarget.time, query: resultQuery, subjectId: row.groupId })
    }
    void facts.select(target, !facts.split)
  }

  /**
   * 子会话命中：父行选中后按 id 打开孩子。孩子怎么解析（父详情摘要快路径 / 清册行）归各档控制器，
   * 这里只认结果：打不开时明说，不静默停在父详情；打开成功后再挂跳转目标。
   */
  useEffect(() => {
    if (pendingChild === null) return
    // 查询词已经换了：这条待开的命中不属于眼前的结果，同一拍里详情导航刚解锁也不许再开它。
    if (pendingChild.expectedQuery !== latest.current.query) {
      setPendingChild(null)
      return
    }
    if (selectedId !== pendingChild.parentId) {
      setPendingChild(null)
      return
    }
    if (childNeedsParentDetail) {
      if (detailFailed) {
        setPendingChild(null)
        return
      }
      if (detailSubjectId !== pendingChild.parentId) return
    }
    if (!canNavigate) return
    const target = pendingChild
    setPendingChild(null)
    const seq = ++childOpenSeq.current
    const abort = new AbortController()
    childAbortRef.current = abort
    void (async () => {
      const outcome = await latest.current.openChild(target.childId, abort.signal)
      if (childAbortRef.current === abort) childAbortRef.current = null
      if (seq !== childOpenSeq.current) return
      if (latest.current.selectedId !== target.parentId) return
      if (latest.current.query !== target.expectedQuery) return
      if (outcome.kind === 'blocked') {
        // 只有在导航仍被保持期挡住时挂回；否则（例如已有孩子视图）直接放手，别把同一请求空转成循环。
        if (!latest.current.canNavigate) setPendingChild(target)
        return
      }
      if (outcome.kind === 'missing') {
        setJump(null)
        setChildNotice(translate('search.childMissing'))
        return
      }
      if (outcome.kind === 'failed') {
        setJump(null)
        setChildNotice(outcome.message)
        return
      }
      setChildNotice(null)
      setJump(target.time === null ? null : { time: target.time, query: target.query, subjectId: target.childId })
    })()
    // 判据是本档身份与打开回调（经 `useLatest` 现读）；用户换行由 selectedId 与代次兜底。
  }, [pendingChild, selectedId, canNavigate, childNeedsParentDetail, detailSubjectId, detailFailed, translate, latest])

  // 切档卸载时中止在飞的孩子打开请求，避免后台档位被过期回调改写子视图。
  useEffect(() => {
    return () => {
      childOpenSeq.current += 1
      childAbortRef.current?.abort()
      childAbortRef.current = null
    }
  }, [])

  const rootRow = selectedRow === null ? null : facts.rowOfGroup(selectedRow.groupId)

  return {
    controller: search,
    active,
    rows,
    selectedKey,
    selectedRow,
    moveRow: selectRow,
    previewing,
    detailMatches,
    waitingForTime,
    preview,
    rootRow,
    jump,
    onJumpDone,
    childNotice,
    previewActions,
    onSelectRow,
    onOpenDetail,
    previewScrollRef,
  }
}
