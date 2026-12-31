/**
 * 一档的**检索深模块**：取数、结果行收口、光标与命中预览、命中跳转、还原点、子会话命中与「在完整详情中打开」。
 * 挂在常驻的 `usePanelTab` 上（每档一份实例，ADR-0060 决定第 4 条），切档卸载视图不丢现场；两档差异只交
 * {@link TabSearchSpec} 的事实。
 *
 * 四条承重规矩：
 * ① **还原点只有一个主人**：进入/退出检索时本模块自行 capture / restore，跨档往返靠常驻实例保留，不再有外部 ref 缝。
 * ② **结果行只算一次**：`resultRowsOf` 在这里按「检索页 + 本档标题」收好，视图只透传。
 * ③ **防抖即清过期结果**：输入词一变，`useSearch` 立刻撤下旧词的 ready 页；本模块不再打补丁。
 * ④ **档不在眼前就停下取数**：等同旧视图卸载——不发请求、abort 在飞传输、清掉临时跳转态。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { SearchPreviewWire, SearchScopeWire } from '../../../shared/wire.js'
import type { Translate } from '../../lib/copy.js'
import type { DetailJump } from '../detail/index.js'
import { useLatest } from '../../state/value-store.js'
import {
  resultRowsOf,
  targetOf,
  useSearch,
  useSearchPreview,
  type OpenTarget,
  type ResultRow,
  type SearchResultsProps,
  type SearchPreviewState,
} from '../search/index.js'
import type { ListSelection } from './use-list-selection.js'
import type { ChildOpenOutcome, PanelTabContext, PanelTabNavFace } from './use-panel-tab.js'

/** 预览导航的三格：位置 / 相邻是否存在 / 两个动作（由服务端相邻命中下标驱动）。 */
export interface PreviewActions {
  readonly hitIndex: number
  readonly hitCount: number
  readonly canPrev: boolean
  readonly canNext: boolean
  readonly onPrev: () => void
  readonly onNext: () => void
}

/** 命中要打开的那条孩子：父行 + 孩子 id（先选中父行，再按 id 打开孩子，不依赖父详情摘要）。 */
interface TabSearchChild {
  readonly parentId: string
  readonly childId: string
  /** 命中位置拿得到时详情就绪后对齐到那一块；`null` = 只开视图不对齐。 */
  readonly time: number | null
  readonly query: string
  /** 这次打开对应的查询串；用户把查询改成别的值时，这次打开作废（显式打开 / 清空还原写的是清空后的值）。 */
  readonly expectedQuery: string
}

/** 每档只回答**本档不同**的那几格；共享的检索现场由本模块统一持有。 */
export interface TabSearchSpec<Row> {
  readonly scope: SearchScopeWire
  /** 归档窄屏只移动光标不改变选中。 */
  readonly selectedId: string | null
  readonly childId: string | null
  readonly restore: (row: Row | null, drilled: boolean) => void
  /** 窄档第一次进入检索：先退回清单。 */
  readonly enterNarrow: () => void
  /** 检索期间暂停跨挂载的选中快照（回收站有，归档没有）。 */
  readonly pauseSnapshot?: (paused: boolean) => void
  /** 归档档的孩子行只随父详情摘要过线：打开前要等父详情就绪；回收站可按 id 直接查清册。 */
  readonly childNeedsParentDetail: boolean
  /** 父详情当前主体的身份；未就绪 = null。 */
  readonly detailSubjectId: string | null
}

interface TabSearchFacts<Row> {
  readonly ctx: Pick<PanelTabContext, 'deps' | 'active' | 'searchQuery' | 'onSearchQuery' | 't'>
  readonly selection: Pick<ListSelection<Row>, 'selectMode' | 'selectedOnly' | 'checked' | 'setSearchOrder'>
  readonly controller: {
    readonly nav: Pick<PanelTabNavFace<Row>, 'drilled' | 'select'>
    readonly detail: { readonly kind: string }
    readonly canNavigate: boolean
    readonly openChild: (childId: string, signal?: AbortSignal) => Promise<ChildOpenOutcome>
  }
  readonly spec: TabSearchSpec<Row>
  readonly rowsById: ReadonlyMap<string, Row>
  readonly titleOf: (row: Row, t: Translate) => string
  readonly split: boolean
  readonly detailMounted: boolean
  /** 归档补读标题不换版。 */
  readonly listVersion: unknown
}

export interface TabSearch<Row> {
  readonly active: boolean
  readonly results: Pick<
    SearchResultsProps,
    'controller' | 'rows' | 'listReady' | 'selectedKey' | 'onSelect' | 'onMove' | 'onOpenDetail'
  >
  readonly detail: { readonly jump: DetailJump | null; readonly onJumpDone: () => void; readonly notice: string | null }
  readonly selectedRow: ResultRow | null
  readonly actionRow: Row | null
  readonly openCurrent: (() => void) | undefined
  readonly previewing: boolean
  readonly preview: SearchPreviewState
  readonly previewActions: (row: ResultRow, value: SearchPreviewWire) => PreviewActions
  readonly previewScrollRef: RefObject<HTMLDivElement | null>
  readonly clear: (options?: { readonly discardRestore?: boolean }) => void
}

interface SearchOrigin {
  readonly parentId: string | null
  readonly childId: string | null
  readonly drilled: boolean
}

export function useTabSearch<Row>(facts: TabSearchFacts<Row>): TabSearch<Row> {
  const { ctx, controller, selection, spec, rowsById, titleOf, split, detailMounted: previewMounted } = facts
  const { deps, active: visible, searchQuery, onSearchQuery: onQuery, t: translate } = ctx
  const { childNeedsParentDetail, detailSubjectId } = spec
  const { canNavigate, nav } = controller
  const selectedId = spec.selectedId
  const detailFailed = controller.detail.kind === 'failed'
  const latest = useLatest({
    spec,
    rowsById,
    nav,
    selectedId,
    split,
    visible,
    query: searchQuery,
    onQuery,
    canNavigate,
    openChild: controller.openChild,
  })
  const search = useSearch({ search: deps.search, scope: spec.scope, active: visible, query: searchQuery })
  const searchActive = visible && searchQuery.trim() !== ''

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

  const cancelChildOpen = useCallback(() => {
    childOpenSeq.current += 1
    childAbortRef.current?.abort()
    childAbortRef.current = null
  }, [])
  useLayoutEffect(() => cancelChildOpen, [cancelChildOpen])

  /** 排一个待开的孩子（`null` = 取消）；调用即作废上一趟打开，避免旧结果晚到覆盖新选中。 */
  const queueChild = useCallback(
    (child: TabSearchChild | null): void => {
      cancelChildOpen()
      childExpectedQuery.current = child?.expectedQuery ?? null
      setPendingChild(child)
      setChildNotice(null)
    },
    [cancelChildOpen],
  )

  /** 查询换了，结果行的孩子打开就作废（显式清空 / 还原写入的 expectedQuery 与变化后的查询同值，不受影响）。 */
  useEffect(() => {
    const expected = childExpectedQuery.current
    if (expected !== null && expected !== searchQuery) queueChild(null)
  }, [searchQuery, queueChild])

  /** 结果行只算一次：本档标题 + 这一页命中（标题与会话 id 区首页给全、正文区按游标追加由状态机管）。 */
  const page = search.state.status === 'ready' ? search.state.page : null
  const allRows = useMemo(
    () =>
      page
        ? resultRowsOf(page, (id) => {
            const row = rowsById.get(id)
            return row === undefined ? null : titleOf(row, translate)
          })
        : [],
    [page, rowsById, titleOf, translate],
  )
  const selectedOnly = selection.selectedOnly ? selection.checked : null
  const rows = useMemo(
    () => (selectedOnly ? allRows.filter((row) => selectedOnly.has(row.groupId)) : allRows),
    [selectedOnly, allRows],
  )

  // 结果按组根去重，范围与全选跟随命中顺序，不受清单折叠与分页影响。
  const { setSearchOrder, selectMode } = selection
  useLayoutEffect(() => {
    if (!selectMode || !searchActive) return
    setSearchOrder(
      rows.flatMap(({ groupId }) => {
        const row = rowsById.get(groupId)
        return row === undefined ? [] : [row]
      }),
    )
    return () => setSearchOrder(null)
  }, [setSearchOrder, selectMode, searchActive, rows, rowsById])

  // 光标始终在当前可见的行内。只有用户显式选中的摘录或上一处/下一处需要单独记住。
  const [cursor, setCursor] = useState<{ key: string; version: number; target?: OpenTarget | undefined } | null>(null)
  const pageVersion = search.state.status === 'ready' ? search.state.version : 0
  const pageVersionRef = useLatest(pageVersion)
  const selectedRow = searchActive ? (rows.find((row) => row.key === cursor?.key) ?? rows[0] ?? null) : null
  const selectedKey = selectedRow?.key ?? null
  const explicit = cursor?.key === selectedKey && cursor.version === pageVersion ? cursor.target : undefined
  const target = selectedRow ? targetOf(selectedRow, explicit) : null
  const previewing = target !== null && target.messageIndex !== null
  const mountedPreview = previewMounted && !selectMode
  const preview = useSearchPreview({
    searchPreview: deps.searchPreview,
    scope: spec.scope,
    query: search.resultQuery ?? '',
    target:
      searchActive && mountedPreview && target && target.messageIndex !== null
        ? { rowId: target.rowId, messageIndex: target.messageIndex }
        : null,
  })

  // 切档和多选保留进入时的身份。清词时按最新清单还原，显式跳转会先丢弃还原点。
  const savedRef = useRef<SearchOrigin | null>(null)
  useLayoutEffect(() => {
    if (!visible) return
    const current = latest.current
    if (searchActive) {
      savedRef.current ??= { parentId: current.selectedId, childId: current.spec.childId, drilled: current.nav.drilled }
      return
    }
    const saved = savedRef.current
    if (!saved) return
    savedRef.current = null
    const { parentId, childId, drilled } = saved
    const row = parentId === null ? null : (current.rowsById.get(parentId) ?? null)
    current.spec.restore(row, drilled)
    queueChild(
      row !== null && parentId !== null && childId !== null
        ? { parentId, childId, time: null, query: '', expectedQuery: current.query }
        : null,
    )
  }, [visible, searchActive, latest, queueChild])

  // 详情跟随同一份光标。退出多选、恢复宽栏时也要重对齐，续页只追加摘录时不重读。
  const subjectId = target?.rowId
  const show = useLatest({ row: selectedRow, target })
  useLayoutEffect(() => {
    if (cursor !== null && cursor.key !== selectedKey) setCursor(null)
    const currentShow = show.current
    if (!mountedPreview || !currentShow.row || !currentShow.target) return
    const row = currentShow.row
    const currentTarget = currentShow.target
    if (currentTarget.messageIndex !== null) {
      queueChild(null)
      return
    }
    const root = latest.current.rowsById.get(row.groupId) ?? null
    if (root === null) return
    queueChild(
      currentTarget.rowId === row.groupId
        ? null
        : {
            parentId: row.groupId,
            childId: currentTarget.rowId,
            time: null,
            query: search.resultQuery ?? '',
            expectedQuery: searchQuery,
          },
    )
    if (latest.current.split) void latest.current.nav.select(root, { drill: false })
  }, [
    selectedKey,
    subjectId,
    previewing,
    mountedPreview,
    pageVersion,
    latest,
    show,
    cursor,
    queueChild,
    search.resultQuery,
    searchQuery,
  ])

  /** 写动作成功后重跑检索：跳过首次挂载与初读就绪，只在已有清单真的换版时触发。 */
  const refreshRef = useLatest(search.refresh)
  const prevListVersionRef = useRef(facts.listVersion)
  const seenListVersionRef = useRef(facts.listVersion !== null)
  useEffect(() => {
    const previous = prevListVersionRef.current
    prevListVersionRef.current = facts.listVersion
    // null → 数组：首次就绪不重跑（检索已按当前语料跑过）；但「之前有过清单、读失败一拍又恢复」要补跑——
    // 写成功后的重读可能正好失败过一次，只认数组换版会让已恢复的会话留在结果里。
    const recovered = previous === null && seenListVersionRef.current
    if (facts.listVersion !== null) seenListVersionRef.current = true
    if (previous === facts.listVersion || facts.listVersion === null) return
    if (previous === null && !recovered) return
    if (!latest.current.visible || latest.current.query.trim() === '') return
    refreshRef.current()
  }, [facts.listVersion, latest, refreshRef])

  const selectRow = useCallback(
    (row: ResultRow, destination?: OpenTarget) => {
      setCursor({ key: row.key, version: pageVersionRef.current, target: destination })
    },
    [pageVersionRef],
  )

  const previewActions = (row: ResultRow, value: SearchPreviewWire): PreviewActions => {
    const move = (messageIndex: number): void => {
      selectRow(row, { rowId: value.rowId, messageIndex, time: null })
    }
    return {
      hitIndex: value.hitIndex,
      hitCount: value.hitCount,
      canPrev: value.previousHitMessageIndex !== null,
      canNext: value.nextHitMessageIndex !== null,
      onPrev: () => {
        const previous = value.previousHitMessageIndex
        if (previous !== null) move(previous)
      },
      onNext: () => {
        const next = value.nextHitMessageIndex
        if (next !== null) move(next)
      },
    }
  }

  // 页外相邻命中的时间只随预览返回。把它记在本页的光标上，窄屏返回清单卸载预览后仍能跳转。
  const ready = preview.preview
  useLayoutEffect(() => {
    if (!cursor || !explicit || explicit.messageIndex === null || explicit.time !== null) return
    if (ready?.rowId !== explicit.rowId) return
    const message = ready.messages.find((m) => m.isHit && m.messageIndex === explicit.messageIndex)
    if (message) setCursor({ ...cursor, target: { ...explicit, time: message.time } })
  }, [cursor, explicit, ready])

  const openTargetOf = (row: ResultRow): OpenTarget => {
    const currentTarget = row.key === selectedKey && target ? target : targetOf(row)
    if (currentTarget.messageIndex === null || currentTarget.time !== null) return currentTarget
    return (
      row.hits.find((hit) => hit.rowId === currentTarget.rowId && hit.messageIndex === currentTarget.messageIndex) ??
      currentTarget
    )
  }

  /**
   * 窄档从详情里开始检索：先退回清单，结果才在眼前。只认「本次检索第一次激活」——
   * 之后单击结果行下钻到预览不算（`searchOpenedRef` 已置位）。
   */
  const searchOpenedRef = useRef(false)
  useEffect(() => {
    if (!searchActive) {
      searchOpenedRef.current = false
      return
    }
    if (split || searchOpenedRef.current) return
    searchOpenedRef.current = true
    if (previewMounted) latest.current.spec.enterNarrow()
    // 判据只认这三格翻转；回调经 `useLatest` 现读（facts 逐渲染换身份，进依赖会让 effect 每帧重跑）。
  }, [searchActive, split, previewMounted, latest])

  /** 隐藏档保留还原点，也继续暂停写入临时选中，直到切回并退出检索。 */
  useEffect(() => {
    if (visible) latest.current.spec.pauseSnapshot?.(searchActive)
  }, [visible, searchActive, latest])

  /** 切走档位：等同旧视图卸载，清掉临时跳转与在飞的孩子请求；现场与还原点仍留在这份常驻实例里。 */
  useEffect(() => {
    if (visible) return
    queueChild(null)
    setJump(null)
  }, [visible, queueChild])

  /** 换选中 = 上一次「开不了孩子」的提示不再适用。 */
  useEffect(() => {
    setChildNotice(null)
  }, [selectedId])

  const selectedTarget = selectedRow && openTargetOf(selectedRow)
  // 切换时可能仍在显示上一条的正文，手动打开孩子时选中行也仍指向父会话。
  const detailMatches = selectedRow?.groupId === selectedId && selectedTarget?.rowId === detailSubjectId
  // 预览读失败时仍允许打开会话详情，只有在飞的页外命中需要等待。
  const waitingForTime = preview.status === 'loading' && selectedTarget?.time === null

  // 窄档点击才下钻；宽档、自动选中与方向键都由光标同步详情。
  const onSelectRow = (row: ResultRow, destination?: OpenTarget): void => {
    selectRow(row, destination ?? (row.key === selectedKey ? openTargetOf(row) : undefined))
    if (!latest.current.split) {
      const root = latest.current.rowsById.get(row.groupId) ?? null
      if (root !== null) void latest.current.nav.select(root, { drill: true })
    }
  }

  /** 显式打开完整详情，保留具体子会话及消息位置。 */
  const onOpenDetail = (row: ResultRow, destination?: OpenTarget): void => {
    if (!destination && row.key === selectedKey && waitingForTime) return
    const targetRow = latest.current.rowsById.get(row.groupId) ?? null
    if (targetRow === null) {
      queueChild(null)
      return
    }
    const openTarget = destination ?? openTargetOf(row)
    const resultQuery = search.resultQuery ?? searchQuery.trim()
    // 「在完整详情中打开」是显式跳目标：不该被「清空检索还原选中」覆盖；先清旧跳转态与还原点。
    savedRef.current = null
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
    void latest.current.nav.select(targetRow, { drill: !latest.current.split })
  }

  /** 清空检索；显式放弃还原点时（如从「其他」管理跳转）不还原进入前的选中。 */
  const clear = useCallback(
    (options?: { readonly discardRestore?: boolean }): void => {
      if (options?.discardRestore) {
        savedRef.current = null
      }
      queueChild(null)
      setJump(null)
      latest.current.onQuery('')
    },
    [latest, queueChild],
  )

  /**
   * 子会话命中：父行选中后按 id 打开孩子。孩子怎么解析（父详情摘要快路径 / 清册行）归各档控制器，
   * 这里只认结果：打不开时明说，不静默停在父详情；打开成功后再挂跳转目标。
   */
  useEffect(() => {
    if (!visible || pendingChild === null) return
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
    const pending = pendingChild
    setPendingChild(null)
    const seq = ++childOpenSeq.current
    const abort = new AbortController()
    childAbortRef.current = abort
    void (async () => {
      const outcome = await latest.current.openChild(pending.childId, abort.signal)
      if (childAbortRef.current === abort) childAbortRef.current = null
      if (seq !== childOpenSeq.current) return
      if (latest.current.selectedId !== pending.parentId) return
      if (latest.current.query !== pending.expectedQuery) return
      if (outcome.kind === 'blocked') {
        // 只有在导航仍被保持期挡住时挂回；否则（例如已有孩子视图）直接放手，别把同一请求空转成循环。
        if (!latest.current.canNavigate) setPendingChild(pending)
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
      setJump(pending.time === null ? null : { time: pending.time, query: pending.query, subjectId: pending.childId })
    })()
    // 判据是本档身份与打开回调（经 `useLatest` 现读）；用户换行由 selectedId 与代次兜底。
  }, [
    visible,
    pendingChild,
    selectedId,
    canNavigate,
    childNeedsParentDetail,
    detailSubjectId,
    detailFailed,
    translate,
    latest,
  ])

  const current = searchActive && !selectMode ? selectedRow : null
  return {
    active: searchActive,
    results: {
      controller: search,
      rows,
      listReady: facts.listVersion !== null,
      selectedKey,
      onSelect: onSelectRow,
      onMove: selectRow,
      onOpenDetail,
    },
    detail: { jump, onJumpDone, notice: childNotice },
    selectedRow: current,
    actionRow: current && (previewing || detailMatches) ? (rowsById.get(current.groupId) ?? null) : null,
    openCurrent: current && !waitingForTime ? () => onOpenDetail(current) : undefined,
    previewing,
    preview,
    previewActions,
    previewScrollRef,
    clear,
  }
}
