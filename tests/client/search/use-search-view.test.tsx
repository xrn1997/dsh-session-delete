// 检索视图状态机（`src/client/search/use-search-view.ts`）：页版本作废预览目标、检索态挂载也记进入点、
// 预览导航只用服务端相邻命中下标。两档视图共用这一台，所以它自己的边界单独钉。
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useSearchViewState, type SearchViewStateInput } from '../../../src/client/search/use-search-view.js'
import type { BodyResultRow } from '../../../src/client/search/search-results.js'
import type { RemoteOutcome, SearchPreviewLike } from '../../../src/client/core/remote.js'
import type { SessionDeleteRemote } from '../../../src/client/core/remote.js'
import type { SearchPreviewWire } from '../../../src/shared/wire.js'

type Preview = SessionDeleteRemote['searchPreview']

const ok = <T,>(value: T): RemoteOutcome<T> => ({ ok: true, value })

const bodyHit = (messageIndex: number) => ({
  rowId: 'a',
  groupId: 'a',
  kind: 'body' as const,
  role: 'user' as const,
  time: messageIndex + 1,
  messageIndex,
  snippet: '…附件…',
  ranges: [[1, 3]] as const,
  isChild: false,
})

const bodyRow = (hits = [bodyHit(0)]): BodyResultRow => ({
  key: 'body:a',
  kind: 'body',
  groupId: 'a',
  title: '会话 A',
  hits,
  isChild: false,
})

const previewOf = (over: Partial<SearchPreviewWire> = {}): SearchPreviewLike => ({
  groupId: 'a',
  rowId: 'a',
  hitIndex: 0,
  hitCount: 1,
  previousHitMessageIndex: null,
  nextHitMessageIndex: null,
  messages: [{
    messageIndex: 0, role: 'user', time: 1, text: '正文里提到附件',
    truncated: false, isHit: true, ranges: [[4, 6]],
  }],
  ...over,
})

function setup<T = null>(over: Partial<SearchViewStateInput<T>> = {}) {
  const searchPreview = vi.fn<Preview>(async (input) => ok(previewOf({ rowId: input.rowId })))
  const base: SearchViewStateInput<T> = {
    active: true,
    rows: [bodyRow()],
    searchPreview,
    scope: 'trash',
    query: '附件',
    pageVersion: 1,
    listVersion: ['v1'],
    refresh: () => undefined,
    captureSelection: () => null,
    restoreSelection: () => undefined,
    selectTitleRow: () => undefined,
    ...over,
  }
  const view = renderHook(
    (props: SearchViewStateInput<T>) => useSearchViewState(props),
    { initialProps: base },
  )
  return { view, searchPreview, base }
}

describe('useSearchViewState', () => {
  it('首页重跑后旧页目标在请求前失效：不拿新查询去撞旧命中位置', async () => {
    const { view, searchPreview, base } = setup({ rows: [bodyRow([bodyHit(0), bodyHit(1)])] })
    await act(async () => { await Promise.resolve() })
    // 先让目标停在第二处（旧页的命中位置）。
    act(() => { view.result.current.selectRow(bodyRow([bodyHit(0), bodyHit(1)]), bodyHit(1)) })
    await act(async () => { await Promise.resolve() })
    searchPreview.mockClear()
    // 下一次首页（写后重跑 / 改词）：查询变了、页版本 +1，旧目标必须作废。
    view.rerender({ ...base, rows: [bodyRow([bodyHit(0), bodyHit(1)])], query: '新词', pageVersion: 2 })
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    const calls = searchPreview.mock.calls.map(([input]) => input)
    expect(calls.some((input) => input.query === '新词' && input.messageIndex === 1)).toBe(false)
    expect(calls.at(-1)).toMatchObject({ query: '新词', rowId: 'a', messageIndex: 0 })
  })

  it('检索态挂载（切档往返）也算一次进入：清空检索时还原进入前的选中', async () => {
    const restoreSelection = vi.fn()
    const captureSelection = vi.fn(() => ({ id: 'prev' }))
    const { view, base } = setup<{ readonly id: string }>({ restoreSelection, captureSelection })
    await act(async () => { await Promise.resolve() })
    view.rerender({ ...base, active: false })
    await act(async () => { await Promise.resolve() })
    expect(captureSelection).toHaveBeenCalledTimes(1)
    expect(restoreSelection).toHaveBeenCalledWith({ id: 'prev' })
  })

  it('预览导航只认服务端给的相邻命中下标', async () => {
    const { view, searchPreview, base } = setup()
    await act(async () => { await Promise.resolve() })
    await act(async () => {
      view.result.current.previewActions(bodyRow(), previewOf({ nextHitMessageIndex: 1 })).onNext()
    })
    await act(async () => { await Promise.resolve() })
    expect(searchPreview).toHaveBeenLastCalledWith(expect.objectContaining({ rowId: 'a', messageIndex: 1 }), expect.any(AbortSignal))
    void base
  })

  it('首次挂载与从 null 初读就绪不触发 refresh；已有清单换版才重跑检索', async () => {
    const refresh = vi.fn()
    const { view, base } = setup({ listVersion: null, refresh })
    await act(async () => { await Promise.resolve() })
    expect(refresh).not.toHaveBeenCalled()

    view.rerender({ ...base, listVersion: ['v1'], refresh })
    await act(async () => { await Promise.resolve() })
    expect(refresh).not.toHaveBeenCalled()

    view.rerender({ ...base, listVersion: ['v2'], refresh })
    await act(async () => { await Promise.resolve() })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('清单从读失败(null)恢复时补跑检索；首次就绪仍不重跑', async () => {
    const refresh = vi.fn()
    const { view, base } = setup({ listVersion: null, refresh })
    await act(async () => { await Promise.resolve() })
    // 首次就绪：检索已按当前语料跑过，不重跑。
    view.rerender({ ...base, listVersion: ['v1'], refresh })
    await act(async () => { await Promise.resolve() })
    expect(refresh).not.toHaveBeenCalled()
    // 写后重读失败一拍（数组 → null），再恢复（null → 新数组）：这次要补跑，否则已恢复的会话留在结果里。
    view.rerender({ ...base, listVersion: null, refresh })
    await act(async () => { await Promise.resolve() })
    view.rerender({ ...base, listVersion: ['v2'], refresh })
    await act(async () => { await Promise.resolve() })
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})