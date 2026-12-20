// 模式内整行点击守卫（2026-11-25 起带 Shift+点范围勾选）：普通 click 切换单条、
// Shift+click 将整段对齐到锚点勾选态、双击的第二下（detail>1）不翻转。
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { orderPicksVisually, useSelectionRowClickGuard } from '../../../../src/client/features/batch/batch-pick.js'
import {
  enterSelection,
  getPicks,
  togglePick,
  useSkippedLiveNotice,
} from '../../../../src/client/state/batch-selection-store.js'
import { registerHostRowInfo, updateHostRowInfo } from '../../../../src/client/state/host-rows.js'

const ids = (): string[] => getPicks().map((item) => item.sessionId)

/** 每条会话行一个 `data-row-key="session:…"` 的 div；查不到就地报错（不许静默空跑）。 */
function mountRows(keys: readonly string[]): (key: string) => HTMLElement {
  const rows = new Map<string, HTMLElement>()
  for (const key of keys) {
    const row = document.createElement('div')
    row.setAttribute('data-row-key', `session:${key}`)
    document.body.append(row)
    rows.set(key, row)
  }
  return (key) => {
    const row = rows.get(key)
    if (row === undefined) throw new Error(`没有行 ${key}`)
    return row
  }
}

function clickRow(row: HTMLElement, init: MouseEventInit = {}): void {
  row.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, ...init }))
}

describe('行点击守卫的 Shift+点范围勾选', () => {
  let rowAt: (key: string) => HTMLElement

  beforeEach(() => {
    enterSelection()
    renderHook(() => {
      useSelectionRowClickGuard()
    })
    for (const key of ['a', 'b', 'c', 'd']) registerHostRowInfo(key, { title: key.toUpperCase(), live: false })
    rowAt = mountRows(['a', 'b', 'c', 'd'])
  })

  afterEach(() => {
    document.body.replaceChildren()
  })

  it('Shift+click 勾上锚点到目标整段', () => {
    clickRow(rowAt('a'))
    clickRow(rowAt('c'), { shiftKey: true })
    expect(ids()).toEqual(['a', 'b', 'c'])
  })

  it('普通 click 仍是切换单条', () => {
    clickRow(rowAt('a'))
    expect(ids()).toEqual(['a'])
    clickRow(rowAt('a'))
    expect(ids()).toEqual([])
  })

  it('双击的第二下（detail>1）不翻转，Shift 也一样', () => {
    clickRow(rowAt('a'))
    clickRow(rowAt('c'), { shiftKey: true, detail: 2 })
    expect(ids()).toEqual(['a'])
  })

  it('Ctrl+click 等价普通切换单条', () => {
    clickRow(rowAt('a'))
    clickRow(rowAt('c'), { ctrlKey: true })
    expect(ids()).toEqual(['a', 'c'])
    clickRow(rowAt('a'), { ctrlKey: true })
    expect(ids()).toEqual(['c'])
  })

  it('Shift+mousedown 阻止默认选字行为，普通 mousedown 不拦', () => {
    const plainDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    rowAt('a').dispatchEvent(plainDown)
    expect(plainDown.defaultPrevented).toBe(false)

    const shiftDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, shiftKey: true })
    rowAt('a').dispatchEvent(shiftDown)
    expect(shiftDown.defaultPrevented).toBe(true)
  })
})

describe('rangePick 的 DOM 视觉序与锚点', () => {
  afterEach(() => {
    document.body.replaceChildren()
  })

  it('按 DOM 视觉序切段而非 host-rows 挂载登记序（新会话插顶/重排后不误选）', () => {
    enterSelection()
    renderHook(() => {
      useSelectionRowClickGuard()
    })
    // 登记序是 a, b, c, d，但屏幕上 d 被置顶/新消息上浮排到最前：d, a, b, c
    for (const key of ['a', 'b', 'c', 'd']) registerHostRowInfo(key, { title: key.toUpperCase(), live: false })
    const rowAt = mountRows(['d', 'a', 'b', 'c'])
    clickRow(rowAt('d'))
    clickRow(rowAt('a'), { shiftKey: true })
    expect(ids()).toEqual(['d', 'a'])
  })

  it('togglePick 立锚后，Shift+click 从锚点起算（含中间行）', () => {
    enterSelection()
    renderHook(() => {
      useSelectionRowClickGuard()
    })
    for (const key of ['a', 'b', 'c', 'd']) registerHostRowInfo(key, { title: key.toUpperCase(), live: false })
    const rowAt = mountRows(['a', 'b', 'c', 'd'])
    act(() => {
      togglePick({ sessionId: 'd', title: 'D' })
    })
    clickRow(rowAt('b'), { shiftKey: true })
    expect(ids()).toEqual(['d', 'b', 'c'])
  })

  it('取消勾选立锚后 Shift+click 按未勾态取消整段（Gmail 规则）', () => {
    enterSelection()
    renderHook(() => {
      useSelectionRowClickGuard()
    })
    for (const key of ['a', 'b', 'c', 'd']) registerHostRowInfo(key, { title: key.toUpperCase(), live: false })
    const rowAt = mountRows(['a', 'b', 'c', 'd'])
    clickRow(rowAt('a'))
    clickRow(rowAt('d'), { shiftKey: true })
    expect(ids()).toEqual(['a', 'b', 'c', 'd'])
    clickRow(rowAt('b'))
    clickRow(rowAt('c'), { shiftKey: true })
    expect(ids()).toEqual(['a', 'd'])
  })

  it('只有实际扩选跨过运行中行才提示跳过；未勾锚点取消整段不重报', () => {
    enterSelection()
    renderHook(() => {
      useSelectionRowClickGuard()
    })
    const notice = renderHook(() => useSkippedLiveNotice())
    registerHostRowInfo('a', { title: 'A', live: false })
    registerHostRowInfo('b', { title: 'B', live: true })
    registerHostRowInfo('c', { title: 'C', live: false })
    const rowAt = mountRows(['a', 'b', 'c'])

    act(() => {
      clickRow(rowAt('a'))
    })
    act(() => {
      clickRow(rowAt('c'), { shiftKey: true })
    })
    expect(ids()).toEqual(['a', 'c'])
    expect(notice.result.current).toEqual({ count: 1, seq: 1 })

    // 取消 a 立未勾锚点，再 Shift+点 c：整段取消，不产生「跳过运行中」的新提示。
    act(() => {
      clickRow(rowAt('a'))
    })
    act(() => {
      clickRow(rowAt('c'), { shiftKey: true })
    })
    expect(ids()).toEqual([])
    expect(notice.result.current).toEqual({ count: 1, seq: 1 })
  })

  it('已选清单按屏幕视觉顺序排列，不在 DOM 的条目按原序附在末尾', () => {
    mountRows(['d', 'a', 'b', 'c'])
    const picks = ['c', 'd', 'x'].map((sessionId) => ({ sessionId, title: sessionId.toUpperCase() }))
    expect(orderPicksVisually(picks).map((item) => item.sessionId)).toEqual(['d', 'c', 'x'])
  })

  it('锚点开始运行后退化为单条切换，不误报扩选跳过的行数', () => {
    enterSelection()
    renderHook(() => useSelectionRowClickGuard())
    const notice = renderHook(() => useSkippedLiveNotice())
    for (const key of ['a', 'b', 'c']) registerHostRowInfo(key)
    const rowAt = mountRows(['a', 'b', 'c'])
    clickRow(rowAt('a'))
    updateHostRowInfo('a', { title: 'A', live: true })
    act(() => clickRow(rowAt('c'), { shiftKey: true }))
    expect(ids()).toEqual(['a', 'c'])
    expect(notice.result.current.count).toBe(0)
  })
})
