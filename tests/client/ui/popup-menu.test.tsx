import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PopupMenu } from '../../../src/client/ui/PopupMenu.js'

describe('PopupMenu', () => {
  it('展开后聚焦当前项，方向键只移动一格，Esc 归还焦点且不改变选择', () => {
    const onSelect = vi.fn()
    render(
      <PopupMenu
        menuLabel="排序"
        options={[
          { value: 'a', label: '按项目', selected: false, onSelect },
          { value: 'b', label: '按时间', selected: true, onSelect },
          { value: 'c', label: '按标题', selected: false, onSelect },
        ]}
      >
        选择排序
      </PopupMenu>,
    )
    const trigger = screen.getByRole('button', { name: '选择排序' })
    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const current = screen.getByRole('menuitemradio', { name: '按时间', checked: true })
    const next = screen.getByRole('menuitemradio', { name: '按标题', checked: false })
    expect(current).toHaveFocus()
    fireEvent.keyDown(current, { key: 'ArrowDown' })
    expect(next).toHaveFocus()
    fireEvent.keyDown(next, { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: '排序' })).toBeNull()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveFocus()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('导出命令没有选中态，停用入口自动收起菜单且不执行命令', () => {
    const onSelect = vi.fn()
    const view = (disabled: boolean) => (
      <PopupMenu
        menuLabel="导出"
        disabled={disabled}
        options={[
          { value: 'dialogue', label: '仅对话', onSelect },
          { value: 'full', label: '完整记录', onSelect },
        ]}
      >
        导出 Markdown
      </PopupMenu>
    )
    const { rerender } = render(view(false))
    fireEvent.click(screen.getByRole('button', { name: '导出 Markdown' }))
    const dialogue = screen.getByRole('menuitem', { name: '仅对话' })
    expect(dialogue).toHaveFocus()
    expect(dialogue).not.toHaveAttribute('aria-checked')
    expect(screen.getByRole('menuitem', { name: '完整记录' })).not.toHaveAttribute('aria-checked')

    rerender(view(true))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(onSelect).not.toHaveBeenCalled()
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
