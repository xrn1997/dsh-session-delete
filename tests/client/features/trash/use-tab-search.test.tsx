/**
 * 检索接线（`use-tab-search.ts`）的子会话打开门：查询词一变，待开的命中就不再属于眼前的结果；
 * 哪怕同一拍里详情导航刚解锁，也不许把旧孩子写进右栏。
 */
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SEARCH_DEBOUNCE_MS } from '../../../../src/client/features/search/use-search.js'
import { useTabSearch } from '../../../../src/client/features/trash/use-tab-search.js'
import type { SearchPageLike } from '../../../../src/client/api/remote.js'
import { zhTranslate } from '../../../../src/client/lib/copy.js'
import { createFakeRemote, remoteOk } from '../../support/fake-remote.js'

const LIST_VERSION = ['v1'] as const

/** 首页只有一条会话 id 命中，且命中的是组内孩子（自动选中会排一次开孩子）。 */
const CHILD_PAGE: SearchPageLike = {
  titleHits: [],
  sessionIdHits: [
    {
      rowId: 'kid',
      groupId: 'a',
      kind: 'sessionId',
      snippet: 'session-b8aa2680',
      ranges: [[8, 16]],
      isChild: true,
    },
  ],
  bodyHits: [],
  cursor: null,
  scanned: 1,
  total: 1,
  skipped: [],
}

interface Overrides {
  readonly query?: string
  readonly canNavigate?: boolean
  readonly selectedId?: string
  readonly selectMode?: boolean
  readonly visible?: boolean
  readonly listVersion?: unknown
}

function mount(over: Overrides = {}) {
  const deps = createFakeRemote({ search: vi.fn(async () => remoteOk(CHILD_PAGE)) })
  const row = { id: 'a', title: '竞品调研' }
  const rowsById = new Map([[row.id, row]])
  const openChild = vi.fn(async () => ({ kind: 'opened' as const }))
  const select = vi.fn()
  const restore = vi.fn()
  const facts: Overrides = { listVersion: LIST_VERSION, ...over }
  const view = renderHook(
    (props: Overrides) =>
      useTabSearch({
        ctx: {
          deps,
          t: zhTranslate,
          active: props.visible ?? true,
          searchQuery: props.query ?? 'b8aa2680',
          onSearchQuery: vi.fn(),
        },
        controller: {
          nav: { select, drilled: false },
          detail: { kind: 'idle' },
          canNavigate: props.canNavigate ?? false,
          openChild,
        },
        selection: {
          selectMode: props.selectMode ?? false,
          selectedOnly: false,
          checked: new Set(),
          setSearchOrder: vi.fn(),
        },
        spec: {
          scope: 'trash',
          selectedId: props.selectedId ?? 'a',
          childId: null,
          restore,
          enterNarrow: vi.fn(),
          childNeedsParentDetail: false,
          detailSubjectId: null,
        },
        split: true,
        detailMounted: true,
        rowsById,
        titleOf: (r) => r.title,
        listVersion: props.listVersion,
      }),
    { initialProps: facts },
  )
  return { view, facts, openChild, select, deps, row, restore }
}

it('检索中多选和切档保留原还原点，只在清词时还原一次', () => {
  const { view, facts, row, restore } = mount()
  view.rerender({ ...facts, selectMode: true, selectedId: 'b' })
  view.rerender({ ...facts, visible: false, selectedId: 'b' })
  view.rerender({ ...facts, selectedId: 'b' })
  expect(restore).not.toHaveBeenCalled()
  view.rerender({ ...facts, query: '' })
  expect(restore).toHaveBeenCalledExactlyOnceWith(row, false)
})

it('初读不重搜，已有清单换版或读失败后恢复才重搜，切走时不读', async () => {
  vi.useFakeTimers()
  try {
    const { view, facts, deps } = mount({ listVersion: null })
    const update = async (listVersion: unknown, visible = true) => {
      await act(async () => view.rerender({ ...facts, listVersion, visible }))
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS)
    })
    expect(deps.search).toHaveBeenCalledTimes(1)
    await update(LIST_VERSION)
    expect(deps.search).toHaveBeenCalledTimes(1)
    await update(['v2'])
    expect(deps.search).toHaveBeenCalledTimes(2)
    await update(null)
    expect(deps.search).toHaveBeenCalledTimes(2)
    await update(['v3'])
    expect(deps.search).toHaveBeenCalledTimes(3)
    await update(['v4'], false)
    expect(deps.search).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
  }
})

describe('useTabSearch · 子会话打开', () => {
  it('查询词变化作废待开的孩子：同一拍里导航解锁也不开旧命中', async () => {
    vi.useFakeTimers()
    try {
      const m = mount()
      await act(async () => {
        vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS)
        await Promise.resolve()
      })
      await act(async () => {
        await Promise.resolve()
      })
      // 自动选中会话 id 命中：排上孩子，但导航保持在保持期里，还没发打开请求。
      expect(m.select).toHaveBeenCalled()
      expect(m.openChild).not.toHaveBeenCalled()

      m.view.rerender({ ...m.facts, query: 'nomatch', canNavigate: true })
      await act(async () => {
        await Promise.resolve()
      })
      expect(m.openChild).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
