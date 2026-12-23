/**
 * 检索接线（`use-tab-search.ts`）的子会话打开门：查询词一变，待开的命中就不再属于眼前的结果；
 * 哪怕同一拍里详情导航刚解锁，也不许把旧孩子写进右栏。
 */
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SEARCH_DEBOUNCE_MS } from '../../../../src/client/features/search/use-search.js'
import { useTabSearch, type TabSearchFacts } from '../../../../src/client/features/trash/use-tab-search.js'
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
}

function mount(over: Overrides = {}) {
  const deps = createFakeRemote({
    search: vi.fn(async () => remoteOk(CHILD_PAGE)),
  })
  const row = { id: 'a', title: '竞品调研' }
  const openChild = vi.fn(async () => ({ kind: 'opened' as const }))
  const select = vi.fn()
  const facts: TabSearchFacts<typeof row, null> = {
    deps: { search: deps.search, searchPreview: deps.searchPreview },
    scope: 'trash',
    query: over.query ?? 'b8aa2680',
    onQuery: () => {},
    selectMode: false,
    split: true,
    previewMounted: true,
    listVersion: LIST_VERSION,
    rowOfGroup: () => row,
    titleOfGroup: () => '竞品调研',
    select,
    capture: () => null,
    restore: () => null,
    persist: { read: () => null, write: () => {} },
    enterNarrow: () => {},
    childOfTarget: () => null,
    childNeedsParentDetail: false,
    detailSubjectId: null,
    detailFailed: false,
    canNavigate: over.canNavigate ?? false,
    selectedId: 'a',
    openChild,
    t: zhTranslate,
  }
  const view = renderHook((props: TabSearchFacts<typeof row, null>) => useTabSearch(props), { initialProps: facts })
  return { view, facts, openChild, select }
}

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
