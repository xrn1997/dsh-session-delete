/**
 * 「档」这个 module：面板里**一档**的整条装配线——清单读数 → 分组 → 选择面 → 控制器 → 键盘导航 →
 * 意图预取 → 详情帧。装配只写一份，两档差异全由 {@link PanelTabAdapter} 表达；状态仍各一份
 * （两个 `usePanelTab` 实例互不读写，ADR-0060 决定第 4 条）；布局事实由面板算好交进来。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { type BusyGate } from '../write/index.js'
import type { Translate } from '../../lib/copy.js'
import type { SessionDeleteRemote } from '../../api/remote.js'
import {
  useDetailFrame,
  type DetailNav,
  type DetailFrame,
  type DetailState,
  type OutlineDetailLike,
} from '../detail/index.js'
import { useRowFocus, type ListDom } from './session-list.js'
import { useTrashNav, type TrashNav } from './trash-nav.js'
import type { ListSortMode, ProjectGroup } from '../../ui/trash-view.js'
import { useDelayedPrefetch, type DelayedPrefetch } from '../../state/use-prefetch.js'
import { useListSelection, type ListSelection } from './use-list-selection.js'
import type { SearchInputRef } from '../search/index.js'
import { useTabSearch, type TabSearch, type TabSearchSpec } from './use-tab-search.js'

/** 面板按功能收窄依赖，进度轮询交给写入组件。 */
export type PanelTabDeps = Pick<
  SessionDeleteRemote,
  | 'list'
  | 'purgeSelection'
  | 'detail'
  | 'exportTrash'
  | 'entry'
  | 'applyOutcomes'
  | 'emptyTrash'
  | 'archiveList'
  | 'archiveDetail'
  | 'exportArchive'
  | 'progress'
  | 'releasePreview'
  | 'search'
  | 'searchPreview'
  | 'rowTitles'
>

/** 清单读数对视图的**共用两格**：行与「重读在飞」。空/缺/失败由各档视图按自己的状态选卡片。 */
export interface PanelTabListView<R> {
  readonly rows: readonly R[] | null
  readonly refreshing: boolean
}

/**
 * 「清单怎么读这一档」的那一面：活动行、窄档钻位、选中动作、意图预取、窄档详情挂载与详情帧档位门。
 * 六条判据原先各是一行 adapter 选择器（装配线每档再问一次）；现在档把答案装在自己身上，
 * 装配线只读 `controller.nav`——加一档不再需要复述这六格。
 */
export interface PanelTabNavFace<R> {
  /** 「详情正画着哪一条」的行 id（底色 / `aria-activedescendant` / 键盘落点读它）。 */
  readonly activeId: string | null
  /** 键盘里的「已下钻」判据。 */
  readonly drilled: boolean
  /** 键盘的 select 动作（带 `drill` 才下钻）。 */
  readonly select: (row: R, options?: { readonly drill?: boolean }) => Promise<void>
  /** 意图预取：行 → 本档读路。 */
  readonly prefetch: (row: R) => void
  /** 窄档下详情栏在 DOM 里的条件（宽档恒挂，判据住装配线）。 */
  readonly detailMountedNarrow: boolean
  /** 详情帧的挂载判据（缺省 = `detailMounted`）：归档档还要看档位是否在眼前。 */
  readonly framePaneMounted?: (facts: {
    readonly split: boolean
    readonly detailMounted: boolean
    readonly active: boolean
  }) => boolean
}

/** 打开子会话的结果：opened = 已切到孩子视图；missing = 清册里没有；failed = 读清册失败；blocked = 当前导航被锁。 */
export type ChildOpenOutcome =
  | { readonly kind: 'opened' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'blocked' }

/** 一档控制器的**共有面**：详情主体 + 写闸 + 行失败落点；本档差异不进这里。 */
export interface PanelTabController<R, S, D extends OutlineDetailLike> {
  readonly busy: boolean
  readonly selected: R | null
  readonly detail: DetailState<S, D>
  /** 「保持期拒绝导航/跳转」判据（`use-detail-reader` 的唯一出口）。 */
  readonly canNavigate: boolean
  readonly loadingOlder: boolean
  readonly olderFailure: string | null
  readonly detailNav: DetailNav
  /** 按 id 打开一个子会话（摘要快路径 / 清册寻址归各档）；孩子视图的槽位与「单级」判据差异住各自控制器。 */
  readonly openChild: (childId: string, signal?: AbortSignal) => Promise<ChildOpenOutcome>
  readonly actionFailure: Readonly<Record<string, string>>
  readonly back: () => void
  readonly loadOlder: () => Promise<void>
  readonly retry: () => void
  /** 键盘 / 布局读的那一面：adapter 不再逐格转述。 */
  readonly nav: PanelTabNavFace<R>
}

/** 面板交给一档的宿主事实：依赖、闸、文案、布局宽窄、档位门、Esc 作用域根。 */
export interface PanelTabContext {
  readonly deps: PanelTabDeps
  readonly gate: BusyGate
  readonly t: Translate
  /** 面板盒子够宽（两栏候选；真正的 `split` 还要清单里有行）。 */
  readonly wide: boolean
  /** 这一档是否在眼前（档位门）：控制器/查询/键盘/Esc 都按它收口。 */
  readonly active: boolean
  /** 面板根节点：Esc 只归本面板里的清单（`trash-nav.ts` 的作用域判据）。 */
  readonly scope: RefObject<HTMLElement | null>
  /** 受控查询串（两档共用一个检索框，归面板壳）。 */
  readonly searchQuery: string
  readonly onSearchQuery: (next: string) => void
  readonly searchInputRef: SearchInputRef
}

/** 控制器拿到的上下文：宿主事实 + 已经算好的选择面与分栏事实。 */
export interface PanelTabControllerContext<Q, R> extends PanelTabContext {
  readonly query: Q
  /** 屏幕上的可见顺序（只含展开的组）：自动选中第一条走这一份。 */
  readonly ordered: readonly R[]
  readonly canAutoSelect: boolean
  readonly split: boolean
}

/** 一档的 adapter：两档差异的**唯一落点**；装配线本身不认识任何一档的具体形状。 */
export interface PanelTabAdapter<Q, R, S, D extends OutlineDetailLike, C extends PanelTabController<R, S, D>> {
  /** 这一档进 DOM 的身份（行身份属性；两档本来就不是同一种 id）。 */
  readonly dom: ListDom
  readonly idOf: (row: R) => string
  readonly viewOf: (query: Q) => PanelTabListView<R>
  /** 本档的分组键（回收站带「未分组」、归档不带）。`mode` 由排序状态显式交进来，不设缺省。 */
  readonly groupsOf: (rows: readonly R[], t: Translate, mode: ListSortMode) => readonly ProjectGroup<R>[]
  readonly useQuery: (ctx: PanelTabContext) => Q
  readonly useController: (ctx: PanelTabControllerContext<Q, R>) => C
  readonly titleOf: (row: R, t: Translate) => string
  readonly searchSpec: (controller: C, split: boolean) => TabSearchSpec<R>
  /** 写后重跑认的清单身份；缺省取视图行（归档要排除补读标题造成的行身份变化）。 */
  readonly searchListVersion?: (query: Q) => unknown
  /** 重读本档清单（两档口径在 query 里，接线只认这一格）。 */
  readonly reloadOf: (query: Q) => unknown
  /** 切走本档时的收口（多选退出、临时下钻收掉）：面板壳不再直接碰档内手柄。 */
  readonly deactivate: (state: {
    readonly controller: C
    readonly selection: ListSelection<R>
    readonly previewOpen: boolean
  }) => void
}

/** 一档装配完的整份现场：视图件只读它，不自己接线。 */
export interface PanelTab<Q, R, S, D extends OutlineDetailLike, C extends PanelTabController<R, S, D>> {
  readonly query: Q
  readonly view: PanelTabListView<R>
  readonly rowsById: ReadonlyMap<string, R>
  readonly groups: readonly ProjectGroup<R>[]
  readonly selection: ListSelection<R>
  readonly controller: C
  readonly nav: TrashNav
  readonly prefetch: DelayedPrefetch<R>
  readonly frame: DetailFrame<S, D>
  readonly listRef: RefObject<HTMLDivElement | null>
  readonly scrollRef: RefObject<HTMLDivElement | null>
  /** 盒子够宽且清单有行：两栏成立（空态/读失败不分栏）。 */
  readonly split: boolean
  /** 窄档下详情栏该不该在 DOM 里（宽档恒真）。 */
  readonly detailMounted: boolean
  /** 窄档多选态是否正由行内「预览」临时打开详情（Esc / 返回先回清单，不退出多选）。 */
  readonly previewOpen: boolean
  /** 行内「预览」：宽档读进右栏，窄档下钻详情；不改勾选。 */
  readonly previewRow: (row: R) => void
  /** 清单排序方式：按文件夹分组（默认）/ 按时间倒序 / 按时间正序。两档各一份，切档不丢。 */
  readonly sortMode: ListSortMode
  readonly setSortMode: (mode: ListSortMode) => void
  /** Esc 与多选快捷键的作用域根。 */
  readonly scope: RefObject<HTMLElement | null>
  /** 本档常驻的检索现场（挂在档装配线上，切档卸载视图仍保留）。 */
  readonly search: TabSearch<R>
  /** 本档进 DOM 的身份与行身份（视图壳共用同一份）。 */
  readonly dom: ListDom
  readonly idOf: (row: R) => string
  readonly input: Pick<PanelTabContext, 'searchQuery' | 'onSearchQuery' | 'searchInputRef'>
  /** 按本档当前查询重读清单。 */
  readonly reload: () => void
  /** 切走本档时的收口。 */
  readonly deactivate: () => void
}

export function usePanelTab<Q, R, S, D extends OutlineDetailLike, C extends PanelTabController<R, S, D>>(
  adapter: PanelTabAdapter<Q, R, S, D, C>,
  ctx: PanelTabContext,
): PanelTab<Q, R, S, D, C> {
  const query = adapter.useQuery(ctx)
  const view = adapter.viewOf(query)
  const rows = view.rows
  /** 排序方式是**视图偏好**，不是面板壳的跨档状态：两台装配线各持一份，切档往返仍记得自己那一份。 */
  const [sortMode, setSortMode] = useState<ListSortMode>('folder')
  /** 窄档多选态的临时详情预览：只有显式点行内「预览」才挂出详情，普通勾选不抢右栏。 */
  const [previewId, setPreviewId] = useState<string | null>(null)
  const groups = useMemo(() => adapter.groupsOf(rows ?? [], ctx.t, sortMode), [adapter, rows, ctx.t, sortMode])

  /** 选择面（多选/折叠/勾选）：两档各一台实例，读同一份实现。 */
  const selection = useListSelection({ rows, groups, idOf: adapter.idOf })

  /** 两栏成立 = 盒子够宽 **且** 清单里有东西可看（空态与读失败时右栏不出现）。 */
  const split = ctx.wide && rows !== null && rows.length > 0

  /** 控制器：本档状态机。布局事实只交「屏幕顺序」与「要不要自动选中 / 选中即读」。 */
  const controller = adapter.useController({
    ...ctx,
    query,
    ordered: selection.ordered,
    // 其他档可在切换前重读清册并指定目标，后台页不能抢先改选清册首行。
    canAutoSelect: ctx.active && split,
    split,
  })

  const listRef = useRef<HTMLDivElement>(null)
  /** 详情栏的滚动容器：分页 prepend 后按高度差补偿滚动位置（正文块与提问目录共用）。 */
  const scrollRef = useRef<HTMLDivElement>(null)
  /** 焦点交还只拿这一个动作：行 DOM 查询留在清单那一侧（`session-list.tsx` 的 `useRowFocus`）。 */
  const focusRow = useRowFocus(listRef, adapter.dom.idAttr)

  const activeId = controller.nav.activeId
  const { revealRow } = selection
  const previewOpen =
    previewId !== null && selection.selectMode && !split && controller.selected !== null && controller.nav.drilled
  /** 预览请求只在窄档多选里成立；下方已无此行的读数时让位给清单状态卡。 */
  const drilledRef = useRef(controller.nav.drilled)
  useEffect(() => {
    if (drilledRef.current && !controller.nav.drilled) setPreviewId(null)
    drilledRef.current = controller.nav.drilled
  }, [controller.nav.drilled])
  useEffect(() => {
    if (!selection.selectMode || split) setPreviewId(null)
  }, [selection.selectMode, split])
  // 检索跳转或外部选中落在组内默认窗口之外时自动扩窗，确保活动行真的渲染并可落焦。
  useEffect(() => {
    if (activeId !== null) revealRow(activeId)
  }, [activeId, revealRow])
  /** 宽档常驻详情。多选时缩到窄档仍显示清单与批量条；只有显式请求的预览才在窄档多选里临时挂出详情。 */
  const detailMounted = split || (!selection.selectMode && controller.nav.detailMountedNarrow) || previewOpen

  /** 本档检索现场（常驻在档装配线上）：取数、结果行、光标与预览、还原点、孩子打开与跳转都在这里。 */
  const rowsById = useMemo(() => new Map(rows?.map((row) => [adapter.idOf(row), row])), [rows, adapter])
  const search = useTabSearch({
    ctx,
    selection,
    controller,
    rowsById,
    split,
    detailMounted,
    titleOf: adapter.titleOf,
    spec: adapter.searchSpec(controller, split),
    listVersion: adapter.searchListVersion ? adapter.searchListVersion(query) : rows,
  })

  /** 详情帧的挂载判据：缺省与 DOM 判据同一份，归档档另加档位门。 */
  const framePaneMounted =
    controller.nav.framePaneMounted?.({
      split,
      detailMounted,
      active: ctx.active,
    }) ?? detailMounted
  const frame = useDetailFrame(controller, { scrollRef, paneMounted: framePaneMounted })
  const previewRowId = adapter.idOf
  const previewSelect = controller.nav.select
  const previewRow = useCallback(
    (row: R): void => {
      if (split) {
        void previewSelect(row)
        return
      }
      setPreviewId(previewRowId(row))
      void previewSelect(row, { drill: true })
    },
    [previewRowId, previewSelect, split],
  )

  /**
   * 键盘导航：屏幕顺序与四个动作从这里进去。`drillEnabled` 只跟**当前档**走——两台导航都听
   * `document` 的 Esc，按档收口，另一档看不见的下钻才不会被收走（ADR-0060 决定第 4 条）。
   */
  const nav = useTrashNav({
    ordered: selection.ordered,
    idOf: adapter.idOf,
    selectedId: activeId,
    selectMode: selection.selectMode,
    drillEnabled: !split && ctx.active && (!selection.selectMode || previewOpen),
    drilled: controller.nav.drilled,
    select: controller.nav.select,
    toggleCheck: selection.toggleCheck,
    rangeCheck: selection.rangeCheck,
    enterSelect: selection.enterSelect,
    back: controller.back,
    focusRow,
    scope: ctx.scope,
  })

  /** 清单行的意图预取：hover / focus 150ms 后才读；只热身，不动选中与当前详情。 */
  const prefetch = useDelayedPrefetch(controller.nav.prefetch)

  return {
    query,
    view,
    rowsById,
    groups,
    selection,
    controller,
    nav,
    prefetch,
    frame,
    listRef,
    scrollRef,
    split,
    detailMounted,
    previewOpen,
    previewRow,
    sortMode,
    setSortMode,
    scope: ctx.scope,
    search,
    dom: adapter.dom,
    idOf: adapter.idOf,
    input: ctx,
    reload: () => {
      void adapter.reloadOf(query)
    },
    deactivate: () => {
      adapter.deactivate({ controller, selection, previewOpen })
    },
  }
}
