/**
 * 详情这一帧的接线 module：把「一台详情读路 + 分页读面 + 提问目录」收成一个对象。面板一档调一次，
 * 交出 `state` / `pager` / `outline`；提问目录的三条判据（无正文无目录、保持期禁用、显式挂载判据）
 * 住此处（不再拆出单调用者中间 hook），分页两笔账仍在 `use-detail-pager.ts`，这里只拥有「谁接给谁」。
 */
import { useCallback, useMemo, type RefObject } from 'react'
import type { TrashDetailBlockWire, TrashDetailPromptWire } from '../../../shared/wire.js'
import { createStore } from '../../state/value-store.js'
import type { DetailState } from './use-detail-reader.js'
import { useQuestionOutline, type OutlineHandle } from './use-question-outline.js'

const NO_PROMPTS: readonly TrashDetailPromptWire[] = []
const NO_BLOCKS: readonly TrashDetailBlockWire[] = []

/** 目录要的三格：`SessionDetailWire` 与它的两档投影都够（两半的详情线上都带这三样）。 */
export interface OutlineDetailLike {
  readonly prompts?: readonly TrashDetailPromptWire[] | undefined
  readonly blocks?: readonly TrashDetailBlockWire[] | undefined
  readonly olderCursor?: number | null | undefined
}

export interface DetailOutline {
  /** 整条会话的提问索引；没有正文时是空表 ⇒ `hasOutline` false。 */
  readonly prompts: readonly TrashDetailPromptWire[]
  /** 已加载块的 id：目录里未加载的那条更淡，点它会先补页。 */
  readonly loadedIds: ReadonlySet<string>
  readonly hasOutline: boolean
  /** 保持期：目录仍画上一条的条目，但整条顶住——跳转会把别人的游标补进这一页。 */
  readonly disabled: boolean
  readonly handle: OutlineHandle
}

/** 没有提问目录时的空读数（检索态的命中预览不是正文投影，没有目录可画）：两档共用同一份，不各写一份字面量。 */
export const NO_DETAIL_OUTLINE: DetailOutline = {
  prompts: NO_PROMPTS,
  loadedIds: new Set<string>(),
  hasOutline: false,
  disabled: true,
  handle: { activeId: createStore<string | null>(null), busyId: null, notice: null, jump: () => undefined },
}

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

/** 帧的宿主事实：详情栏这一刻在不在 DOM 里、滚动容器是谁——只有面板知道。 */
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
  const detail = 'detail' in state ? state.detail : null
  const prompts = detail?.prompts ?? NO_PROMPTS
  const blocks = detail?.blocks ?? NO_BLOCKS
  const disabled = !canNavigate
  const onLoadOlder = useCallback((): void => {
    void loadOlder()
  }, [loadOlder])
  const handle = useQuestionOutline({
    prompts: prompts.length > 0 ? prompts : null,
    blocks,
    olderCursor: detail?.olderCursor ?? null,
    loadingOlder,
    olderFailure,
    onLoadOlder,
    scrollRef,
    paneMounted,
    disabled,
  })
  const loadedIds = useMemo(() => new Set(blocks.map((block) => block.id)), [blocks])
  const outline = useMemo<DetailOutline>(
    () => ({ prompts, loadedIds, hasOutline: prompts.length > 0, disabled, handle }),
    [prompts, loadedIds, disabled, handle],
  )
  const pager = useMemo<DetailPager>(
    () => ({ loadingOlder, olderFailure, onLoadOlder, scrollRef }),
    [loadingOlder, olderFailure, onLoadOlder, scrollRef],
  )
  return useMemo(() => ({ state, pager, outline }), [state, pager, outline])
}

/** 壳要的那两格（`outline` 归栏外壳；`canNavigate` 归控制器与目录，不进帧）。投影口只读 `state`。 */
export type DetailFrameView<S, D extends OutlineDetailLike> = Pick<DetailFrame<S, D>, 'state' | 'pager'>
