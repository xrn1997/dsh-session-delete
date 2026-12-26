/**
 * 两档控制器**共有面**的唯一装配：同一份「选择面 + 详情读路 + 孩子视图收口 + 导航面 + 分页守卫」
 * 派生成两个控制器共享的那 17 个字段。两档状态仍各一份（ADR-0060 决定第 4 条）——这里只收组装，不收状态机：
 * 选中 / 孩子槽位 / 钻位都由调用方持有并交进来，读路与收尾顺序仍归各自 module。
 */
import { useCallback, useMemo } from 'react'
import type { BusyGate } from '../write/index.js'
import type { DetailBody, DetailNav, DetailReader, DetailState, OutlineDetailLike } from '../detail/index.js'
import { useLatest } from '../../state/value-store.js'
import type { PanelSelection } from './use-panel-selection.js'
import type { ChildOpenOutcome, PanelTabNavFace } from './use-panel-tab.js'

/** 档交进来的导航事实：预取由 core 从「读路 + 行身份」投影，别让每档再抄一遍。 */
export type PanelNavFacts<Row> = Omit<PanelTabNavFace<Row>, 'prefetch'>

export interface PanelDetailCoreInput<Row, Child, S, D extends OutlineDetailLike & DetailBody> {
  readonly gate: BusyGate
  /** 本档的选中面（选中行 / 换版清场 / 按行失败原文都在那一台）。 */
  readonly selection: PanelSelection<Row>
  /** 行身份：`prefetch` 要拿它把行投影成读路的键。 */
  readonly idOf: (row: Row) => string
  /** 本档详情读路（账本 / 在飞 / 保持 / 分页都已在那一台里）。 */
  readonly reader: DetailReader<S, D>
  /** 孩子槽位（两档孩子形状不同，状态仍各一份）。 */
  readonly childView: Child | null
  readonly setChildView: (next: Child | null) => void
  /** 返回键上的父行标题（两档口径不同：原文 / 显示名）。 */
  readonly parentTitle: (row: Row) => string
  /** 开孩子：怎么找、要不要先选清单行归各档，装配线只接这一面。 */
  readonly openChild: (childId: string, signal?: AbortSignal) => Promise<ChildOpenOutcome>
  readonly prefetchChild: (childId: string) => void
  /** 收孩子视图时要作的废（回收站丢分页失败，归档丢孩子账本）。 */
  readonly onClose?: (child: Child) => void
  /** 窄档退下钻（回收站清 drilled；归档交选中面 drop）。 */
  readonly backWithoutChild: () => void
  /** 键盘 / 布局读的那一面（活动行、钻位、选中动作、窄档详情挂载、详情帧档位门）；预取这里补。 */
  readonly nav: PanelNavFacts<Row>
}

/** 两个控制器 `{ ...core, ...本档 }` 里 `core` 的那一份。 */
export interface PanelDetailCore<Row, Child, S, D extends OutlineDetailLike & DetailBody> {
  readonly busy: boolean
  readonly selected: Row | null
  readonly actionFailure: Readonly<Record<string, string>>
  readonly detail: DetailState<S, D>
  readonly canNavigate: boolean
  readonly loadingOlder: boolean
  readonly olderFailure: string | null
  readonly detailNav: DetailNav
  readonly openChild: (childId: string, signal?: AbortSignal) => Promise<ChildOpenOutcome>
  readonly closeChild: () => void
  readonly back: () => void
  readonly loadOlder: () => Promise<void>
  readonly retry: () => void
  /** 收起选中（窄档返回：详情槽交还给清单）。 */
  readonly drop: () => void
  /** 只热身、不改选中：行 → 读路的键归各档（清册条目 id / 会话 id）。 */
  readonly prefetch: (row: Row) => void
  readonly childView: Child | null
  readonly nav: PanelTabNavFace<Row>
}

export function usePanelDetailCore<Row, Child, S, D extends OutlineDetailLike & DetailBody>(
  input: PanelDetailCoreInput<Row, Child, S, D>,
): PanelDetailCore<Row, Child, S, D> {
  const { gate, selection, reader, childView, setChildView, parentTitle, openChild, prefetchChild } = input
  /** 读路、行身份、收尾与退下钻逐渲染换新身份：经 `useLatest` 归一，避免 `prefetch` / `back` 每帧换引用。 */
  const latest = useLatest({
    reader,
    idOf: input.idOf,
    onClose: input.onClose,
    backWithoutChild: input.backWithoutChild,
  })

  /** 先跑收尾再落状态：setState 的 updater 必须纯，副作用不能塞进去。 */
  const closeChild = useCallback((): void => {
    if (childView !== null) latest.current.onClose?.(childView)
    setChildView(null)
  }, [childView, latest, setChildView])

  const back = useCallback((): void => {
    if (childView !== null) closeChild()
    else latest.current.backWithoutChild()
  }, [childView, closeChild, latest])

  /** 详情导航面（单级判据）：孩子视图开着只交「返回父」，关着只交「开孩子 / 预取孩子」。 */
  const detailNav = useMemo<DetailNav>(() => {
    if (childView === null) {
      return {
        onOpenChild: (childId: string): void => {
          void openChild(childId)
        },
        onPrefetchChild: (childId: string): void => {
          prefetchChild(childId)
        },
      }
    }
    if (selection.selected === null) return {}
    return { parentContext: { title: parentTitle(selection.selected), onBack: closeChild } }
  }, [childView, selection.selected, parentTitle, openChild, prefetchChild, closeChild])

  const { canNavigate, loadOlder: readerLoadOlder } = reader
  /** 「更早一页」的守卫：保持期那一帧画的是上一条的正文，翻页会把它的游标读进新主体。 */
  const loadOlder = useCallback(async (): Promise<void> => {
    if (!canNavigate) return
    await readerLoadOlder()
  }, [canNavigate, readerLoadOlder])

  const prefetch = useCallback(
    (row: Row): void => {
      latest.current.reader.prefetch(latest.current.idOf(row))
    },
    [latest],
  )
  /** 预取与其余导航事实合成一处：装配线只认 `controller.nav`。 */
  const nav: PanelTabNavFace<Row> = { ...input.nav, prefetch }

  return {
    busy: gate.busy,
    selected: selection.selected,
    actionFailure: selection.actionFailure,
    detail: reader.detail,
    canNavigate: reader.canNavigate,
    loadingOlder: reader.loadingOlder,
    olderFailure: reader.olderFailure,
    detailNav,
    openChild,
    closeChild,
    back,
    loadOlder,
    retry: reader.retry,
    drop: selection.drop,
    prefetch,
    childView,
    nav,
  }
}
