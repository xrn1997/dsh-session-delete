/**
 * 排序与显示模式是互斥选项，导出是一次性命令。两者共用定位和键盘导航。
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { clampInline, fitBlock } from './anchor-fit.js'
import { IconCheckOutlineRegular } from './icons.js'

export interface PopupMenuOption {
  readonly value: string
  readonly label: string
  /** 只为有选中状态的选项传值。 */
  readonly selected?: boolean
  readonly icon?: ReactNode
  readonly onSelect: () => void
}

export interface PopupMenuProps {
  readonly menuLabel: string
  readonly options: readonly PopupMenuOption[]
  readonly className?: string | undefined
  readonly ariaLabel?: string | undefined
  readonly title?: string | undefined
  readonly disabled?: boolean | undefined
  /** 软禁用：触发钮仍可聚焦（在飞动作保住键盘焦点），但不响应菜单展开。 */
  readonly busy?: boolean | undefined
  readonly align?: 'start' | 'end' | undefined
  readonly children: ReactNode
}

export function PopupMenu({
  menuLabel,
  options,
  className,
  ariaLabel,
  title,
  disabled = false,
  busy = false,
  align = 'start',
  children,
}: PopupMenuProps): ReactElement {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLSpanElement | null>(null)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const menu = useRef<HTMLDivElement | null>(null)
  const menuId = useId()
  const close = useCallback((refocus: boolean): void => {
    setOpen(false)
    if (refocus) trigger.current?.focus()
  }, [])
  const inactive = disabled || busy
  const menuOpen = open && !inactive

  useEffect(() => {
    if (inactive) setOpen(false)
  }, [inactive])

  useEffect(() => {
    if (!menuOpen) return
    const item =
      menu.current?.querySelector<HTMLElement>('[aria-checked="true"]') ??
      menu.current?.querySelector<HTMLElement>('button')
    item?.focus()
    const onPointerDown = (event: PointerEvent): void => {
      if (
        event.target instanceof Node &&
        (anchor.current?.contains(event.target) === true || menu.current?.contains(event.target) === true)
      )
        return
      close(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [menuOpen, close])

  // Portal 到 body 后按锚点定位并夹进视口（下方放不下就翻到上方）；量完再显形，避免先闪一帧错位。
  // 菜单打开期间滚动 / 缩放页面也要跟着锚点重算，别把它留在旧位置。
  useLayoutEffect(() => {
    if (!menuOpen) return
    const menuEl = menu.current
    const anchorEl = anchor.current
    if (menuEl === null || anchorEl === null) return
    const EDGE = 8
    const place = (): void => {
      const rect = anchorEl.getBoundingClientRect()
      const box = menuEl.getBoundingClientRect()
      const width = box.width
      const height = box.height
      const fit = fitBlock({
        anchorTop: rect.top,
        anchorBottom: rect.bottom,
        blockSize: height,
        preferred: 'bottom',
        gap: 4,
        edgeMargin: EDGE,
        viewportBlockSize: window.innerHeight,
      })
      const centerX = align === 'end' ? rect.right - width / 2 : rect.left + width / 2
      menuEl.style.left = `${clampInline(centerX, width, EDGE, window.innerWidth)}px`
      // `fit.boundary` 在翻到上方时是菜单底缘（与 Tooltip 同口径），换成 top 要减去自身高度。
      menuEl.style.top = `${fit.placement === 'top' ? fit.boundary - height : fit.boundary}px`
      menuEl.style.visibility = 'visible'
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [menuOpen, align])

  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement | HTMLDivElement>): void => {
    if (!menuOpen) return
    if ((event.nativeEvent as { isComposing?: boolean }).isComposing === true) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
    const items = [...(menu.current?.querySelectorAll<HTMLElement>('button') ?? [])]
    if (items.length === 0) return
    event.preventDefault()
    // Portal 的事件仍沿 React 树冒泡到锚点 span：收住已处理的键，否则方向键会被两处各移动一格。
    event.stopPropagation()
    const current = items.findIndex((item) => item === document.activeElement)
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : event.key === 'ArrowDown'
            ? current < 0
              ? 0
              : (current + 1) % items.length
            : current < 0
              ? items.length - 1
              : (current - 1 + items.length) % items.length
    items[next]?.focus()
  }

  return (
    <span
      ref={anchor}
      className="sd-menu-anchor"
      onKeyDown={onKeyDown}
      onBlur={(event) => {
        const next = event.relatedTarget
        if (next === null) return
        if (next instanceof Node && (anchor.current?.contains(next) === true || menu.current?.contains(next) === true))
          return
        setOpen(false)
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={className}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
        aria-label={ariaLabel}
        title={title}
        disabled={disabled}
        aria-disabled={busy || undefined}
        aria-busy={busy || undefined}
        onClick={() => {
          if (inactive) return
          setOpen((current) => !current)
        }}
      >
        {children}
      </button>
      {menuOpen
        ? createPortal(
            <div
              ref={menu}
              id={menuId}
              className={`sd-menu${align === 'end' ? ' sd-menu-end' : ''}`}
              role="menu"
              aria-label={menuLabel}
              onKeyDown={onKeyDown}
              style={{ position: 'fixed', top: 0, left: 0, right: 'auto', visibility: 'hidden' }}
            >
              {options.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  role={option.selected === undefined ? 'menuitem' : 'menuitemradio'}
                  aria-checked={option.selected}
                  className="sd-menu-item"
                  onClick={() => {
                    option.onSelect()
                    close(true)
                  }}
                >
                  {option.icon}
                  <span className="sd-menu-item-label">{option.label}</span>
                  {option.selected ? <IconCheckOutlineRegular size={15} /> : null}
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </span>
  )
}
