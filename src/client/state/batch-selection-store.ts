/**
 * 宿主列表批量移入回收站的**选中集现场**：多选模式 + 选中名单，一份合并快照。
 * 读写它有四个座位（菜单入口、行首勾选、行尾兜底、浮条），状态住一处；订阅/通告仍只住
 * `state/value-store.ts` 的 `createStore`。**合并快照**而非两个 store：两半成对变化，分两份会让「进模式那一帧」
 * 出现两次通告与不同步的缝。名单序 = 逐条勾选序，「全选」追加在登记序之后（`/apply` 吃的就是它）。
 * 形状是可实例化的现场（`createBatchSelectionScene`），聚合住 `scene.ts`；自由函数委托默认场景。
 */
import { getDefaultClientScene, useClientScene } from './scene-context.js'
import { createStore } from './value-store.js'

/** 一条**待移入回收站的会话**：宿主投影的会话 id + 移入回收站那一刻的显示名（投影的 `displayTitle`）。
 *
 *  这组字段是四个消费者共用的同一个形状：选中集、会话行的单条与批量座位、撤销横幅与已选清单原文。
 *  它由**选中集**拥有（`title` 只用于清单与失败原文，不参与请求），写链向下 import 它——不是写链的实现细节。
 */
export interface PickItem {
  /** 宿主槽位投影的会话 id，原样透给 `/apply`（浏览器半不自己拼 id）。 */
  readonly sessionId: string
  /** 移入回收站那一刻的显示名。 */
  readonly title: string
}

export interface SelectionState {
  readonly selecting: boolean
  readonly picks: readonly PickItem[]
}

/** 最近一次 Shift 范围选择跳过的运行中行数量；seq 递增以便重复跳过相同条数也能重新触发提示。 */
export interface SkippedLiveNotice {
  readonly count: number
  readonly seq: number
}

/** Store 内部多带一份 Set 以支撑 O(1) 单行选中判定与翻转查重；外部快照仍保持 SelectionState。 */
interface InternalSelectionState {
  readonly state: SelectionState
  readonly pickedIds: ReadonlySet<string>
}

const INITIAL_PUBLIC: SelectionState = { selecting: false, picks: [] }
const INITIAL: InternalSelectionState = { state: INITIAL_PUBLIC, pickedIds: new Set() }
const INITIAL_SKIPPED: SkippedLiveNotice = { count: 0, seq: 0 }

/** 一台批量选中现场：读快照 / 模式与名单的翻转 / 收缩 / 收场。 */
export interface BatchSelectionScene {
  get(): SelectionState
  picks(): readonly PickItem[]
  isSelecting(): boolean
  /** 供组件订阅：模式与名单是同一次交互的两半，读它们订同一份快照。 */
  useSelection(): SelectionState
  /** 窄选择器：单行只订自己是否被选中，避免勾选某一行触发 500 行同时重渲。 */
  useIsPicked(sessionId: string): boolean
  /** 窄选择器：只订是否在多选模式内，勾选变化不触发重渲。 */
  useIsSelecting(): boolean
  /** 返回当前范围勾选锚点 id，供 `batch-pick` 计算跨过的运行中行。 */
  anchor(): string | null
  /** 「⋯ → 多选」按下时进入；传入 seed 时同时勾上该行并设锚点；重复进入无 seed 幂等。 */
  enter(seed?: PickItem): void
  exit(): void
  /** 翻转一条：没选过就排队尾，选过就摘掉（列表里永远不会有重复 id）。 */
  toggle(item: PickItem): void
  /** Shift+点：按 `rows` 序将「锚点→item」整段对齐到锚点当前状态（Gmail 规则：锚点勾着就整段勾上，
   *  取消着就整段取消）；锚点缺失或段内任一端不在 `rows` 里 ⇒ 退化为 `toggle` 并立锚。范围不移锚。 */
  toggleRange(item: PickItem, rows: readonly PickItem[]): void
  /** 清空名单但**留在多选态**（「取消全选」那颗）；已经空了就不发通告。 */
  clear(): void
  /** 记一次 Shift 范围勾选跨过的运行中行数；浮条订阅它做短暂提示。 */
  noteSkippedLive(count: number): void
  /** 供浮条订阅的跳过提示快照。 */
  useSkippedLiveNotice(): SkippedLiveNotice
  /** 只追加还没选过的条目；原有选中在前、新条目按传入序接在后面。 */
  add(items: readonly PickItem[]): void
  /** 按本批失败名单收缩选中集；传入 `submittedSessionIds` 时只剔除本批成功项，保留失败项及在飞期间新勾选的会话。 */
  shrinkToFailures(failedSessionIds: readonly string[], submittedSessionIds?: readonly string[]): void
  reset(): void
}

export function createBatchSelectionScene(): BatchSelectionScene {
  const selectionStore = createStore(INITIAL)
  const skippedLiveStore = createStore(INITIAL_SKIPPED)
  /** 范围勾选的锚点（Shift+点的起点）；只活在场景内部，不进 SelectionState 快照。exit/clear/reset 或被收缩剔除时清掉。 */
  let anchor: string | null = null
  /** `add` 的去重追加逻辑（`toggleRange` 与 `add` 共用一份判据）。 */
  const appendNew = (current: InternalSelectionState, items: readonly PickItem[]): InternalSelectionState => {
    const nextIds = new Set(current.pickedIds)
    const additions: PickItem[] = []
    for (const item of items) {
      if (nextIds.has(item.sessionId)) continue
      nextIds.add(item.sessionId)
      additions.push(item)
    }
    if (additions.length === 0) return current
    return {
      state: { ...current.state, picks: [...current.state.picks, ...additions] },
      pickedIds: nextIds,
    }
  }
  /** 从区间里剔除指定的 id；没有任何命中时返回原引用。 */
  const removeIds = (current: InternalSelectionState, items: readonly PickItem[]): InternalSelectionState => {
    const drop = new Set<string>()
    for (const item of items) {
      if (current.pickedIds.has(item.sessionId)) drop.add(item.sessionId)
    }
    if (drop.size === 0) return current
    const nextIds = new Set(current.pickedIds)
    for (const id of drop) nextIds.delete(id)
    return {
      state: { ...current.state, picks: current.state.picks.filter((item) => !drop.has(item.sessionId)) },
      pickedIds: nextIds,
    }
  }
  /** 单条翻转（`toggle` 与 `toggleRange` 的退化支共用）：翻哪条，锚点就落在哪条。 */
  const flip = (item: PickItem): void => {
    anchor = item.sessionId
    selectionStore.update((current) => {
      const nextIds = new Set(current.pickedIds)
      if (nextIds.delete(item.sessionId)) {
        return {
          state: {
            ...current.state,
            picks: current.state.picks.filter((candidate) => candidate.sessionId !== item.sessionId),
          },
          pickedIds: nextIds,
        }
      }
      nextIds.add(item.sessionId)
      return {
        state: { ...current.state, picks: [...current.state.picks, item] },
        pickedIds: nextIds,
      }
    })
  }
  return {
    get: (): SelectionState => selectionStore.get().state,
    picks: (): readonly PickItem[] => selectionStore.get().state.picks,
    isSelecting: (): boolean => selectionStore.get().state.selecting,
    useSelection(): SelectionState {
      return selectionStore.useSelector((entry) => entry.state)
    },
    useIsPicked(sessionId: string): boolean {
      return selectionStore.useSelector((entry) => entry.pickedIds.has(sessionId))
    },
    useIsSelecting(): boolean {
      return selectionStore.useSelector((entry) => entry.state.selecting)
    },
    anchor: (): string | null => anchor,
    enter(seed?: PickItem): void {
      if (seed !== undefined) anchor = seed.sessionId
      selectionStore.update((current) => {
        const next = seed === undefined ? current : appendNew(current, [seed])
        return next.state.selecting ? next : { ...next, state: { ...next.state, selecting: true } }
      })
    },
    exit(): void {
      anchor = null
      skippedLiveStore.reset()
      selectionStore.update((current) =>
        current.state.selecting || current.state.picks.length > 0 ? INITIAL : current,
      )
    },
    toggle(item: PickItem): void {
      flip(item)
    },
    toggleRange(item: PickItem, rows: readonly PickItem[]): void {
      const currentAnchor = anchor
      const from = currentAnchor === null ? -1 : rows.findIndex((candidate) => candidate.sessionId === currentAnchor)
      const to = rows.findIndex((candidate) => candidate.sessionId === item.sessionId)
      if (currentAnchor === null || from === -1 || to === -1) {
        flip(item)
        return
      }
      const [lo, hi] = from <= to ? [from, to] : [to, from]
      const slice = rows.slice(lo, hi + 1)
      selectionStore.update((current) =>
        current.pickedIds.has(currentAnchor) ? appendNew(current, slice) : removeIds(current, slice),
      )
    },
    clear(): void {
      anchor = null
      selectionStore.update((current) =>
        current.state.picks.length === 0 ? current : { state: { ...current.state, picks: [] }, pickedIds: new Set() },
      )
    },
    noteSkippedLive(count: number): void {
      if (count <= 0) return
      skippedLiveStore.update((current) => ({ count, seq: current.seq + 1 }))
    },
    useSkippedLiveNotice(): SkippedLiveNotice {
      return skippedLiveStore.useSelector((value) => value)
    },
    add(items: readonly PickItem[]): void {
      const currentAnchor = anchor
      const anchorWillBePicked =
        currentAnchor !== null &&
        !selectionStore.get().pickedIds.has(currentAnchor) &&
        items.some((item) => item.sessionId === currentAnchor)
      selectionStore.update((current) => appendNew(current, items))
      // 批量追加改掉锚点的勾选态时清锚：Gmail 规则只认用户单条翻转留下的锚点。
      if (anchorWillBePicked) anchor = null
    },
    shrinkToFailures(failedSessionIds: readonly string[], submittedSessionIds?: readonly string[]): void {
      const failed = new Set(failedSessionIds)
      if (submittedSessionIds === undefined) {
        if (anchor !== null && !failed.has(anchor)) anchor = null
        // 保持既有语义：哪怕一条都没被剔掉也发一次通告（收缩发生在一次执行之后，订阅方按"执行完了"重读）。
        selectionStore.update((current) => {
          const picks = current.state.picks.filter((item) => failed.has(item.sessionId))
          return {
            state: { ...current.state, picks },
            pickedIds: new Set(picks.map((item) => item.sessionId)),
          }
        })
        return
      }
      const succeeded = new Set(submittedSessionIds.filter((id) => !failed.has(id)))
      if (anchor !== null && succeeded.has(anchor)) anchor = null
      selectionStore.update((current) => {
        const picks = current.state.picks.filter((item) => !succeeded.has(item.sessionId))
        return {
          state: { ...current.state, picks },
          pickedIds: new Set(picks.map((item) => item.sessionId)),
        }
      })
    },
    reset(): void {
      anchor = null
      skippedLiveStore.reset()
      selectionStore.reset()
    },
  }
}

export function getSelection(): SelectionState {
  return getDefaultClientScene().batchSelection.get()
}

export function getPicks(): readonly PickItem[] {
  return getDefaultClientScene().batchSelection.picks()
}

export function isSelecting(): boolean {
  return getDefaultClientScene().batchSelection.isSelecting()
}

/** 供组件订阅（生产走 Provider 的那一份；测试无 Provider 回退默认场景）。 */
export function useSelection(): SelectionState {
  return useClientScene().batchSelection.useSelection()
}

export function useIsPicked(sessionId: string): boolean {
  return useClientScene().batchSelection.useIsPicked(sessionId)
}

export function useIsSelecting(): boolean {
  return useClientScene().batchSelection.useIsSelecting()
}

export function getSelectionAnchor(): string | null {
  return getDefaultClientScene().batchSelection.anchor()
}

export function enterSelection(seed?: PickItem): void {
  getDefaultClientScene().batchSelection.enter(seed)
}

export function exitSelection(): void {
  getDefaultClientScene().batchSelection.exit()
}

export function togglePick(item: PickItem): void {
  getDefaultClientScene().batchSelection.toggle(item)
}

export function toggleRangePick(item: PickItem, rows: readonly PickItem[]): void {
  getDefaultClientScene().batchSelection.toggleRange(item, rows)
}

export function clearPicks(): void {
  getDefaultClientScene().batchSelection.clear()
}

export function noteSkippedLive(count: number): void {
  getDefaultClientScene().batchSelection.noteSkippedLive(count)
}

export function useSkippedLiveNotice(): SkippedLiveNotice {
  return useClientScene().batchSelection.useSkippedLiveNotice()
}

export function addPicks(items: readonly PickItem[]): void {
  getDefaultClientScene().batchSelection.add(items)
}

export function shrinkPicksToFailures(
  failedSessionIds: readonly string[],
  submittedSessionIds?: readonly string[],
): void {
  getDefaultClientScene().batchSelection.shrinkToFailures(failedSessionIds, submittedSessionIds)
}

export function resetSelection(): void {
  getDefaultClientScene().batchSelection.reset()
}
