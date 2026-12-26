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
import type { SearchBodyHitWire, SearchPreviewWire, SearchScopeWire } from '../../../shared/wire.js'
import type { Translate } from '../../lib/copy.js'
import type { DetailJump } from '../detail/index.js'
import { useLatest } from '../../state/value-store.js'
import {
  resultRowsOf,
  useSearch,
  useSearchViewState,
  type BodyResultRow,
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
  /** 命中要打开的孩子；`null` = 这条命中不开孩子。 */
  readonly childOfTarget: (row: ResultRow, target: OpenTarget | null, query: string) => TabSearchChild | null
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
  /** 多选态：检索结果视图暂时让位给清单；查询仍继续跑，供多选态按命中过滤清单。 */
  readonly selectMode: boolean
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
  /** 检索态是否活动（查询词非空且不在多选态）。 */
  readonly active: boolean
  /** 收好的结果行（标题 + 会话 id + 正文，按会话聚合）：视图只透传，不再重算。 */
  readonly rows: readonly ResultRow[]
  readonly selectedKey: string | null
  readonly selectedRow: ResultRow | null
  /** 方向键只移动结果区选中（不激活）：窄档清单不因此下钻。 */
  readonly moveRow: (row: ResultRow) => void
  readonly preview: SearchPreviewState
  /** 选中结果行对应的组根行（预览动作与右栏判据读它）。 */
  readonly rootRow: Row | null
  readonly jump: DetailJump | null
  readonly onJumpDone: () => void
  /** 子会话命中打不开时的明确提示（不静默停在父详情）。 */
  readonly childNotice: string | null
  readonly previewActions: (row: BodyResultRow, value: SearchPreviewWire) => PreviewActions
  readonly onSelectRow: (row: ResultRow) => void
  readonly onSelectHit: (row: BodyResultRow, hit: SearchBodyHitWire) => void
  readonly onOpenDetail: (row: ResultRow) => void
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

  // 检索数据本身不因多选态停下：多选态要拿 `search.rows` 里的 groupId 过滤清单行。
  const current = useSearch({
    search: deps.search,
    scope: facts.scope,
    active: true,
    query: searchQuery,
  })
  // 普通结果可保留到新请求发出，多选则必须在换词当帧撤下旧行和续页入口。
  const search: SearchController =
    facts.selectMode && current.state.status === 'ready' && current.state.query !== searchQuery.trim()
      ? { ...current, state: { status: 'loading' }, resultQuery: null }
      : current
  // 结果视图仍只在不选态时露面；多选态把结果收成清单上的过滤，不切走详情。
  const searching = searchQuery.trim() !== ''
  const active = !facts.selectMode && searching
  /** 多选态里清单换过版（例如批量写后重读）时，退出多选后结果页必须重跑一次；否则会把已写走的行留在结果里。 */
  const refreshSearch = search.refresh
  const selectEntryListVersion = useRef<unknown>(null)
  const prevSelectMode = useRef(facts.selectMode)
  useEffect(() => {
    const was = prevSelectMode.current
    prevSelectMode.current = facts.selectMode
    if (!was && facts.selectMode) {
      selectEntryListVersion.current = facts.listVersion
      return
    }
    if (was && !facts.selectMode) {
      const changed = selectEntryListVersion.current !== facts.listVersion
      selectEntryListVersion.current = null
      if (changed && searchQuery.trim() !== '') refreshSearch()
    }
  }, [facts.selectMode, facts.listVersion, searchQuery, refreshSearch])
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
  const rows = useMemo(
    () => (search.state.status === 'ready' ? resultRowsOf(search.state.page, facts.titleOfGroup) : []),
    [search.state, facts.titleOfGroup],
  )

  /** 会话 id 命中行若是孩子，右栏直接看这条孩子（标题命中只可能落在组根上）。 */
  const childOfMetadataRow = (row: ResultRow): TabSearchChild | null =>
    row.kind === 'sessionId' && row.hit.isChild
      ? {
          parentId: row.groupId,
          childId: row.hit.rowId,
          time: null,
          query: search.resultQuery ?? searchQuery.trim(),
          expectedQuery: searchQuery,
        }
      : null

  const viewState = useSearchViewState<Saved>({
    active,
    searching,
    rows,
    searchPreview: deps.searchPreview,
    scope: facts.scope,
    query: search.resultQuery ?? '',
    pageVersion: search.state.status === 'ready' ? search.state.version : 0,
    listVersion: facts.listVersion,
    previewMounted: facts.previewMounted,
    refresh: search.refresh,
    restorePoint,
    // 标题 / 会话 id 行自动喂右栏：本档的选中动作与清单行同一口径；子会话 id 命中按 id 打开孩子。
    selectTitleRow: (row) => {
      const target = latest.current.rowOfGroup(row.groupId)
      if (target === null) {
        queueChild(null)
        return
      }
      queueChild(childOfMetadataRow(row))
      void latest.current.select(target, false)
    },
  })
  const { selectedKey, selectedRow, preview, selectRow, moveRow, previewActions, openTargetOf, cancelRestore } =
    viewState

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

  /** 检索期间不写跨挂载快照：临时选中不该在面板重开后冒充「上次看的那条」；多选态让结果视图退场不算退出检索。 */
  useEffect(() => {
    latest.current.pauseSnapshot?.(searching)
  }, [searching, latest])

  /** 检索词在另一档被清掉（本视图当时已卸载）时，补做一次还原；多选态让结果视图退场不算清掉检索。 */
  useEffect(() => {
    if (searching) return
    if (savedRef.current === null) return
    restorePoint.restore()
  }, [searching, restorePoint])

  /** 换选中 = 上一次「开不了孩子」的提示不再适用。 */
  useEffect(() => {
    setChildNotice(null)
  }, [selectedId])

  /**
   * 单击结果行：宽档标题 / 会话 id 行直接喂右栏详情；窄档没有右栏，单击即下钻（正文行走进命中预览）。
   * 会话 id 命中的行如果是孩子，右栏直接切到孩子视图（不再停在父会话，也不受父详情摘要条数闸限制）。
   */
  const onSelectRow = (row: ResultRow): void => {
    selectRow(row)
    const target = facts.rowOfGroup(row.groupId)
    if (target === null) {
      queueChild(null)
      return
    }
    queueChild(childOfMetadataRow(row))
    if (!facts.split) {
      void facts.select(target, true)
      return
    }
    if (row.kind === 'title' || row.kind === 'sessionId') void facts.select(target, false)
  }

  /** 点行内某条摘录 = 把预览目标换到那一处（组行可能混着父 / 子会话的命中，各走各的会话命中序）。 */
  const onSelectHit = (row: BodyResultRow, hit: SearchBodyHitWire): void => {
    queueChild(null)
    selectRow(row, hit)
    const target = facts.rowOfGroup(row.groupId)
    if (target !== null && !facts.split) void facts.select(target, true)
  }

  /**
   * 「在完整详情中打开」：**先退出检索、再选中那一条**。子会话命中打开的是那条孩子视图：
   * 先选父行，再由下面的 effect 按 id 打开孩子；标题命中没有命中位置，不开跳转。
   * 会话 id 命中的 `rowId` 就是子会话时也走这条孩子链路，但不带消息位置（不开命中跳转）。
   */
  const onOpenDetail = (row: ResultRow): void => {
    const target = facts.rowOfGroup(row.groupId)
    if (target === null) {
      queueChild(null)
      return
    }
    const hit =
      row.kind === 'body'
        ? openTargetOf(row)
        : row.kind === 'sessionId' && row.hit.isChild
          ? { rowId: row.hit.rowId, messageIndex: null, time: null }
          : null
    const resultQuery = search.resultQuery ?? searchQuery.trim()
    // 「在完整详情中打开」是显式跳目标：不该被「清空检索还原选中」覆盖；先清旧跳转态。
    cancelRestore()
    // 显式跳目标不是「清空还原」：还原点就此作废，别在下次检索/挂载时冒出来。
    savedRef.current = null
    latest.current.persist.write(null)
    queueChild(null)
    setJump(null)
    onQuery('')
    const child = facts.childOfTarget(row, hit, resultQuery)
    if (child !== null) {
      queueChild({ ...child, expectedQuery: '' })
      void facts.select(target, !facts.split)
      return
    }
    if (hit?.time !== null && hit?.time !== undefined) {
      setJump({ time: hit.time, query: resultQuery, subjectId: row.groupId })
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
    moveRow,
    preview,
    rootRow,
    jump,
    onJumpDone,
    childNotice,
    previewActions,
    onSelectRow,
    onSelectHit,
    onOpenDetail,
    previewScrollRef,
  }
}
