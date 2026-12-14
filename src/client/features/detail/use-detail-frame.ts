/**
 * 详情这一帧的接线 module：把「一台详情读路 + 分页读面 + 提问目录」收成一个对象。面板一档调一次，
 * 交出 `state` / `pager` / `outline`；两档投影只做行投影，帧原样转交。判据都没搬：目录的三条仍在
 * `use-detail-outline.ts`，分页两笔账仍在 `use-detail-pager.ts`——这里只拥有「谁接给谁」，两档读路
 * 来源只是结构相同，不是同一个状态机。
 */
import { useMemo, type RefObject } from 'react'
import type { DetailBody, DetailState } from './use-detail-reader.js'
import { useDetailPager, type DetailPagerHandle } from './use-detail-pager.js'
import { useDetailOutline, type DetailOutline, type OutlineDetailLike } from './use-detail-outline.js'

/** 分页这一块（在飞/失败 + 滚动容器）：四样东西是分页读面的四个格子，打包走一个名字。 */
export interface DetailPager {
  /** 更早一页正在读。 */
  loadingOlder: boolean
  /** 更早一页读失败的原文；正文本身仍是 ready。 */
  olderFailure: string | null
  onLoadOlder: () => void
  /** 详情栏的滚动容器；prepend 更早一页后按高度差补偿滚动位置。 */
  scrollRef?: RefObject<HTMLDivElement | null>
}

/** 帧的读路来源：两档面板控制器各交一台实例的同名五格（与 `DetailReader` 同名同义，帧不重新定义）。 */
export interface DetailFrameSource<S, D extends OutlineDetailLike> {
  readonly detail: DetailState<S, D>
  /** 「保持期拒绝导航/跳转」判据（`use-detail-reader` 的唯一出口）：原样交给目录与投影。 */
  readonly canNavigate: boolean
  readonly loadingOlder: boolean
  readonly olderFailure: string | null
  readonly loadOlder: () => Promise<void>
}

/** 帧的宿主事实：详情栏这一刻在不在 DOM 里、滚动容器是谁——只有面板知道（ADR-0057 的挂载判据）。 */
export interface DetailFrameHost {
  /** 详情栏的滚动容器：分页补偿与提问目录落位共用这一个 ref。 */
  readonly scrollRef: RefObject<HTMLDivElement | null>
  readonly paneMounted: boolean
}

/** 详情这一帧：壳的两格（`state` / `pager`）与栏外壳的搭档（`outline`）；同一件事只有一份名字。 */
export interface DetailFrame<S, D extends OutlineDetailLike> {
  readonly state: DetailState<S, D>
  readonly pager: DetailPager
  readonly outline: DetailOutline
}

export function useDetailFrame<S, D extends OutlineDetailLike>(
  source: DetailFrameSource<S, D>,
  host: DetailFrameHost,
): DetailFrame<S, D> {
  const { detail: state, canNavigate, loadingOlder, olderFailure, loadOlder } = source
  const { scrollRef, paneMounted } = host
  const outline = useDetailOutline({
    state,
    canNavigate,
    loadingOlder,
    olderFailure,
    loadOlder,
    scrollRef,
    paneMounted,
  })
  /** 分页读面只在这里拼一次：`onLoadOlder` 的引用稳下来，壳里的分页 effect 才不会每渲染重跑一趟。 */
  const pager = useMemo<DetailPager>(
    () => ({
      loadingOlder,
      olderFailure,
      onLoadOlder: () => {
        void loadOlder()
      },
      scrollRef,
    }),
    [loadingOlder, olderFailure, loadOlder, scrollRef],
  )
  return useMemo(() => ({ state, pager, outline }), [state, pager, outline])
}

/** 壳要的那两格（`outline` 归栏外壳；`canNavigate` 归控制器与目录，不进帧）。投影口只读 `state`。 */
export type DetailFrameView<S, D extends OutlineDetailLike> = Pick<DetailFrame<S, D>, 'state' | 'pager'>

/**
 * 正文块的翻页入口：`useDetailPager` 的接线只住这里——帧给分页读面，壳只交正文与档位。
 */
export function useDetailFramePager(
  frame: { readonly pager: DetailPager },
  detail: DetailBody,
  compact: boolean,
): DetailPagerHandle {
  const { pager } = frame
  return useDetailPager({
    blocks: detail.blocks,
    olderCursor: detail.olderCursor,
    loadingOlder: pager.loadingOlder,
    olderFailure: pager.olderFailure,
    compact,
    onLoadOlder: pager.onLoadOlder,
    scrollRef: pager.scrollRef,
  })
}
