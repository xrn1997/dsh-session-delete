/**
 * 详情栏的提问目录接线（两档共用）：从一台详情读路算出目录要画的三份读数加上 `useQuestionOutline` 那一面。
 * 三条判据：**没有正文就没有目录**（读数中/失败那一帧不画指向不存在正文的条目）；**保持期顶住**
 * （跳转会把别人的游标补进这一页，禁用判据问 `canNavigate`）；**挂载判据要显式传**
 * （窄档下钻后 ref 才补上，只靠 ref 会漏挂滚动监听）。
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

export interface DetailOutlineInput<S, D extends OutlineDetailLike> {
  /** 这一档的详情读路状态（回收站档与归档档各一台实例）。 */
  readonly state: DetailState<S, D>
  /** 「保持期拒绝导航/跳转」判据（`use-detail-reader` 的唯一出口）：`disabled` 直接取反，不在这里重推保持。 */
  readonly canNavigate: boolean
  readonly loadingOlder: boolean
  readonly olderFailure: string | null
  loadOlder: () => Promise<void>
  readonly scrollRef: RefObject<HTMLDivElement | null>
  /** 详情栏这一刻在不在 DOM 里。 */
  readonly paneMounted: boolean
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

export function useDetailOutline<S, D extends OutlineDetailLike>({
  state,
  canNavigate,
  loadingOlder,
  olderFailure,
  loadOlder,
  scrollRef,
  paneMounted,
}: DetailOutlineInput<S, D>): DetailOutline {
  // 读数中/失败那一帧没有正文 ⇒ 那一拍没有目录；正文按「有没有 body」认（保持判据归 `canNavigate`）。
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
  return useMemo(
    () => ({ prompts, loadedIds, hasOutline: prompts.length > 0, disabled, handle }),
    [prompts, loadedIds, disabled, handle],
  )
}
