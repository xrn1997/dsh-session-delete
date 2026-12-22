/**
 * 提问目录（`question-outline.tsx`）：右侧常驻的文字目录，一条提问一项。
 * 判据只认用户可见后果与语义契约：条目文本与顺序、当前条 `aria-current`、点击交回的提问 id、
 * 补页中 `aria-busy`、保持期条目禁用而外壳仍可开合、太远的 `status` 播报、窄面板下的药丸与抽屉开合。
 */
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  OUTLINE_MIN_PANE_WIDTH,
  QuestionOutline,
  type QuestionOutlineProps,
} from '../../../../src/client/features/detail/question-outline.js'
import { zhTranslate } from '../../../../src/client/lib/copy.js'
import type { TrashDetailPromptWire } from '../../../../src/shared/wire.js'
import { pick } from '../../../support/fixture.js'

const prompts: readonly TrashDetailPromptWire[] = [
  { id: '10', at: 1_000, preview: '先看改动' },
  { id: '20', at: 2_000, preview: '再看一层' },
  { id: '30', at: 3_000, preview: '' },
]

const loaded = new Set(['10', '20'])

function renderOutline(over: Partial<QuestionOutlineProps> = {}) {
  const onJump = vi.fn()
  const props: QuestionOutlineProps = {
    prompts,
    loadedIds: loaded,
    activeId: '20',
    busyId: null,
    notice: null,
    onJump,
    paneWidth: 1_200,
    t: zhTranslate,
    ...over,
  }
  const view = render(<QuestionOutline {...props} />)
  /** 同一份 props 上换读数：模拟补页落定 / 形态切换，不重新挂载（那会重置本地开合状态）。 */
  const rerenderOutline = (next: Partial<QuestionOutlineProps> = {}): void => {
    view.rerender(<QuestionOutline {...props} {...next} />)
  }
  return { ...view, onJump, rerenderOutline }
}

const nav = (): HTMLElement => screen.getByRole('navigation', { name: zhTranslate('detail.outline.label') })
const entries = (): HTMLElement[] =>
  within(nav())
    .getAllByRole('button')
    .filter((el) => el.dataset['promptId'] !== undefined)

afterEach(() => {
  window.localStorage.clear()
})

describe('宽面板：提问目录', () => {
  it('每条提问一项，按顺序给序号与时间，未加载的标出来', () => {
    renderOutline()
    const list = entries()
    expect(list).toHaveLength(3)
    expect(list[0]).toHaveTextContent('先看改动')
    expect(list[1]).toHaveTextContent('再看一层')
    // 没有预览的那句仍占一格，写「无预览」而不是空白格
    expect(list[2]).toHaveTextContent(zhTranslate('detail.outline.noPreview'))
    // 第三句还没加载：数据钩子给样式留判据，不用类名判
    expect(list[2]).toHaveAttribute('data-loaded', 'false')
  })

  it('当前那句带 aria-current，点一条交回它的 id', () => {
    const { onJump } = renderOutline()
    const list = entries()
    expect(list[1]).toHaveAttribute('aria-current', 'true')
    expect(list[0]).not.toHaveAttribute('aria-current')
    fireEvent.click(pick(list, 2))
    expect(onJump).toHaveBeenCalledWith('30')
  })

  it('补页中那条 aria-busy，其他条照旧可点（点别的会改目标）', () => {
    const { onJump } = renderOutline({ busyId: '30' })
    const list = entries()
    expect(list[2]).toHaveAttribute('aria-busy', 'true')
    expect(list[0]).not.toHaveAttribute('aria-busy')
    fireEvent.click(pick(list, 0))
    expect(onJump).toHaveBeenCalledWith('10')
  })

  it('保持期：条目禁用，但目录仍可看、可关', () => {
    renderOutline({ disabled: true })
    const root = nav()
    expect(root).not.toHaveAttribute('inert')
    for (const entry of entries()) expect(entry).toBeDisabled()
    // 宽面板的开关固定在详情栏右上角（不在目录列里）：保持期仍可点它收起。
    expect(screen.getByRole('button', { name: zhTranslate('detail.outline.close') })).toBeEnabled()
  })

  it('太远时在目录里播报一句 status', () => {
    renderOutline({ notice: 'tooFar' })
    expect(screen.getByRole('status')).toHaveTextContent(zhTranslate('detail.outline.tooFar'))
  })

  it('没有提问就不画目录，也不留药丸', () => {
    renderOutline({ prompts: [] })
    expect(screen.queryByRole('navigation')).toBeNull()
    expect(screen.queryByRole('button', { name: zhTranslate('detail.outline.open') })).toBeNull()
  })

  it('收起后只剩药丸，再点回到目录', () => {
    renderOutline()
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.close') }))
    expect(screen.queryByRole('navigation')).toBeNull()
    const pill = screen.getByRole('button', { name: zhTranslate('detail.outline.open') })
    expect(pill).toHaveTextContent('3')
    // 开合是同一颗按钮：列头卸载后焦点仍落回它，而不是掉进 body。
    expect(pill).toHaveFocus()
    fireEvent.click(pill)
    expect(nav()).toBeInTheDocument()
  })

  it('开关是同一颗：展开与收起都在详情栏右上角，按钮节点不换', () => {
    renderOutline()
    const toggle = screen.getByRole('button', { name: zhTranslate('detail.outline.close') })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(toggle)
    expect(screen.queryByRole('navigation')).toBeNull()
    expect(screen.getByRole('button', { name: zhTranslate('detail.outline.open') })).toBe(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle)
    expect(screen.getByRole('button', { name: zhTranslate('detail.outline.close') })).toBe(toggle)
  })

  it('键盘焦点在目录里时把面板缩窄：焦点交给药丸，不掉到 body', () => {
    const view = renderOutline()
    pick(entries(), 0).focus()
    expect(pick(entries(), 0)).toHaveFocus()
    view.rerenderOutline({ paneWidth: OUTLINE_MIN_PANE_WIDTH - 1 })
    expect(screen.queryByRole('navigation')).toBeNull()
    expect(screen.getByRole('button', { name: zhTranslate('detail.outline.open') })).toHaveFocus()
  })

  it('焦点不在目录里时把面板缩窄：不抢焦点', () => {
    const view = renderOutline()
    const outside = document.createElement('button')
    document.body.append(outside)
    outside.focus()
    view.rerenderOutline({ paneWidth: OUTLINE_MIN_PANE_WIDTH - 1 })
    expect(outside).toHaveFocus()
    outside.remove()
  })

  it('键盘：目录里只有一个 Tab 停点，↑↓ 在条目间移动焦点', () => {
    renderOutline()
    const list = entries()
    expect(list.filter((el) => el.tabIndex === 0)).toHaveLength(1)
    expect(pick(list, 1).tabIndex).toBe(0)
    fireEvent.keyDown(pick(list, 1), { key: 'ArrowUp' })
    expect(pick(list, 0)).toHaveFocus()
    expect(pick(list, 0).tabIndex).toBe(0)
    expect(pick(list, 1).tabIndex).toBe(-1)
  })
})

describe('窄面板：药丸 + 抽屉', () => {
  const narrow = { paneWidth: OUTLINE_MIN_PANE_WIDTH - 1 }

  it('默认收起成药丸，点开是抽屉，Esc 关闭并交还焦点', () => {
    renderOutline(narrow)
    expect(screen.queryByRole('navigation')).toBeNull()
    const pill = screen.getByRole('button', { name: zhTranslate('detail.outline.open') })
    fireEvent.click(pill)
    const drawer = nav()
    expect(drawer).toHaveAttribute('data-variant', 'drawer')
    fireEvent.keyDown(drawer, { key: 'Escape' })
    expect(screen.queryByRole('navigation')).toBeNull()
    // 药丸是重新挂上的节点：重新取，不拿开抽屉前那一个。
    expect(screen.getByRole('button', { name: zhTranslate('detail.outline.open') })).toHaveFocus()
  })

  it('抽屉里点一条：交回 id 并收起抽屉，让正文露出来', () => {
    const { onJump } = renderOutline(narrow)
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.open') }))
    fireEvent.click(pick(entries(), 0))
    expect(onJump).toHaveBeenCalledWith('10')
    expect(screen.queryByRole('navigation')).toBeNull()
    expect(screen.getByRole('button', { name: zhTranslate('detail.outline.open') })).toHaveFocus()
  })

  it('还没加载的那条：抽屉留到补页落定再收，补页中与落地后都不是静默', () => {
    const view = renderOutline(narrow)
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.open') }))
    fireEvent.click(pick(entries(), 2))
    expect(view.onJump).toHaveBeenCalledWith('30')
    // 补页是异步的：这时抽屉已经卸掉的话，「补页中」与随后可能来的「太远」都没人看得见。
    expect(nav()).toBeInTheDocument()
    view.rerenderOutline({ busyId: '30' })
    expect(nav()).toBeInTheDocument()
    expect(pick(entries(), 2)).toHaveAttribute('aria-busy', 'true')
    // 补页落地：收起抽屉，落点露出来，焦点回药丸。
    view.rerenderOutline({ activeId: '30', busyId: null })
    expect(screen.queryByRole('navigation')).toBeNull()
    expect(screen.getByRole('button', { name: zhTranslate('detail.outline.open') })).toHaveFocus()
  })

  it('「太远」留在抽屉里读完再关，不随收起一起凭空消失', () => {
    const view = renderOutline(narrow)
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.open') }))
    fireEvent.click(pick(entries(), 2))
    view.rerenderOutline({ busyId: null, notice: 'tooFar' })
    const drawer = nav()
    expect(screen.getByRole('status')).toHaveTextContent(zhTranslate('detail.outline.tooFar'))
    fireEvent.keyDown(drawer, { key: 'Escape' })
    expect(screen.queryByRole('navigation')).toBeNull()
  })

  it('抽屉开着时拉宽再拉回来：不自动把抽屉重新盖回正文', () => {
    const view = renderOutline(narrow)
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.open') }))
    expect(nav()).toHaveAttribute('data-variant', 'drawer')
    view.rerenderOutline({ paneWidth: 1_200 })
    expect(nav()).not.toHaveAttribute('data-variant')
    view.rerenderOutline(narrow)
    expect(screen.queryByRole('navigation')).toBeNull()
    expect(screen.getByRole('button', { name: zhTranslate('detail.outline.open') })).toBeInTheDocument()
  })

  it('补页途中读者重新打开抽屉：落定时不替他把抽屉关掉', () => {
    const view = renderOutline(narrow)
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.open') }))
    fireEvent.click(pick(entries(), 2))
    // 补页途中换成宽档（抽屉形态不成立、被收起），再换回窄档：读者自己点药丸重新打开。
    view.rerenderOutline({ busyId: '30', paneWidth: 1_200 })
    view.rerenderOutline({ busyId: '30', ...narrow })
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.open') }))
    expect(nav()).toBeInTheDocument()
    // 落定后抽屉留着：刚打开它的读者，不该被上一跳的「落定后再收」替着关。
    view.rerenderOutline({ activeId: '30', busyId: null, ...narrow })
    expect(nav()).toBeInTheDocument()
  })

  it('点抽屉外面收起', () => {
    renderOutline(narrow)
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.open') }))
    fireEvent.click(screen.getByTestId('outline-backdrop'))
    expect(screen.queryByRole('navigation')).toBeNull()
  })

  it('保持期：药丸照样开抽屉看条目，焦点落关闭钮、收起后回药丸', () => {
    renderOutline({ ...narrow, disabled: true })
    const pill = screen.getByRole('button', { name: zhTranslate('detail.outline.open') })
    expect(pill).toBeEnabled()
    fireEvent.click(pill)
    const drawer = nav()
    for (const entry of entries()) expect(entry).toBeDisabled()
    const close = within(drawer).getByRole('button', { name: zhTranslate('detail.outline.close') })
    expect(close).toHaveFocus()
    fireEvent.click(close)
    expect(screen.queryByRole('navigation')).toBeNull()
    expect(screen.getByRole('button', { name: zhTranslate('detail.outline.open') })).toHaveFocus()
  })

  it('宽面板里手动收起后，药丸点开回到常驻列而不是抽屉', () => {
    renderOutline()
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.close') }))
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.open') }))
    expect(nav()).not.toHaveAttribute('data-variant')
  })
})

describe('开合状态', () => {
  it('localStorage 写不进去时：同一页面内重挂仍记得收起', () => {
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError')
    })
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError')
    })
    try {
      const first = renderOutline()
      fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.close') }))
      first.unmount()
      // 宿主 webview 的 origin 是不透明 null：存储读写都抛，内存兜底要让重挂出来的目录仍是收起的。
      renderOutline()
      expect(screen.queryByRole('navigation')).toBeNull()
      expect(screen.getByRole('button', { name: zhTranslate('detail.outline.open') })).toBeInTheDocument()
    } finally {
      get.mockRestore()
      set.mockRestore()
    }
  })
})

describe('提问目录 · 最近一次提问', () => {
  it('窄抽屉目录头部提供「跳到最后一次提问」，保持期禁用，可点后交回最后一条 id', () => {
    const { onJump, rerenderOutline } = renderOutline({ paneWidth: 500, disabled: true })
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.open') }))
    expect(screen.getByRole('button', { name: zhTranslate('detail.outline.jumpLatest') })).toBeDisabled()
    rerenderOutline({ paneWidth: 500, disabled: false, loadedIds: new Set(['10', '20', '30']) })
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.jumpLatest') }))
    expect(onJump).toHaveBeenCalledWith('30')
  })

  it('宽面板框内不与右侧浮开关抢位置：独立宽列头不放同名按钮，入口在详情标题区', () => {
    renderOutline()
    expect(screen.queryByRole('button', { name: zhTranslate('detail.outline.jumpLatest') })).toBeNull()
  })

  it('窄面板抽屉头部同样可用，已加载的最后一条点击后收起抽屉', () => {
    const { onJump } = renderOutline({
      paneWidth: 500,
      loadedIds: new Set(['10', '20', '30']),
    })
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.open') }))
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.jumpLatest') }))
    expect(onJump).toHaveBeenCalledWith('30')
    expect(screen.queryByRole('navigation')).toBeNull()
  })
})
