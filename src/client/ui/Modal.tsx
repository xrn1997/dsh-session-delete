/**
 * `Modal`（**照抄** `@deepseek-ai/dsh-client-ui-primitives@0.2.0-rc.2` 的 Modal 与 useModalLayer，
 * 出处与三条改写规则见 `ui.css` 头注）：整视口蒙层 + 居中卡片，portal 到 `document.body`。
 *
 * **保留下来的行为**（官方"用户真的依赖"的那几条，`references/practices.md` 点名了 Modal 的焦点与
 * Escape）：`role="dialog"` + `aria-modal` + `aria-label`（标题即是可及名）、蒙层点击关闭、
 * Escape 关闭、Tab 在框内循环、打开时把焦点送进框（首个 `[data-modal-autofocus]`；标记了却不可聚焦、
 * 或没有标记，就首个可聚焦元素，再没有就框本体）、关闭后把焦点还给打开它的那个元素、自动焦点不留焦点环
 * （`data-dsh-automatic-focus`，宿主主题读它来抑制 outline——键盘导航或 blur 即恢复）；标题用 `h1`
 * （模态是 top layer 里作用域的第一枚标题，指南 `dialog`）。
 *
 * **砍掉的**（本插件用不到，砍掉是为了不摊开官方整个 Modal API）：
 * - `description` / `headless` / `className` / `contentClassName` / `onKeyDownCapture` /
 *   `backdropBlur` / `shortcutModal`：本插件各确认框都是"标题 + 正文 + 两个按钮"的同一形状。
 * - **官方的多层栈**（`layers` WeakMap + `closeTopModal` / `isBehindModal`）：那是给"对话框里还能再开
 *   对话框、且宿主菜单也在抢 Escape"的场景准备的。本插件同一时刻只会有一个确认框，所以这里只保留它
 *   的**判据本身**——Escape 只在"自己就是文档里最后一个 `[role="dialog"][aria-modal="true"]`
 *   或 `[role="menu"]`"时生效（`isTopLayer`，名单与判据住 `ui/top-layer.ts`）。这一条不能省：
 *   菜单/对话框先后打开时，"谁在最上面谁收 Escape"是用户能看见的规矩。
 * - 清单码输入期间用原生 isComposing 保护输入法的 Escape。
 */
import { useLayoutEffect, useRef, type ReactElement, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { IconCloseOutlineRegular } from './icons.js'
import { isTopLayer } from './top-layer.js'

const FOCUSABLE =
  'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]'

/** 这些键一旦按下就不再是"自动焦点"，焦点环恢复正常。 */
const NAVIGATION_KEYS = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'])

/**
 * 初始焦点：显式标记优先，但**标记了却不可聚焦**（例如忙碌档置灰的取消键）时退回首个可聚焦元素。
 * 否则 `focus()` 落在禁用按钮上是空操作，框里一个焦点都没有。
 */
function initialFocusOf(element: HTMLElement): HTMLElement {
  const marked = element.querySelector<HTMLElement>('[data-modal-autofocus]')
  const usable = marked !== null && marked.matches(FOCUSABLE) ? marked : null
  return usable ?? element.querySelector<HTMLElement>(FOCUSABLE) ?? element
}

/** 自动聚焦不留环：宿主主题按 `data-dsh-automatic-focus` 抑制 outline，键盘导航或失焦即摘掉。 */
function focusWithoutRing(element: HTMLElement): void {
  const release = (): void => {
    element.removeAttribute('data-dsh-automatic-focus')
    element.removeEventListener('blur', release)
    element.removeEventListener('keydown', navigate, true)
  }
  const navigate = (event: KeyboardEvent): void => {
    if (!event.isComposing && !event.ctrlKey && !event.altKey && !event.metaKey && NAVIGATION_KEYS.has(event.key)) {
      release()
    }
  }
  element.setAttribute('data-dsh-automatic-focus', '')
  element.addEventListener('blur', release)
  element.addEventListener('keydown', navigate, true)
  element.focus()
  if (!element.matches(':focus')) release()
}

/** Escape（最上层才生效）与 Tab 环绕；关闭时把焦点还给打开它的元素。 */
function useModalLayer(dialog: RefObject<HTMLDivElement | null>, open: boolean, onClose: () => void): void {
  const close = useRef(onClose)
  useLayoutEffect(() => {
    close.current = onClose
  }, [onClose])
  useLayoutEffect(() => {
    const element = dialog.current
    if (!open || element === null) return
    const doc = element.ownerDocument
    let previous: Element | null = null
    let active = true
    const enter = () => {
      if (!active) return
      previous = doc.activeElement
      if (!element.contains(previous)) focusWithoutRing(initialFocusOf(element))
    }
    // DSH 的菜单在选中后的微任务里归还焦点。先让宿主归还，避免记住正在退场的菜单项。
    if (doc.activeElement?.closest('[role="menuitem"]')) queueMicrotask(enter)
    else enter()
    const keydown = (event: KeyboardEvent): void => {
      if (
        event.isComposing ||
        !isTopLayer(element) ||
        event.defaultPrevented ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey
      ) {
        return
      }
      if (event.key === 'Escape' && !event.shiftKey) {
        event.preventDefault()
        if (!event.repeat) close.current()
        return
      }
      if (event.key !== 'Tab') return
      // 框内的菜单自己收 Tab（它是更上层的浮层）。
      if (doc.activeElement?.closest('[role="menu"]') != null) return
      const items = [...element.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (item) => item.closest('[inert], [hidden]') === null,
      )
      const first = items[0] ?? element
      const last = items[items.length - 1] ?? element
      const atEdge = event.shiftKey ? doc.activeElement === first : doc.activeElement === last
      if (doc.activeElement === element || !element.contains(doc.activeElement) || atEdge) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      }
    }
    doc.addEventListener('keydown', keydown)
    return () => {
      active = false
      doc.removeEventListener('keydown', keydown)
      if (
        previous instanceof HTMLElement &&
        previous.isConnected &&
        !previous.closest('[aria-hidden="true"], [inert], [hidden]')
      ) {
        previous.focus()
      }
    }
  }, [dialog, open])
}

/**
 * 宿主移动端的顶栏 / 悬浮控件占住视口顶部，插件面板从它下面开始：把面板顶缘写进
 * `--dsh-session-delete-modal-top`，弹层据此避让（sheet 从面板顶缘放下，居中框的顶部留白也不压住宿主控件）；
 * 面板不在时写 0，独立渲染的弹层与旧行为一致。
 */
function usePanelTopInset(dialog: RefObject<HTMLDivElement | null>, open: boolean): void {
  useLayoutEffect(() => {
    if (!open) return
    const root = dialog.current?.parentElement
    if (root === null || root === undefined) return
    const doc = root.ownerDocument
    const update = (): void => {
      const panel = doc.querySelector<HTMLElement>('[data-dsh-session-delete="trash-panel"]')
      const top = panel === null ? 0 : Math.max(0, Math.round(panel.getBoundingClientRect().top))
      root.style.setProperty('--dsh-session-delete-modal-top', `${top}px`)
    }
    update()
    const view = doc.defaultView
    view?.addEventListener('resize', update)
    return () => {
      view?.removeEventListener('resize', update)
    }
  }, [dialog, open])
}

export interface ModalProps {
  open: boolean
  /** 应用侧关闭（蒙层点击、Escape、关闭钮都走它）。 */
  onClose: () => void
  /** 标题：同时也是对话框的可及名。 */
  title: string
  /** 关闭钮的可及名（本地化文案，由调用面给）。 */
  closeLabel: string
  /** 动作行（取消／确认）。 */
  footer?: ReactNode
  /** 忙碌中的确认框仍保留关闭钮作为焦点落点，但向辅助技术声明不可关闭。 */
  busy?: boolean
  children?: ReactNode
}

export function Modal({ open, onClose, title, closeLabel, footer, busy, children }: ModalProps): ReactElement | null {
  const dialog = useRef<HTMLDivElement>(null)
  useModalLayer(dialog, open, onClose)
  usePanelTopInset(dialog, open)
  if (!open) return null
  return createPortal(
    <div className="sd-modal-root" role="presentation">
      <div className="sd-modal-mask" aria-hidden="true" onClick={onClose} />
      <div
        ref={dialog}
        tabIndex={-1}
        className="sd-modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        aria-busy={busy || undefined}
      >
        <div className="sd-modal-content">
          <div className="sd-modal-header">
            {/* 模态主标题用 h1：它是 top layer 里作用域的第一枚标题（指南 `dialog` 的
                「level-1 heading for the main heading in modal dialogs」）。字号由类名压住，不随层级变。 */}
            <h1 className="sd-modal-title">{title}</h1>
            <button
              type="button"
              className="sd-modal-close"
              aria-label={closeLabel}
              aria-disabled={busy || undefined}
              onClick={onClose}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          </div>
          {children === undefined ? null : <div className="sd-modal-body">{children}</div>}
        </div>
        {footer === undefined ? null : <div className="sd-modal-footer">{footer}</div>}
      </div>
    </div>,
    document.body,
  )
}
