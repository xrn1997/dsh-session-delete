/**
 * 轻量下拉菜单（排序与对话显示模式共用）：触发钮 + `role="menu"` 选项列表。
 * 选中项带 `menuitemradio` / `aria-checked`；Escape 或点外面收起，焦点回到触发钮。
 */
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react'
import { IconCheckOutlineRegular } from './icons.js'

export interface PopupMenuOption {
  readonly value: string
  readonly label: string
  readonly selected: boolean
  readonly onSelect: () => void
}

export interface PopupMenuProps {
  readonly menuLabel: string
  readonly options: readonly PopupMenuOption[]
  readonly className?: string | undefined
  readonly ariaLabel?: string | undefined
  readonly title?: string | undefined
  readonly disabled?: boolean | undefined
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

  useEffect(() => {
    if (!open) return
    const item =
      menu.current?.querySelector<HTMLElement>('[aria-checked="true"]') ??
      menu.current?.querySelector<HTMLElement>('[role="menuitemradio"]')
    item?.focus()
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && anchor.current?.contains(event.target) === true) return
      close(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [open, close])

  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>): void => {
    if (!open) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
    const items = [...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [])]
    if (items.length === 0) return
    event.preventDefault()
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
        if (next instanceof Node && anchor.current?.contains(next) === true) return
        setOpen(false)
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={className}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={ariaLabel}
        title={title}
        disabled={disabled}
        onClick={() => {
          setOpen((current) => !current)
        }}
      >
        {children}
      </button>
      {open ? (
        <div
          ref={menu}
          id={menuId}
          className={`sd-menu${align === 'end' ? ' sd-menu-end' : ''}`}
          role="menu"
          aria-label={menuLabel}
        >
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              role="menuitemradio"
              aria-checked={option.selected}
              className="sd-menu-item"
              onClick={() => {
                option.onSelect()
                close(true)
              }}
            >
              <span className="sd-menu-item-label">{option.label}</span>
              {option.selected ? <IconCheckOutlineRegular size={15} /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </span>
  )
}
