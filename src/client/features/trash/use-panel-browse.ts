/**
 * 两档控制器共用的**浏览深模块**：清单选中面（换版清场 / 自动选中 / 按行失败）、单级孩子视图
 * （并发开槽守卫 / 父行消失收口）与详情读路装配（导航面 / 分页守卫 / 预取）都收在这一处。
 * 两档状态仍各一份（ADR-0060 决定第 4 条）：两台控制器各调一份实例，只交本档不同的行与读路。
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { BusyGate } from '../write/index.js'
import type { DetailBody, DetailNav, DetailReader, OutlineDetailLike } from '../detail/index.js'
import { useLatest } from '../../state/value-store.js'
import type { ChildOpenOutcome, PanelTabController, PanelTabNavFace } from './use-panel-tab.js'

/** 档交进来的导航事实：预取由本模块从「读路 + 行身份」投影，别让每档再抄一遍。 */
export type PanelNavFacts<Row> = Omit<PanelTabNavFace<Row>, 'prefetch'>

/** 选中面（两档各一台）：选中行、清单换版清场、宽档自动选中、按行落的失败原文。 */
interface PanelBrowseState<Row, Child> {
  readonly selectedId: string | null
  /** 选中那一行本身（从**全量行**里找，不从 `ordered` 找：折叠组只收掉清单那一列）。 */
  readonly selected: Row | null
  /** 动作失败原文按行存（键 = 行身份）：切走再回来还在，别行的成败不串台。 */
  readonly actionFailure: Readonly<Record<string, string>>
  /** 把选中落到这一行并把读路交回 `onPick`；`options.read` 决定要不要真读详情（窄档方向键交 false）。 */
  readonly pick: (row: Row, options?: { read?: boolean }) => Promise<void>
  /** 收起选中（窄档返回：详情槽交还给清单）。 */
  readonly drop: () => void
  /** 一次动作进入时清掉这些行的旧失败。 */
  readonly clearRowFailures: (ids: readonly string[]) => void
  /** 把这一趟的逐条失败铺回各行。 */
  readonly setRowFailures: (failures: ReadonlyMap<string, string>) => void
  /** 行身份（预取与清场共用这一份）。 */
  readonly keyOf: (row: Row) => string
  /** 正在看哪个孩子（离清单的详情导航态；null = 看清单选中那条）。单级是设计。 */
  readonly childView: Child | null
  readonly dismissChildOf: (ids: ReadonlySet<string>) => void
  /** 换行、关闭或新请求都会使这次打开失效。 */
  readonly beginChildOpen: (signal?: AbortSignal) => {
    readonly parentId: string | null
    readonly current: () => boolean
  }
  /** 挂出孩子视图（开孩子成功后调用）。 */
  readonly showChild: (child: Child) => void
  /** 收掉孩子视图并作废在飞请求；先跑本档收尾再落状态。 */
  readonly dropChild: () => void
}

export interface PanelBrowseStateInput<Row, Child> {
  /** 当前清单的行；`null` = 这一拍不知道，不算「行没了」。 */
  readonly rows: readonly Row[] | null
  /** 行身份（回收站 = 条目 id，归档 = 会话 id）。允许调用方内联传箭头。 */
  readonly idOf: (row: Row) => string
  /** 屏幕上的可见顺序（只含展开的组）：自动选中第一条走这一份。 */
  readonly ordered: readonly Row[]
  /** 这一档要不要自动选中：面板按布局给，这里不认断点。 */
  readonly canAutoSelect: boolean
  /** 挂载续位的选中 id（首帧快照）；没有就留空。 */
  readonly initialId?: string | null
  /** 选中落定后要跑的读路。`options.read = false` = 只移选中、不读详情（窄档方向键）。 */
  readonly onPick: (row: Row, options: { read: boolean }) => void | Promise<void>
  /** 那一行被清单收走时调用方自己的清场（丢账本、作废在飞读数、收附属导航态）。 */
  readonly onGone?: (id: string) => void
  /** 孩子视图的父行 id；父行从清单消失时自动收掉孩子并作废在飞开孩子。 */
  readonly childParentOf: (child: Child) => string | undefined
  /** 收孩子时本档的收尾（丢分页失败 / 丢孩子账本）。 */
  readonly onChildDrop?: (child: Child) => void
  /** 父行从清单消失导致孩子被动收掉时的收尾（归档还要丢掉孩子的详情账本）。 */
  readonly onChildGone?: (child: Child) => void
}

export function usePanelBrowseState<Row, Child>(
  input: PanelBrowseStateInput<Row, Child>,
): PanelBrowseState<Row, Child> {
  const { rows, ordered, canAutoSelect, initialId = null, childParentOf } = input
  const [selectedId, setSelectedId] = useState<string | null>(initialId)
  const [actionFailure, setActionFailure] = useState<Readonly<Record<string, string>>>({})
  /** `idOf` 允许逐渲染换新引用：经 `useLatest` 归一（判据住 `state/value-store.ts`）。 */
  const idOfLatest = useLatest(input.idOf)
  const keyOf = useCallback((row: Row): string => idOfLatest.current(row), [idOfLatest])
  /** 读路钩子同理恒稳；layout 阶段写回：自动选中本身就在 layout 里读它，passive 更新会慢一帧。 */
  const onPickRef = useRef(input.onPick)
  useLayoutEffect(() => {
    onPickRef.current = input.onPick
  })
  const onGoneRef = useRef(input.onGone)
  useLayoutEffect(() => {
    onGoneRef.current = input.onGone
  })
  const onChildDropRef = useLatest(input.onChildDrop)
  const onChildGoneRef = useLatest(input.onChildGone)
  const childParentOfRef = useLatest(childParentOf)

  const [childView, setChildView] = useState<Child | null>(null)
  const childOpenRef = useRef(0)
  const selectedIdRef = useRef<string | null>(selectedId)
  selectedIdRef.current = selectedId

  const selected = useMemo(
    () => (rows ?? []).find((row) => keyOf(row) === selectedId) ?? null,
    [rows, selectedId, keyOf],
  )

  // 一次关闭只消费一次孩子。清单失效与宽档自动选中可在同次提交依次发生。
  const childRef = useRef<Child | null>(null)
  const showChild = useCallback((child: Child): void => {
    childRef.current = child
    setChildView(child)
  }, [])
  const releaseChild = useCallback(
    (gone: boolean): void => {
      childOpenRef.current += 1
      const child = childRef.current
      if (child === null) return
      childRef.current = null
      setChildView(null)
      if (gone) onChildGoneRef.current?.(child)
      else onChildDropRef.current?.(child)
    },
    [onChildDropRef, onChildGoneRef],
  )
  const dropChild = useCallback(() => releaseChild(false), [releaseChild])

  const pick = useCallback(
    async (row: Row, options: { read?: boolean } = {}): Promise<void> => {
      dropChild()
      setSelectedId(keyOf(row))
      await onPickRef.current(row, { read: options.read ?? true })
    },
    [dropChild, keyOf],
  )

  const drop = useCallback((): void => {
    dropChild()
    setSelectedId(null)
  }, [dropChild])

  const beginChildOpen = useCallback((signal?: AbortSignal) => {
    const request = ++childOpenRef.current
    const parentId = selectedIdRef.current
    return {
      parentId,
      current: () => !signal?.aborted && childOpenRef.current === request && selectedIdRef.current === parentId,
    }
  }, [])

  const dismissChildOf = useCallback(
    (ids: ReadonlySet<string>) => {
      const current = selectedIdRef.current
      if (current !== null && ids.has(current)) dropChild()
    },
    [dropChild],
  )

  // 读数未知时保留现场。父行消失只清一次，再交给下面的自动选中。
  useLayoutEffect(() => {
    if (rows === null) return
    const parentId = childView === null ? undefined : childParentOfRef.current(childView)
    if (parentId !== undefined && !rows.some((row) => keyOf(row) === parentId)) releaseChild(true)
    if (selectedId === null || selected !== null) return
    childOpenRef.current += 1
    onGoneRef.current?.(selectedId)
    setSelectedId((current) => (current === selectedId ? null : current))
  }, [rows, selectedId, selected, keyOf, childView, childParentOfRef, releaseChild])

  // 宽档首读完成后自动选中第一条：门是**有效选中**而不是 `selectedId`，所以清场那一拍落地后这里接住新清单第一条。
  useLayoutEffect(() => {
    const first = ordered[0]
    if (canAutoSelect && selected === null && first !== undefined) void pick(first)
  }, [canAutoSelect, selected, ordered, pick])

  const clearRowFailures = useCallback((ids: readonly string[]): void => {
    setActionFailure((current) => {
      let changed = false
      const next = { ...current }
      for (const id of ids) {
        if (Object.hasOwn(next, id)) {
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- `next` 是本函数刚浅拷出来的本地副本，删的是自己的键；不存在共享对象/原型链问题。
          delete next[id]
          changed = true
        }
      }
      return changed ? next : current
    })
  }, [])

  const setRowFailures = useCallback((failures: ReadonlyMap<string, string>): void => {
    if (failures.size === 0) return
    setActionFailure((current) => {
      const next = { ...current }
      for (const [id, message] of failures) next[id] = message
      return next
    })
  }, [])

  return {
    selectedId,
    selected,
    actionFailure,
    pick,
    drop,
    clearRowFailures,
    setRowFailures,
    keyOf,
    childView,
    dismissChildOf,
    beginChildOpen,
    showChild,
    dropChild,
  }
}

interface PanelBrowseDetailInput<Row, Child, S, D extends OutlineDetailLike & DetailBody> {
  readonly gate: BusyGate
  /** 本档的浏览现场（选中面 + 孩子槽位都在那一台）。 */
  readonly browse: PanelBrowseState<Row, Child>
  /** 本档详情读路（账本 / 在飞 / 保持 / 分页都已在那一台里）。 */
  readonly reader: DetailReader<S, D>
  /** 返回键上的父行标题（两档口径不同：原文 / 显示名）。 */
  readonly parentTitle: (row: Row) => string
  /** 开孩子：怎么找、要不要先选清单行归各档，装配线只接这一面。 */
  readonly openChild: (childId: string, signal?: AbortSignal) => Promise<ChildOpenOutcome>
  readonly prefetchChild: (childId: string) => void
  /** 窄档退下钻（回收站清 drilled；归档交选中面 drop）。 */
  readonly backWithoutChild: () => void
  /** 键盘 / 布局读的那一面（活动行、钻位、选中动作、窄档详情挂载、详情帧档位门）；预取这里补。 */
  readonly nav: PanelNavFacts<Row>
}

type PanelDetailCore<Row, Child, S, D extends OutlineDetailLike> = PanelTabController<Row, S, D> &
  Pick<PanelBrowseState<Row, Child>, 'drop' | 'childView'>

export function usePanelBrowseDetail<Row, Child, S, D extends OutlineDetailLike & DetailBody>(
  input: PanelBrowseDetailInput<Row, Child, S, D>,
): PanelDetailCore<Row, Child, S, D> {
  const { gate, browse, reader, parentTitle, openChild, prefetchChild } = input
  const { childView, dropChild: closeChild, selected } = browse
  /** 读路、行身份收尾与退下钻逐渲染换新身份：经 `useLatest` 归一，避免 `prefetch` / `back` 每帧换引用。 */
  const latest = useLatest({
    reader,
    keyOf: browse.keyOf,
    backWithoutChild: input.backWithoutChild,
  })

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
    if (selected === null) return {}
    return { parentContext: { title: parentTitle(selected), onBack: closeChild } }
  }, [childView, selected, parentTitle, openChild, prefetchChild, closeChild])

  const { canNavigate, loadOlder: readerLoadOlder } = reader
  /** 「更早一页」的守卫：保持期那一帧画的是上一条的正文，翻页会把它的游标读进新主体。 */
  const loadOlder = useCallback(async (): Promise<void> => {
    if (!canNavigate) return
    await readerLoadOlder()
  }, [canNavigate, readerLoadOlder])

  const prefetch = useCallback(
    (row: Row): void => {
      latest.current.reader.prefetch(latest.current.keyOf(row))
    },
    [latest],
  )
  /** 预取与其余导航事实合成一处：装配线只认 `controller.nav`。 */
  const nav: PanelTabNavFace<Row> = { ...input.nav, prefetch }

  return {
    busy: gate.busy,
    selected: browse.selected,
    actionFailure: browse.actionFailure,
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
    drop: browse.drop,
    childView,
    nav,
  }
}
