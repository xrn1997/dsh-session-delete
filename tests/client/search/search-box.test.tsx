// 检索框（`src/client/search/search-box.tsx`）的 DOM 契约（为什么留 `type="search"`、为什么带 `.sd-search-input`
// ——判据住那边文件头）按**真元素**钉，不拿文件字符串断：文件头注释里也写着 `type="search"`，类名搬到
// 外层 `<span>` 上字符串照样在，断字面值会被注释与邻居元素骗过。所以渲染组件、按角色取框。
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SearchBox, type SearchInputRef } from '../../../src/client/search/search-box.js'
import { must } from '../../support/fixture.js'
import { zhTranslate } from '../../../src/client/core/copy.js'
import { SEARCH_QUERY_MAX } from '../../../src/shared/wire.js'

function renderBox(query = '', onQuery: (next: string) => void = () => undefined): {
  inputRef: SearchInputRef
  container: HTMLElement
} {
  const inputRef: SearchInputRef = { current: null }
  const view = render(<SearchBox query={query} onQuery={onQuery} inputRef={inputRef} t={zhTranslate} />)
  return { inputRef, container: view.container }
}

describe('SearchBox', () => {
  it('输入框是 type="search" 且带 .sd-search-input（收原生清除钮认的那颗类名）', () => {
    const { inputRef } = renderBox()
    const input = screen.getByRole('searchbox')
    expect(input).toHaveAttribute('type', 'search')
    expect(input).toHaveClass('sd-search-input')
    // ref 交给面板（`⌘K` 聚焦它）：指向的必须是同一个真节点。
    expect(inputRef.current).toBe(input)
  })

  it('maxLength 收住检索词上限（与请求面同一常量，长文粘贴不落到服务端 400）', () => {
    renderBox()
    expect(screen.getByRole('searchbox')).toHaveAttribute('maxLength', String(SEARCH_QUERY_MAX))
  })

  it('清除入口只有一颗：有词时是这里那颗，且点它清空', () => {
    const onQuery = vi.fn()
    renderBox('附件', onQuery)
    // 原生那颗由 CSS 收掉（它本来就不进 DOM，`getByRole` 也看不见）；这里断言我们只画了这一颗，
    // `getByRole` 自带「恰好一颗」判据——误画出第二颗会直接抛。
    const clear = screen.getByRole('button')
    expect(clear).toHaveAccessibleName(zhTranslate('search.clear'))
    fireEvent.click(clear)
    expect(onQuery).toHaveBeenCalledWith('')
  })

  it('检索框吃行内余量（不吃会把余量留给空位）', () => {
    const { container } = renderBox()
    const box = must(container.querySelector<HTMLElement>('[data-dsh-session-delete="search-box"]'), '检索框外壳')
    expect(box.style.flex).toBe('1 1 240px')
  })

  it('空串时不出清除钮（清单上方不给一颗空按钮占位）', () => {
    renderBox('')
    expect(screen.queryAllByRole('button')).toHaveLength(0)
  })

  it('按 Escape 会 preventDefault（防窄档下钻时被 document 级返回监听吃掉）并处理清空/失焦', () => {
    const onQuery = vi.fn()
    renderBox('附件', onQuery)
    const input = screen.getByRole('searchbox')
    const clearEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    input.dispatchEvent(clearEvent)
    expect(clearEvent.defaultPrevented).toBe(true)
    expect(onQuery).toHaveBeenCalledWith('')

    const { container } = render(<SearchBox query="" onQuery={onQuery} inputRef={{ current: null }} t={zhTranslate} />)
    const emptyInput = container.querySelector('input')
    if (emptyInput === null) throw new Error('夹具脱节：应当有 input')
    emptyInput.focus()
    expect(document.activeElement).toBe(emptyInput)
    const blurEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    emptyInput.dispatchEvent(blurEvent)
    expect(blurEvent.defaultPrevented).toBe(true)
    expect(document.activeElement).not.toBe(emptyInput)
  })
})