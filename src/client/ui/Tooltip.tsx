/**
 * `Tooltip`（**照抄** `@deepseek-ai/dsh-client-ui-primitives@0.2.0-rc.2` 的 Tooltip，出处与三条改写
 * 规则见 `ui.css` 头注）：把提示挂在锚点元素上，hover / 键盘 focus 才出。
 *
 * **保留下来的行为**：`side` 三个方位的定位（`right` 取锚点右缘再让出 10px，`bottom`/`top` 居中并按
 * `gap` 让位）、视口边界收口（`edgeMargin=12`、`bottom`/`top` 装不下就翻面）、等 `ResizeObserver`
 * 量到气泡尺寸再显示（所以不会先闪一个错位的框）、指针交互之后的 focus 不弹（见 `styles.ts` 的
 * `isPointerModality`）、`portal` 时挂到 `document.body`（宿主菜单有裁剪与层叠上下文，锚点在菜单里
 * 时必须 portal，否则气泡被裁掉）。
 *
 * **砍掉的**：`shortcutKeys`（检索键帽由输入框显示）、`openOnClick`/`pinned` 与随之而来的
 * `useDismissOnOutsidePointer`、`TooltipSuppression`（那是给 HoverCard 预览用的互相压制）、`delayMs`/`focusDelayMs`/`maxWidth`
 * （本插件唯一一处用的是零延迟默认值）。**没有砍掉 `side`/`gap`**：定位数学是三行分支，
 * 留着才与官方同形。可见期间挂 `aria-describedby`、Escape 收起并跟随滚动重算位置。
 *
 * **与官方的一处差异**：官方把锚点自己的 `ref` 与它的 `ref` 合并后一起挂；这里 `cloneElement`
 * 会直接覆写 `children` 的 `ref`，因此要求锚点**不带自己的 ref**（现有调用点为 `<span>` 与 `<button>`，
 * 均未自带 `ref`）。以后若需传 `ref` 给锚点，再补 ref 合并。
 */
import {
  Fragment,
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from 'react'
import { createPortal } from 'react-dom'
import { clampInline, fitBlock } from './anchor-fit.js'
import { isPointerModality } from './styles.js'

export type TooltipSide = 'right' | 'bottom' | 'top'

export interface TooltipProps {
  /** 气泡文案；空串不显示文字（官方支持"只显示快捷键"的那种用法，本插件不用）。 */
  label: string
  /** 相对锚点的方位；缺省 `right`。 */
  side?: TooltipSide
  /** `bottom`/`top` 时锚点到气泡的距离（像素，缺省 8）；`right` 不用它。 */
  gap?: number
  /** 为真时不出气泡；锚点渲染完全不变（不会因为切换而重挂，进而打断它自己的 CSS 过渡）。 */
  disabled?: boolean
  /** 把气泡挂到 `document.body` 下（锚点在被裁剪的容器里时必须开）。 */
  portal?: boolean
  /** 单一锚点元素。 */
  children: ReactElement
}

interface AnchorRect {
  x: number
  top: number
  bottom: number
}

export function Tooltip({
  label,
  side = 'right',
  gap = 8,
  disabled = false,
  portal = false,
  children,
}: TooltipProps): ReactElement {
  const anchor = useRef<HTMLElement | null>(null)
  const bubble = useRef<HTMLSpanElement | null>(null)
  const tooltipId = useId()
  const [rect, setRect] = useState<AnchorRect | null>(null)
  const visible = rect !== null && !disabled

  useEffect(() => {
    const element = bubble.current
    if (rect === null || !visible || element === null) return
    const EDGE_MARGIN = 12
    let size: { inlineSize: number; blockSize: number } | undefined
    const fit = (): void => {
      if (size === undefined) return
      const { inlineSize: width, blockSize: height } = size
      let placement: TooltipSide = side
      if (side === 'right') {
        // 右向贴锚点右缘（`show` 里已经让出 10px），但仍做视口横向夹边，避免右缘被裁切。
        const left = Math.max(EDGE_MARGIN, Math.min(rect.x, window.innerWidth - EDGE_MARGIN - width))
        element.style.left = `${left}px`
        element.style.top = `${(rect.top + rect.bottom) / 2}px`
      } else {
        // 上下两向的翻转与夹边收进 `anchor-fit.ts`（拖放胶囊共用同一份数学）。
        const block = fitBlock({
          anchorTop: rect.top,
          anchorBottom: rect.bottom,
          blockSize: height,
          preferred: side,
          gap,
          edgeMargin: EDGE_MARGIN,
          viewportBlockSize: window.innerHeight,
        })
        placement = block.placement
        element.style.left = `${clampInline(rect.x, width, EDGE_MARGIN, window.innerWidth) + width / 2}px`
        element.style.top = `${block.boundary}px`
      }
      element.dataset.side = placement
      element.style.visibility = 'visible'
    }
    const observer = new ResizeObserver((entries) => {
      // 旧版 WebView / polyfill 可能省略 `borderBoxSize` 或返回空数组，统一回退到 `getBoundingClientRect()`。
      const rawBorder = (entries[0] as { readonly borderBoxSize?: readonly ResizeObserverSize[] } | undefined)
        ?.borderBoxSize
      const border = rawBorder !== undefined && rawBorder.length > 0 ? rawBorder[0] : undefined
      if (border !== undefined) {
        size = border
      } else {
        const box = element.getBoundingClientRect()
        size = { inlineSize: box.width, blockSize: box.height }
      }
      fit()
    })
    observer.observe(element, { box: 'border-box' })
    window.addEventListener('resize', fit)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', fit)
    }
  }, [gap, rect, side, visible])

  const show = useCallback((): void => {
    const element = anchor.current
    /* v8 ignore next -- 事件是在克隆出来的锚点上冒泡上来的，触发时 ref 必已挂上 */
    if (element === null) return
    const box = element.getBoundingClientRect()
    setRect({
      x: side === 'right' ? box.right + 10 : box.left + box.width / 2,
      top: box.top,
      bottom: box.bottom,
    })
  }, [side])

  const withdraw = useCallback((): void => {
    setRect(null)
  }, [])

  /** 稳定回调 ref：每渲染新建函数会让 React 反复旧 ref(null) → 新 ref(node)，锚点每次重渲都解绑重挂。 */
  const setAnchor = useCallback((element: HTMLElement | null): void => {
    anchor.current = element
  }, [])

  // 可见期间页面 / 容器滚动会让锚点移位：跟着重算，别把气泡留在旧位置。
  useEffect(() => {
    if (!visible) return
    const onScroll = (): void => {
      show()
    }
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [visible, show])

  useEffect(() => {
    if (disabled) setRect(null)
  }, [disabled])

  /** 锚点自己带的处理器要照常跑（我们只加不减）——官方也是先 `children.props.onX?.(e)` 再接管。 */
  const inner = children.props as {
    onMouseEnter?: (event: ReactMouseEvent) => void
    onMouseLeave?: (event: ReactMouseEvent) => void
    onClick?: (event: ReactMouseEvent) => void
    onFocus?: (event: ReactFocusEvent) => void
    onBlur?: (event: ReactFocusEvent) => void
    onKeyDown?: (event: ReactKeyboardEvent) => void
  }

  /**
   * 克隆锚点时追加的 props。`ref` 在 React 19 里是**普通 prop**：cloneElement 把它原样写进
   * `element.props`（`react.development.js` 的 cloneElement 只跳过 `key` / `__self` / `__source`），
   * 类型面却把它从 `Partial<unknown> & Attributes` 拿掉了。先落成具名变量（而不是对象字面量），
   * 绕开「多余属性」检查；行为与两代一致。注意 `cloneElement` 会直接覆写锚点自带的 `ref`
   * （要求锚点不自带 `ref`，见头注）。
   */
  const anchorProps = {
    ref: setAnchor,
    ...(visible ? { 'aria-describedby': tooltipId } : {}),
    onMouseEnter: (event: ReactMouseEvent) => {
      inner.onMouseEnter?.(event)
      if (!disabled) show()
    },
    onMouseLeave: (event: ReactMouseEvent) => {
      inner.onMouseLeave?.(event)
      withdraw()
    },
    onClick: (event: ReactMouseEvent) => {
      inner.onClick?.(event)
      withdraw()
    },
    onFocus: (event: ReactFocusEvent) => {
      inner.onFocus?.(event)
      // 指针交互（点一下菜单行）之后紧接着到来的 focus 不该把提示顶出来。
      if (isPointerModality()) return
      if (!disabled) show()
    },
    onBlur: (event: ReactFocusEvent) => {
      inner.onBlur?.(event)
      withdraw()
    },
    onKeyDown: (event: ReactKeyboardEvent) => {
      inner.onKeyDown?.(event)
      // WCAG 1.4.13：悬停 / 聚焦出现的内容必须可被 Escape 关掉。
      if (event.key === 'Escape') withdraw()
    },
  }

  const anchorElement = cloneElement(children, anchorProps)

  const content = visible ? (
    <span
      ref={bubble}
      id={tooltipId}
      className="sd-tooltip-bubble"
      data-side={side}
      data-portal={portal ? 'true' : undefined}
      style={{ left: rect.x, top: rect.top, visibility: 'hidden' }}
      role="tooltip"
    >
      {label === '' ? null : <span className="sd-tooltip-label">{label}</span>}
    </span>
  ) : null

  return (
    <Fragment>
      {anchorElement}
      {content === null ? null : portal ? createPortal(content, document.body) : content}
    </Fragment>
  )
}
