import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PopupMenu } from '../../../src/client/ui/PopupMenu.js'

function domRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  }
}

describe('PopupMenu · Portal 定位', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('按锚点定位；下方放不下时翻到上方并跟着滚动重算', () => {
    vi.stubGlobal('innerWidth', 1024)
    vi.stubGlobal('innerHeight', 600)
    let anchorBox = { left: 100, top: 100, width: 80, height: 30 }
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('sd-menu-anchor')) {
        return domRect(anchorBox.left, anchorBox.top, anchorBox.width, anchorBox.height)
      }
      if (this.classList.contains('sd-menu')) return domRect(0, 0, 170, 120)
      return domRect(0, 0, 0, 0)
    })
    render(
      <PopupMenu
        menuLabel="排序"
        options={[{ value: 'a', label: '按项目', selected: true, onSelect: () => undefined }]}
      >
        触发
      </PopupMenu>,
    )

    fireEvent.click(screen.getByRole('button', { name: '触发' }))
    const menu = screen.getByRole('menu')
    expect(menu.parentElement).toBe(document.body)
    expect(menu.style.visibility).toBe('visible')
    expect(menu.style.left).toBe('100px')
    expect(menu.style.top).toBe('134px')

    anchorBox = { left: 100, top: 500, width: 80, height: 30 }
    fireEvent.scroll(window)
    expect(menu.style.top).toBe('376px')
  })

  it('方向键只移动一格：Portal 菜单的事件不再冒泡到锚点重复处理', () => {
    render(
      <PopupMenu
        menuLabel="排序"
        options={[
          { value: 'a', label: '按项目', selected: true, onSelect: () => undefined },
          { value: 'b', label: '按时间', selected: false, onSelect: () => undefined },
        ]}
      >
        触发
      </PopupMenu>,
    )
    fireEvent.click(screen.getByRole('button', { name: '触发' }))
    const items = screen.getAllByRole('menuitemradio')
    expect(document.activeElement).toBe(items[0])
    fireEvent.keyDown(items[0] as HTMLElement, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[1])
  })

  it('无 selected 的命令项渲染为 menuitem 且 disabled 变真时自动收起已展开菜单', () => {
    const onSelect = vi.fn()
    const { rerender } = render(
      <PopupMenu
        menuLabel="导出"
        options={[
          { value: 'dialogue', label: '仅对话', onSelect },
          { value: 'full', label: '完整记录', onSelect },
        ]}
      >
        导出 Markdown
      </PopupMenu>,
    )
    fireEvent.click(screen.getByRole('button', { name: '导出 Markdown' }))
    const items = screen.getAllByRole('menuitem')
    expect(items).toHaveLength(2)
    expect(items[0]).not.toHaveAttribute('aria-checked')
    expect(document.activeElement).toBe(items[0])

    rerender(
      <PopupMenu
        menuLabel="导出"
        disabled
        options={[
          { value: 'dialogue', label: '仅对话', onSelect },
          { value: 'full', label: '完整记录', onSelect },
        ]}
      >
        导出 Markdown
      </PopupMenu>,
    )
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('busy 软禁用：触发钮保留可聚焦且不展开菜单，回归可操作后仍能打开', () => {
    const view = (busy: boolean) => (
      <PopupMenu
        menuLabel="导出"
        busy={busy}
        options={[{ value: 'dialogue', label: '仅对话', onSelect: () => undefined }]}
      >
        导出 Markdown
      </PopupMenu>
    )
    const { rerender } = render(view(true))
    const trigger = screen.getByRole('button', { name: '导出 Markdown' })
    expect(trigger).toHaveAttribute('aria-disabled', 'true')
    expect(trigger).not.toBeDisabled()
    trigger.focus()
    fireEvent.click(trigger)
    expect(screen.queryByRole('menu')).toBeNull()

    rerender(view(false))
    expect(trigger).not.toHaveAttribute('aria-disabled')
    fireEvent.click(trigger)
    expect(screen.getByRole('menu')).toBeInTheDocument()
  })
})
