/**
 * 清单的键盘导航面：方向键走环、Enter/Space 的双重语义、roving tabindex 的落点，以及窄档下钻里按 Esc
 * 回退（两程：先回父详情、再退出下钻并把焦点交还那一行）。只读事件的 target 判断这一下该不该归清单：
 * 按 key 判——方向键只在可编辑控件里让路，Enter / Space 只在按钮 / 链接 / 输入 / 菜单项上归控件。
 */
import { useCallback, useEffect, useRef } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react'
import { hasTopLayer } from '../../ui/top-layer.js'
import { EDITABLE_SELECTOR } from '../../ui/selection-keys.js'

/**
 * 导航要的面。`ordered` 是屏幕上的顺序（只含展开的组）；`drillEnabled` 是这一档支不支持整行下钻。
 * 选中、勾选、回退和焦点动作都由调用方注入。
 */
export interface TrashNavInput<R> {
  ordered: readonly R[]
  /** 行身份（回收站 = 条目 id，归档 = 会话 id）：调用方给模块级稳定函数，别逐渲染换引用。 */
  idOf: (row: R) => string
  selectedId: string | null
  selectMode: boolean
  drillEnabled: boolean
  drilled: boolean
  /** 动作都是**属性声明**：被摘下来交接，实现体不读 `this`；方法简写会被 `unbound-method` 报成可疑。 */
  select: (row: R, options?: { drill?: boolean }) => void | Promise<void>
  toggleCheck: (rowId: string) => void
  /** 多选态 Shift+↑/↓ 范围勾选。 */
  rangeCheck: (rowId: string) => void
  /** 非多选态焦点在行上按 X：进入多选并勾上该行。 */
  enterSelect: (rowId: string) => void
  back: () => void
  focusRow: (rowId: string) => void
  /** Esc 的作用域（面板根节点）：**焦点在面板外**的 Esc 不归清单；根还没挂上时无从判断，不处理。 */
  scope: RefObject<HTMLElement | null>
}

export interface TrashNav {
  /** `aria-activedescendant` 的那条 id：选中行不在 DOM 里时是 `null`。 */
  readonly activeDescendantId: string | null
  /** 清单里唯一拿着 `tabIndex=0` 的那一行；清单空时是 `null`。 */
  readonly tabStopId: string | null
  /** 清单交回事件所在行。点行勾选不会切换详情，所以焦点与选中行可能不同。 */
  onListKeyDown: (event: ReactKeyboardEvent<HTMLElement>, rowId: string | null) => void
  /** 退出下钻并把焦点交还选中行：Esc 与「返回清单」按钮共用这一处，焦点回归只有一个主人。 */
  readonly back: () => void
}

/**
 * 键盘归属按**键**判：方向键是光标（可编辑控件里归它自己，行内按钮 / 勾选框仍归清单）；
 * Enter / Space 是激活键（按钮 / 链接 / 输入 / 菜单项归控件）。
 */
const ACTIVATABLE_SELECTOR = [
  'button, a, input, select, textarea',
  '[role="menuitem"], [role="menu"], [role="button"], [role="link"]',
  '[role="checkbox"], [role="menuitemcheckbox"], [role="menuitemradio"]',
  '[role="option"], [role="switch"], [role="tab"]',
].join(', ')

/** `target` 是否落在某个选择器命中的元素里（含自身）。 */
function within(target: HTMLElement, selector: string): boolean {
  return typeof target.closest === 'function' && target.closest(selector) !== null
}

/** 事件是不是清单自己的：`activation=true` 问 Enter/Space，否则问方向键；测试里的窄事件没有 `target`，
 *  按清单自己的处理。 */
function isListOwnedEvent(event: ReactKeyboardEvent<HTMLElement>, activation: boolean): boolean {
  const target = event.target as HTMLElement | null | undefined
  if (target == null || target === event.currentTarget) return true
  return !within(target, activation ? ACTIVATABLE_SELECTOR : EDITABLE_SELECTOR)
}

/** 焦点在页面空地或 document 上时，按面板内处理。 */
export function isPanelKeyTarget(event: KeyboardEvent, scope: RefObject<HTMLElement | null>): boolean {
  const target = event.target
  if (!(target instanceof Node)) return true
  if (target === document || target === document.body || target === document.documentElement) return true
  const root = scope.current
  return root !== null && root.contains(target)
}

export function useTrashNav<R>(input: TrashNavInput<R>): TrashNav {
  const {
    ordered,
    idOf,
    selectedId,
    selectMode,
    drillEnabled,
    drilled,
    select,
    toggleCheck,
    rangeCheck,
    enterSelect,
    back,
    focusRow,
  } = input
  /** Esc 退出下钻后要交还焦点的那一行；等 `drilled` 落地、清单回到 DOM 之后再用一次。 */
  const refocusRow = useRef<string | null>(null)

  /** 折叠起来的组只是收掉那一列，选中的 id 还留着——所以这条可见性得逐条对账，不能只看非空。 */
  const activeDescendantId = ordered.some((row) => idOf(row) === selectedId) ? selectedId : null
  const first = ordered[0]
  const tabStopId = activeDescendantId ?? (first === undefined ? null : idOf(first))

  const onListKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>, rowId: string | null): void => {
      if (event.defaultPrevented || event.nativeEvent.isComposing || ordered.length === 0) return
      // 普通导航首次按方向键仍落到首行。多选时从实际焦点行（含行内勾选框）起步。
      const currentId = selectMode ? (rowId ?? selectedId) : selectedId
      const index = ordered.findIndex((row) => idOf(row) === currentId)
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        // 方向键在可编辑控件里归它自己（光标移动）；行内按钮 / 勾选框上仍归清单。
        if (!isListOwnedEvent(event, false)) return
        event.preventDefault()
        const step = event.key === 'ArrowDown' ? 1 : -1
        const next = index < 0 ? (step > 0 ? 0 : ordered.length - 1) : (index + step + ordered.length) % ordered.length
        const target = ordered[next]
        // 显式收窄而不是非空断言：前置条件被改坏时只是不动作，不会把 undefined 当条目交出去。
        if (target === undefined) return
        void select(target)
        focusRow(idOf(target))
        if (selectMode && event.shiftKey) {
          rangeCheck(idOf(target))
        }
        return
      }
      if (!selectMode && (event.key === 'x' || event.key === 'X')) {
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
        if (rowId === null || !isListOwnedEvent(event, true) || !isListOwnedEvent(event, false)) return
        event.preventDefault()
        enterSelect(rowId)
        return
      }
      if (event.key === 'Enter' || event.key === ' ') {
        // Enter / Space 是激活键：按钮 / 链接 / 输入 / 菜单项的那一下归它们自己。
        if (!isListOwnedEvent(event, true)) return
        // Ctrl/⌘+Enter 是多选态的次动作，不是行勾选开关。
        if (selectMode && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) return
        // 选中行被折叠时 `index` 是 -1；拿 tab 落点的那一条就是焦点所在，Enter / Space 该落在它上面。
        const target = ordered[index >= 0 ? index : 0]
        if (target === undefined) return
        event.preventDefault()
        // 多选态下 Enter/Space 说的是"勾上/取消这一条"，光标仍由 ↑↓ 移动（grid 的常规分工）。
        if (selectMode) {
          toggleCheck(idOf(target))
          return
        }
        if (drillEnabled) void select(target, { drill: true })
        else void select(target)
      }
    },
    [drillEnabled, enterSelect, focusRow, idOf, ordered, rangeCheck, select, selectMode, selectedId, toggleCheck],
  )

  /** 退出下钻并记下要交还焦点的行：Esc 与「返回清单」都走这一处。 */
  const backWithFocus = useCallback((): void => {
    refocusRow.current = selectedId
    back()
  }, [back, selectedId])

  // 监听挂 `document`：窄档下钻时清单不在 DOM 里，挂容器上的 Esc 收不到。宽档残留 `drilled` 也不归清单；
  // 最上层 dialog / menu 自己收 Esc；焦点在面板外的让路（见 `TrashNavInput.scope`）。
  const scope = input.scope
  useEffect(() => {
    if (!drilled || !drillEnabled) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (!isPanelKeyTarget(event, scope)) return
      if (hasTopLayer(document)) return
      // 这一层已经消费 Esc：标记已处理，宿主侧栏的 Esc 不再叠加响应。
      event.preventDefault()
      backWithFocus()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
    }
  }, [drillEnabled, drilled, scope, backWithFocus])

  // 只在下钻**刚刚退出**、且手里真的有 id 时交还一次焦点；交完就清账，后续重渲染不会重复抢焦点。
  useEffect(() => {
    if (drilled || refocusRow.current === null) return
    focusRow(refocusRow.current)
    refocusRow.current = null
  }, [drilled, focusRow])

  return { activeDescendantId, tabStopId, onListKeyDown, back: backWithFocus }
}
