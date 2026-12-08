// 视图开关（`src/client/panel/view-switches.tsx`）：两档工具行唯一的实现——图标钮、tooltip、状态字形。
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SortSwitch, ViewSwitches } from '../../../src/client/panel/view-switches.js'
import { zhTranslate as t } from '../../../src/client/core/copy.js'
import { must } from '../../support/fixture.js'

const renderSwitches = (over: Partial<Parameters<typeof ViewSwitches>[0]> = {}) => {
  const props = {
    allCollapsed: false, selectMode: false, collapseDisabled: false, selectDisabled: false,
    onToggleAll: vi.fn(), onToggleSelect: vi.fn(), t, ...over,
  }
  const view = render(<ViewSwitches {...props} />)
  return { ...props, ...view }
}

describe('ViewSwitches', () => {
  it('两颗图标钮：可及名与按下态', () => {
    renderSwitches()
    const buttons = screen.getAllByRole('button')
    const collapse = must(buttons[0], '折叠钮')
    const select = must(buttons[1], '多选钮')
    expect(collapse).toHaveAccessibleName('全部折叠')
    expect(collapse).not.toHaveAttribute('aria-pressed')
    expect(select).toHaveAccessibleName('多选')
    expect(select).toHaveAttribute('aria-pressed', 'false')
    // 图标钮没有可见文字：文案只在 tooltip / 可及名里
    expect(collapse.textContent).toBe('')
    expect(select.textContent).toBe('')
  })

  it('点击分别转发', () => {
    const { onToggleAll, onToggleSelect } = renderSwitches()
    fireEvent.click(screen.getByRole('button', { name: '全部折叠' }))
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    expect(onToggleAll).toHaveBeenCalledTimes(1)
    expect(onToggleSelect).toHaveBeenCalledTimes(1)
  })

  it('折叠后换闭盒与「全部展开」；部分折叠仍是开盖 +「全部折叠」', () => {
    const open = renderSwitches({ allCollapsed: false })
    expect(screen.getByRole('button', { name: '全部折叠' }).innerHTML).toContain('M4.7666 1.90137')
    open.unmount()
    const closed = renderSwitches({ allCollapsed: true })
    const button = screen.getByRole('button', { name: '全部展开' })
    expect(button.innerHTML).toContain('M1.50439 3.11059')
    closed.unmount()
  })

  it('多选态：换框+叉、名换「退出多选」、aria-pressed 为真', () => {
    renderSwitches({ selectMode: true })
    const select = screen.getByRole('button', { name: '退出多选' })
    expect(select).toHaveAttribute('aria-pressed', 'true')
    expect(select.innerHTML).toContain('M10.4 5.6 5.6 10.4')
  })

  it('图标钮钉行尾、且是容器的直接子元素（不多一层包裹）', () => {
    const { container } = renderSwitches()
    const buttons = screen.getAllByRole('button')
    const collapse = must(buttons[0], '折叠钮')
    const select = must(buttons[1], '多选钮')
    expect(collapse.style.marginLeft).toBe('auto')
    expect(collapse.parentElement).toBe(container)
    expect(select.parentElement).toBe(container)
  })

  it('键盘 focus 出 tooltip，文案与可及名同句', async () => {
    renderSwitches()
    fireEvent.focus(screen.getByRole('button', { name: '全部折叠' }))
    // 气泡在 jsdom 的 ResizeObserver 替身下「量不到尺寸 ⇒ 保持 visibility: hidden」，
    // 所以按 role 取不到（不可及）；仓库既有 Tooltip 用例同款：按文字取（`batch-select.test.tsx`）。
    const bubble = await screen.findByText('全部折叠')
    expect(bubble).toHaveClass('sd-tooltip-label')
    expect(bubble.closest('.sd-tooltip-bubble')).not.toBeNull()
  })

  it('折叠钮的禁用态透传', () => {
    renderSwitches({ collapseDisabled: true })
    expect(screen.getByRole('button', { name: '全部折叠' })).toBeDisabled()
    // 已经进来的多选永远能退出：多选钮不跟着禁用
    expect(screen.getByRole('button', { name: '多选' })).toBeEnabled()
  })

  it('空清单不可进多选：多选钮按 selectDisabled 禁用', () => {
    renderSwitches({ selectDisabled: true })
    expect(screen.getByRole('button', { name: '多选' })).toBeDisabled()
  })
})

describe('SortSwitch', () => {
  it('三态字形跟当前方式（文件夹 / 下箭头 / 上箭头），可及名与点击跟下一步动作', () => {
    const onCycle = vi.fn()
    const folder = render(<SortSwitch mode="folder" onCycle={onCycle} t={t} />)
    const folderButton = screen.getByRole('button', { name: '按时间倒序' })
    expect(folderButton.innerHTML).toContain('M2 4H10.5')
    expect(folderButton.innerHTML).toContain('M9.5 6.3H11.3L12.2 5.4H14.5V11.5H9.5V6.3Z')
    fireEvent.click(folderButton)
    expect(onCycle).toHaveBeenCalledTimes(1)
    folder.unmount()

    const desc = render(<SortSwitch mode="time-desc" onCycle={onCycle} t={t} />)
    const descButton = screen.getByRole('button', { name: '按时间正序' })
    expect(descButton.innerHTML).toContain('M9.5 10L12 12.5L14.5 10')
    desc.unmount()

    const asc = render(<SortSwitch mode="time-asc" onCycle={onCycle} t={t} />)
    const ascButton = screen.getByRole('button', { name: '按文件夹排序' })
    expect(ascButton.innerHTML).toContain('M9.5 6L12 3.5L14.5 6')
    asc.unmount()
  })
})
