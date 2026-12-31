// 检索态状态机（`src/client/features/search/use-search.ts`）：去抖、取消（latest-wins）、续页追加、写后重跑、预览取数。
//
// 这里有一条**回归用例**（`每次渲染新建的 target 对象不会让预览无限重取`）：把每次渲染新建的对象放进 effect deps
// 会让 effect 跟着每次渲染重跑，真机上表现为内存打满——先用用例钉住。
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SEARCH_DEBOUNCE_MS, useSearch, useSearchPreview } from '../../../../src/client/features/search/use-search.js'
import type {
  RemoteOutcome,
  SearchPageLike,
  SearchPreviewLike,
  SessionDeleteRemote,
} from '../../../../src/client/api/remote.js'

const page = (over: Partial<SearchPageLike> = {}): SearchPageLike => ({
  titleHits: [],
  sessionIdHits: [],
  bodyHits: [],
  cursor: null,
  scanned: 0,
  total: 0,
  skipped: [],
  ...over,
})

const hit = (messageIndex: number, rowId = 'r1') => ({
  rowId,
  groupId: rowId,
  kind: 'body' as const,
  role: 'user' as const,
  time: 1,
  messageIndex,
  snippet: '…附件…',
  ranges: [[1, 3]] as const,
  isChild: false,
})

const titleHit = (groupId: string) => ({
  rowId: groupId,
  groupId,
  kind: 'title' as const,
  snippet: '…附件…',
  ranges: [[1, 3]] as const,
  isChild: false,
})

const sessionIdHit = (groupId: string) => ({
  rowId: groupId,
  groupId,
  kind: 'sessionId' as const,
  snippet: 'session-b8aa2680',
  ranges: [[8, 16]] as const,
  isChild: false,
})

const bodyIndexes = (hits: SearchPageLike['bodyHits']): number[] => hits.map((item) => item.messageIndex)

const ok = <T,>(value: T): RemoteOutcome<T> => ({ ok: true, value })

type Search = SessionDeleteRemote['search']
type SearchPreview = SessionDeleteRemote['searchPreview']

function mountSearch(search: Search, over: { active?: boolean; query?: string } = {}) {
  const initialProps = {
    search,
    scope: 'trash' as const,
    active: over.active ?? true,
    query: over.query ?? '',
  }
  const view = renderHook(
    (props: { search: Search; scope: 'trash'; active: boolean; query: string }) => useSearch(props),
    { initialProps },
  )
  /** 改查询串 = 换一份受控 query（面板壳就是这么做的）。 */
  const setQuery = (next: string): void => {
    view.rerender({ ...initialProps, query: next })
  }
  return { ...view, setQuery }
}

describe('useSearch', () => {
  it('空查询保持 idle，不发请求', () => {
    vi.useFakeTimers()
    try {
      const search = vi.fn<Search>(async () => ok(page()))
      const view = mountSearch(search)
      act(() => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS * 2)
      })
      expect(search).not.toHaveBeenCalled()
      expect(view.result.current.state.status).toBe('idle')
    } finally {
      vi.useRealTimers()
    }
  })

  it('输入去抖后才发请求，请求带 scope 与查询串', async () => {
    vi.useFakeTimers()
    try {
      const search = vi.fn<Search>(async () => ok(page()))
      const view = mountSearch(search)
      act(() => {
        view.setQuery('附')
      })
      act(() => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS - 1)
      })
      expect(search).not.toHaveBeenCalled()
      await act(async () => {
        vi.advanceTimersByTime(1)
        await Promise.resolve()
      })
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'trash', query: '附' }),
        expect.any(AbortSignal),
      )
      expect(view.result.current.state.status).toBe('ready')
    } finally {
      vi.useRealTimers()
    }
  })

  it('改词后旧请求的落地被丢弃（latest-wins）', async () => {
    vi.useFakeTimers()
    try {
      let resolveFirst: ((value: RemoteOutcome<SearchPageLike>) => void) | undefined
      const search = vi.fn<Search>()
      search.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          }),
      )
      search.mockImplementationOnce(async () => ok(page({ bodyHits: [hit(0)], total: 1 })))
      const view = mountSearch(search)
      act(() => {
        view.setQuery('旧')
      })
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      act(() => {
        view.setQuery('新')
      })
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      // 旧请求此刻才回：不许盖掉新结果
      await act(async () => {
        resolveFirst?.(ok(page({ bodyHits: [hit(9)], total: 9 })))
      })
      const state = view.result.current.state
      expect(state.status === 'ready' ? bodyIndexes(state.page.bodyHits) : []).toEqual([0])
    } finally {
      vi.useRealTimers()
    }
  })

  it('起新请求即中止上一趟传输（signal 被 abort，不靠响应落地才发现过期）', async () => {
    vi.useFakeTimers()
    try {
      let firstSignal: AbortSignal | undefined
      const search = vi.fn<Search>()
      search.mockImplementationOnce((_input, signal) => {
        firstSignal = signal
        return new Promise<RemoteOutcome<SearchPageLike>>(() => undefined)
      })
      search.mockImplementationOnce(async () => ok(page()))
      const view = mountSearch(search)
      act(() => {
        view.setQuery('旧')
      })
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      expect(firstSignal?.aborted).toBe(false)
      act(() => {
        view.setQuery('新')
      })
      // 改词 effect 当场 abort，不必等下一趟 250ms 后起跑。
      await act(async () => {
        await Promise.resolve()
      })
      expect(firstSignal?.aborted).toBe(true)
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      expect(search).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('续页把正文命中追加到同一页，标题与会话 id 区不重排', async () => {
    vi.useFakeTimers()
    try {
      const search = vi.fn<Search>()
      search.mockImplementationOnce(async () =>
        ok(
          page({
            titleHits: [titleHit('r1')],
            sessionIdHits: [sessionIdHit('r1')],
            bodyHits: [hit(0)],
            cursor: 'c1',
            total: 2,
          }),
        ),
      )
      search.mockImplementationOnce(async () => ok(page({ bodyHits: [hit(1)], cursor: null, total: 2 })))
      const view = mountSearch(search)
      act(() => {
        view.setQuery('附件')
      })
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      await act(async () => {
        view.result.current.loadMore()
        await Promise.resolve()
      })
      const state = view.result.current.state
      expect(state.status === 'ready' ? bodyIndexes(state.page.bodyHits) : []).toEqual([0, 1])
      expect(state.status === 'ready' ? state.page.titleHits.length : 0).toBe(1)
      expect(state.status === 'ready' ? state.page.sessionIdHits.length : 0).toBe(1)
      expect(search).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'c1' }), expect.any(AbortSignal))
    } finally {
      vi.useRealTimers()
    }
  })

  it('续页按会话保留 skipped（同组两个会话各算一次），scanned 接服务端累计值', async () => {
    vi.useFakeTimers()
    try {
      const search = vi.fn<Search>()
      search.mockImplementationOnce(async () =>
        ok(
          page({
            bodyHits: [hit(0)],
            cursor: 'c1',
            scanned: 3,
            total: 9,
            skipped: [{ rowId: 'r2a', groupId: 'r2', reason: 'unreadable' }],
          }),
        ),
      )
      search.mockImplementationOnce(async () =>
        ok(
          page({
            bodyHits: [hit(1)],
            cursor: null,
            scanned: 9,
            total: 9,
            skipped: [
              { rowId: 'r2a', groupId: 'r2', reason: 'unreadable' },
              { rowId: 'r2b', groupId: 'r2', reason: 'too-large' },
            ],
          }),
        ),
      )
      const view = mountSearch(search)
      act(() => {
        view.setQuery('附件')
      })
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      await act(async () => {
        view.result.current.loadMore()
        await Promise.resolve()
      })
      const state = view.result.current.state
      if (state.status !== 'ready') throw new Error('期望 ready')
      // 首页读不出的会话翻页后不能消失；单位是会话（同组两条各算一次），与 scanned/total 同单位。
      expect(state.page.skipped.map((item) => item.rowId)).toEqual(['r2a', 'r2b'])
      expect(state.page.scanned).toBe(9)
      expect(bodyIndexes(state.page.bodyHits)).toEqual([0, 1])
    } finally {
      vi.useRealTimers()
    }
  })

  it('resultQuery 只在结果落地后换成新词（预览取数跟着它，不跟输入框原值）', async () => {
    vi.useFakeTimers()
    try {
      let resolveSearch: ((value: RemoteOutcome<SearchPageLike>) => void) | undefined
      const search = vi.fn<Search>()
      search.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSearch = resolve
          }),
      )
      const view = mountSearch(search, { query: '旧词' })
      expect(view.result.current.resultQuery).toBeNull()
      act(() => {
        view.setQuery('新词')
      })
      // 去抖窗口里不暴露旧词，直到新结果落地。
      expect(view.result.current.query).toBe('新词')
      expect(view.result.current.resultQuery).toBeNull()
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      await act(async () => {
        resolveSearch?.(ok(page({ bodyHits: [hit(0)] })))
      })
      expect(view.result.current.resultQuery).toBe('新词')
    } finally {
      vi.useRealTimers()
    }
  })

  it('游标为 null 时不再续页', async () => {
    vi.useFakeTimers()
    try {
      const search = vi.fn<Search>(async () => ok(page({ bodyHits: [hit(0)], cursor: null })))
      const view = mountSearch(search)
      act(() => {
        view.setQuery('附件')
      })
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      await act(async () => {
        view.result.current.loadMore()
      })
      expect(search).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('refresh() 丢掉在飞结果并从首页重跑', async () => {
    vi.useFakeTimers()
    try {
      const search = vi.fn<Search>(async () => ok(page({ bodyHits: [hit(0)], cursor: null })))
      const view = mountSearch(search)
      act(() => {
        view.setQuery('附件')
      })
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      await act(async () => {
        view.result.current.refresh()
        await Promise.resolve()
      })
      expect(search).toHaveBeenCalledTimes(2)
      const lastCall = search.mock.lastCall?.[0]
      expect(lastCall?.cursor).toBeUndefined()
      // 首页每次重跑页版本 +1：绑在上一页命中上的预览目标据此作废。
      const state = view.result.current.state
      expect(state.status === 'ready' ? state.version : 0).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('失败落 failed 并带原文', async () => {
    vi.useFakeTimers()
    try {
      const search = vi.fn<Search>(async () => ({
        ok: false,
        failure: { code: 'sessiondelete/io', message: '读不出' },
      }))
      const view = mountSearch(search)
      act(() => {
        view.setQuery('附件')
      })
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      expect(view.result.current.state).toEqual({ status: 'failed', message: '读不出' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('查询被清空时回到 idle，且作废旧请求', async () => {
    vi.useFakeTimers()
    try {
      const search = vi.fn<Search>(async () => ok(page({ bodyHits: [hit(0)] })))
      const view = mountSearch(search)
      act(() => {
        view.setQuery('附件')
      })
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      expect(view.result.current.state.status).toBe('ready')
      act(() => {
        view.setQuery('')
      })
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
      })
      expect(view.result.current.state.status).toBe('idle')
      expect(view.result.current.query).toBe('')
    } finally {
      vi.useRealTimers()
    }
  })

  it('active 为 false 时不发请求', () => {
    vi.useFakeTimers()
    try {
      const search = vi.fn<Search>(async () => ok(page()))
      const view = mountSearch(search, { active: false })
      act(() => {
        view.setQuery('附件')
      })
      act(() => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS * 2)
      })
      expect(search).not.toHaveBeenCalled()
      // 失活档位下即使外部显式调用 refresh() 也不得发出检索请求。
      act(() => {
        view.result.current.refresh()
      })
      expect(search).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('去抖窗口内调用 refresh() 会取消挂起的去抖定时器，不会连发两次首页请求', async () => {
    vi.useFakeTimers()
    try {
      const search = vi.fn<Search>(async () => ok(page({ bodyHits: [hit(0)] })))
      const view = mountSearch(search)
      act(() => {
        view.setQuery('附件')
      })
      await act(async () => {
        view.result.current.refresh()
        await Promise.resolve()
      })
      act(() => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS * 2)
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(search).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('旧响应落地晚于新一轮 loadMore 时不会清掉 pagingRef 锁而触发并发重复续页', async () => {
    vi.useFakeTimers()
    try {
      let resolveStale: ((value: RemoteOutcome<SearchPageLike>) => void) | undefined
      let resolveNextPaging: ((value: RemoteOutcome<SearchPageLike>) => void) | undefined
      const search = vi.fn<Search>()
      search.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStale = resolve
          }),
      )
      search.mockImplementationOnce(async () => ok(page({ bodyHits: [hit(0)], cursor: 'c1', total: 3 })))
      search.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveNextPaging = resolve
          }),
      )
      const view = mountSearch(search)
      act(() => {
        view.setQuery('旧词')
      })
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      // 还没等旧词落地就 refresh 换新页并立刻发起一次 loadMore
      act(() => {
        view.setQuery('新词')
      })
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      await act(async () => {
        view.result.current.loadMore()
        await Promise.resolve()
      })
      expect(search).toHaveBeenCalledTimes(3)
      // 旧词那次响应现在才落地：不得把新一轮在飞 loadMore 的锁清掉
      await act(async () => {
        resolveStale?.(ok(page({ bodyHits: [hit(9)] })))
        await Promise.resolve()
      })
      act(() => {
        view.result.current.loadMore()
      })
      expect(search).toHaveBeenCalledTimes(3)
      await act(async () => {
        resolveNextPaging?.(ok(page({ bodyHits: [hit(1)], cursor: null, total: 3 })))
        await Promise.resolve()
      })
      const state = view.result.current.state
      expect(state.status === 'ready' ? bodyIndexes(state.page.bodyHits) : []).toEqual([0, 1])
    } finally {
      vi.useRealTimers()
    }
  })

  it('续页失败保留已加载结果；重试用同一游标，成功后清掉错误', async () => {
    vi.useFakeTimers()
    try {
      const search = vi.fn<Search>()
      search.mockImplementationOnce(async () =>
        ok(page({ titleHits: [titleHit('r1')], bodyHits: [hit(0)], cursor: 'c1', total: 2 })),
      )
      search.mockImplementationOnce(async () => ({
        ok: false,
        failure: { code: 'sessiondelete/io', message: '续页读不出' },
      }))
      search.mockImplementationOnce(async () => ok(page({ bodyHits: [hit(1)], cursor: null, total: 2 })))
      const view = mountSearch(search)
      act(() => {
        view.setQuery('附件')
      })
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      await act(async () => {
        view.result.current.loadMore()
        await Promise.resolve()
      })
      const failedState = view.result.current.state
      if (failedState.status !== 'ready') throw new Error('续页失败不该把整面打成 failed')
      expect(bodyIndexes(failedState.page.bodyHits)).toEqual([0])
      expect(failedState.page.titleHits).toHaveLength(1)
      expect(failedState.pagingFailure).toBe('续页读不出')
      await act(async () => {
        view.result.current.loadMore()
        await Promise.resolve()
      })
      const recovered = view.result.current.state
      if (recovered.status !== 'ready') throw new Error('重试成功应回 ready')
      expect(bodyIndexes(recovered.page.bodyHits)).toEqual([0, 1])
      expect(recovered.pagingFailure).toBeNull()
      expect(search.mock.lastCall?.[0]?.cursor).toBe('c1')
    } finally {
      vi.useRealTimers()
    }
  })

  it('改词去抖窗口内点「继续检索」不发旧游标 + 新查询的续页（服务端会 400）', async () => {
    vi.useFakeTimers()
    try {
      const search = vi.fn<Search>()
      search.mockImplementationOnce(async () => ok(page({ bodyHits: [hit(0)], cursor: 'c1', total: 3 })))
      search.mockImplementationOnce(async () => ok(page({ bodyHits: [hit(1)], cursor: null, total: 3 })))
      const view = mountSearch(search)
      act(() => {
        view.setQuery('附件')
      })
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      expect(view.result.current.state.status).toBe('ready')
      act(() => {
        view.setQuery('新词')
      })
      // 去抖期间旧页和跳转词都应立即失效。
      expect(view.result.current.state.status).toBe('loading')
      expect(view.result.current.resultQuery).toBeNull()
      await act(async () => {
        view.result.current.loadMore()
        await Promise.resolve()
      })
      expect(search).toHaveBeenCalledTimes(1)
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      expect(search).toHaveBeenCalledTimes(2)
      expect(search.mock.lastCall?.[0]).toMatchObject({ query: '新词' })
      expect(search.mock.lastCall?.[0]?.cursor).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('useSearchPreview', () => {
  const preview = (over: Partial<SearchPreviewLike> = {}): SearchPreviewLike => ({
    groupId: 'r1',
    rowId: 'r1',
    hitIndex: 0,
    hitCount: 1,
    previousHitMessageIndex: null,
    nextHitMessageIndex: null,
    messages: [],
    ...over,
  })

  it('没有目标时保持 idle，不发请求', () => {
    const searchPreview = vi.fn<SearchPreview>(async () => ok(preview()))
    const view = renderHook(() => useSearchPreview({ searchPreview, scope: 'trash', query: '附件', target: null }))
    expect(searchPreview).not.toHaveBeenCalled()
    expect(view.result.current.status).toBe('idle')
  })

  it('选中命中后取窗口', async () => {
    const searchPreview = vi.fn<SearchPreview>(async () => ok(preview({ hitCount: 2 })))
    const view = renderHook(() =>
      useSearchPreview({
        searchPreview,
        scope: 'trash',
        query: '附件',
        target: { rowId: 'r1', messageIndex: 1 },
      }),
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(view.result.current.status).toBe('ready')
    expect(view.result.current.preview?.hitCount).toBe(2)
    expect(searchPreview).toHaveBeenCalledWith(
      { scope: 'trash', query: '附件', rowId: 'r1', messageIndex: 1 },
      expect.any(AbortSignal),
    )
  })

  it('每次渲染新建的 target 对象不会让预览无限重取（效果依赖只认原语）', async () => {
    const searchPreview = vi.fn<SearchPreview>(async () => ok(preview()))
    const view = renderHook(() =>
      useSearchPreview({
        searchPreview,
        scope: 'trash',
        query: '附件',
        target: { rowId: 'r1', messageIndex: 1 },
      }),
    )
    await act(async () => {
      await Promise.resolve()
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(searchPreview).toHaveBeenCalledTimes(1)
    expect(view.result.current.status).toBe('ready')
  })

  it('失败带原文', async () => {
    const failing = vi.fn<SearchPreview>(async () => ({
      ok: false,
      failure: { code: 'sessiondelete/io', message: '读不出' },
    }))
    const view = renderHook(() =>
      useSearchPreview({
        searchPreview: failing,
        scope: 'trash',
        query: '附件',
        target: { rowId: 'r1', messageIndex: 1 },
      }),
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(view.result.current.status).toBe('failed')
    expect(view.result.current.message).toBe('读不出')
  })
})
describe('useSearchPreview · 空查询', () => {
  const emptyQueryPreview = (): SearchPreviewLike => ({
    groupId: 'r1',
    rowId: 'r1',
    hitIndex: 0,
    hitCount: 1,
    previousHitMessageIndex: null,
    nextHitMessageIndex: null,
    messages: [],
  })
  it('查询被清空时不发请求（退出检索的中间帧不该打出一个 400）', async () => {
    const searchPreview = vi.fn<SearchPreview>(async () => ok(emptyQueryPreview()))
    const view = renderHook(
      (props: { query: string }) =>
        useSearchPreview({
          searchPreview,
          scope: 'trash',
          query: props.query,
          target: { rowId: 'r1', messageIndex: 1 },
        }),
      { initialProps: { query: '附件' } },
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(searchPreview).toHaveBeenCalledTimes(1)
    view.rerender({ query: '' })
    await act(async () => {
      await Promise.resolve()
    })
    expect(searchPreview).toHaveBeenCalledTimes(1)
    expect(view.result.current.status).toBe('idle')
  })
})
