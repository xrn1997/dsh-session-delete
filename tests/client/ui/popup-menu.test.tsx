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
})
