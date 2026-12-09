// 检索接线（`use-tab-search.ts`）：两档视图共用的那一层只回答「本档从哪行来」。
// 这里钉四条本模块自己的边界：结果行只按标题收一次、进检索的还原点只有一个主人（persist 只是缝）、
// 窄档第一次进检索先退清单、子会话命中要等父详情就绪才开孩子。
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useTabSearch, type TabSearchFacts, type TabSearchChild } from '../../../src/client/panel/use-tab-search.js'
import { zhTranslate } from '../../../src/client/core/copy.js'
import type { SearchPageWire, SearchPreviewWire } from '../../../src/shared/wire.js'
import { createFakeRemote, remoteOk } from '../support/fake-remote.js'

interface Row {
  readonly id: string
  readonly title: string
}

const page = (over: Partial<SearchPageWire> = {}): SearchPageWire => ({
  titleHits: [], bodyHits: [], cursor: null, scanned: 2, total: 2, skipped: [], ...over,
})

const previewOf = (rowId: string): SearchPreviewWire => ({
  groupId: 'p',
  rowId,
  hitIndex: 0,
  hitCount: 1,
  previousHitMessageIndex: null,
  nextHitMessageIndex: null,
  messages: [{
    messageIndex: 0, role: 'user', time: 1, text: '正文里提到附件',
    truncated: false, isHit: true, ranges: [[4, 6]],
  }],
})

const HIT_PAGE = page({
  titleHits: [{ rowId: 'p', groupId: 'p', kind: 'title', snippet: '父会话', ranges: [], isChild: false }],
  bodyHits: [{
    rowId: 'p', groupId: 'p', kind: 'body', role: 'user', time: 1, messageIndex: 0,
    snippet: '…附件…', ranges: [[2, 4]], isChild: false,
  }],
})

/** 本档交进来的事实：用例只翻自己关心的那几格。 */
function factsOf(over: Partial<TabSearchFacts<Row, { tag: string }>> = {}): TabSearchFacts<Row, { tag: string }> {
  const deps = createFakeRemote({
    search: vi.fn(async () => remoteOk(HIT_PAGE)),
    searchPreview: vi.fn(async (input) => remoteOk(previewOf(input.rowId))),
  })
  return {
    deps,
    scope: 'trash',
    query: '附件',
    onQuery: () => undefined,
    selectMode: false,
    split: true,
    previewMounted: true,
    listVersion: ['v1'],
    rowOfGroup: (groupId) => (groupId === 'p' ? { id: 'p', title: '父会话' } : null),
    titleOfGroup: (groupId) => (groupId === 'p' ? '父会话' : null),
    select: vi.fn(async () => undefined),
    capture: () => ({ tag: 'saved' }),
    restore: () => null,
    persist: { read: () => null, write: () => undefined },
    enterNarrow: vi.fn(),
    childOfTarget: () => null,
    childExists: () => false,
    detailSubjectId: null,
    detailFailed: false,
    canNavigate: true,
    selectedId: null,
    openChild: vi.fn(async () => undefined),
    t: zhTranslate,
    ...over,
  }
}

describe('useTabSearch', () => {
  it('结果行只按标题收一次：标题行与正文行各一条，清单里没有的组根整条丢弃', async () => {
    const facts = factsOf()
    const { result } = renderHook(() => useTabSearch(facts))
    await waitFor(() => { expect(result.current.rows.length).toBe(2) })
    expect(result.current.rows.map((row) => row.key)).toEqual(['title:p', 'body:p'])
    // 第一行在 layout 阶段自动选中并喂右栏（标题行 ⇒ 选中这一条的正常详情）。
    await waitFor(() => { expect(result.current.selectedRow?.key).toBe('title:p') })
  })

  it('还原点只有一个主人：capture 经持久缝存，清空检索经它还原并写空', async () => {
    const capture = vi.fn(() => ({ tag: 'saved' }))
    const restore = vi.fn(() => null)
    const write = vi.fn()
    const read = vi.fn(() => null)
    const facts = factsOf({ capture, restore, persist: { read, write } })
    const { result, rerender } = renderHook((props: TabSearchFacts<Row, { tag: string }>) => useTabSearch(props), {
      initialProps: facts,
    })
    await act(async () => { await Promise.resolve() })
    expect(capture).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledWith({ tag: 'saved' })

    rerender({ ...facts, query: '' })
    await act(async () => { await Promise.resolve() })
    expect(restore).toHaveBeenCalledWith({ tag: 'saved' })
    expect(write).toHaveBeenLastCalledWith(null)
    expect(result.current.active).toBe(false)
  })

  it('窄档第一次进入检索：先退回清单，之后单击结果下钻不再重复退', async () => {
    const enterNarrow = vi.fn()
    const facts = factsOf({ split: false, previewMounted: true, enterNarrow })
    const { rerender } = renderHook((props: TabSearchFacts<Row, { tag: string }>) => useTabSearch(props), {
      initialProps: { ...facts, query: '' },
    })
    rerender({ ...facts, query: '附件' })
    await waitFor(() => { expect(enterNarrow).toHaveBeenCalledTimes(1) })
    rerender({ ...facts, query: '附件', previewMounted: false })
    await act(async () => { await Promise.resolve() })
    expect(enterNarrow).toHaveBeenCalledTimes(1)
  })

  it('子会话命中：先选父行，父详情就绪后才开孩子；打开目标带命中位置', async () => {
    const select = vi.fn(async () => undefined)
    const openChild = vi.fn(async () => undefined)
    const onQuery = vi.fn()
    const child: TabSearchChild = { parentId: 'p', childId: 'kid', time: 1, query: '附件' }
    const facts = factsOf({
      select,
      openChild,
      onQuery,
      // 命中落地的同一拍父行已被选中（`select` 与 `setPendingChild` 同一批更新）；详情还没就绪。
      selectedId: 'p',
      childOfTarget: () => child,
      childExists: (childId) => childId === 'kid',
    })
    const { result, rerender } = renderHook(
      (props: TabSearchFacts<Row, { tag: string }>) => useTabSearch(props),
      { initialProps: facts },
    )
    await waitFor(() => { expect(result.current.rows.length).toBe(2) })
    const bodyRow = result.current.rows.find((row) => row.kind === 'body')
    if (bodyRow === undefined) throw new Error('夹具脱节：应当有正文结果行')
    act(() => { result.current.onOpenDetail(bodyRow) })
    expect(onQuery).toHaveBeenCalledWith('')
    expect(select).toHaveBeenCalledWith({ id: 'p', title: '父会话' }, false)
    expect(openChild).not.toHaveBeenCalled()

    // 父详情就绪：选中仍是父行，主体就是它 ⇒ 这一拍才走 openChild，并把跳转指到孩子。
    rerender({ ...facts, detailSubjectId: 'p' })
    await waitFor(() => { expect(openChild).toHaveBeenCalledWith('kid') })
    expect(result.current.jump).toMatchObject({ time: 1, query: '附件', subjectId: 'kid' })
  })
})
