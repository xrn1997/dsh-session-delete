// 检索结果视图（`src/client/search/search-results.tsx`）：两区分开、按会话收行、状态行、键盘与空/失败态。
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  resultRowsOf, SearchResults, ROW_SNIPPET_LIMIT, type SearchResultsProps,
} from '../../../src/client/search/search-results.js'
import { zhTranslate, type Translate } from '../../../src/client/core/copy.js'
import type { SearchBodyHitWire, SearchPageWire, SearchTitleHitWire } from '../../../src/shared/wire.js'
import type { SearchController } from '../../../src/client/search/use-search.js'

const t = zhTranslate

const bodyHit = (groupId: string, over: Partial<SearchBodyHitWire> = {}): SearchBodyHitWire => ({
  rowId: groupId,
  groupId,
  kind: 'body',
  role: 'user',
  time: 1,
  messageIndex: 0,
  snippet: '…附件…',
  ranges: [[1, 3]],
  isChild: false,
  ...over,
})

const titleHit = (groupId: string, over: Partial<SearchTitleHitWire> = {}): SearchTitleHitWire => ({
  rowId: groupId,
  groupId,
  kind: 'title',
  snippet: '…附件…',
  ranges: [[1, 3]],
  isChild: false,
  ...over,
})

const page = (over: Partial<SearchPageWire> = {}): SearchPageWire => ({
  titleHits: [], bodyHits: [], cursor: null, scanned: 0, total: 0, skipped: [], ...over,
})

function controllerOf(pageValue: SearchPageWire, over: Partial<SearchController> = {}): SearchController {
  return {
    state: { status: 'ready', page: pageValue, paging: false, pagingFailure: null, query: '附件', version: 1 },
    query: '附件',
    resultQuery: '附件',
    loadMore: () => undefined,
    refresh: () => undefined,
    ...over,
  }
}

const titleOf = (groupId: string): string | null => {
  const titles: Record<string, string> = { r1: '竞品调研', r2: '基线', r3: '收到确认' }
  return titles[groupId] ?? null
}

describe('resultRowsOf', () => {
  it('标题命中一行一条、正文命中按会话收成一行', () => {
    const rows = resultRowsOf(page({
      titleHits: [titleHit('r1')],
      bodyHits: [
        bodyHit('r2', { messageIndex: 0 }),
        bodyHit('r2', { messageIndex: 3 }),
        bodyHit('r3', { messageIndex: 1 }),
      ],
    }), titleOf)
    expect(rows.map((row) => row.key)).toEqual(['title:r1', 'body:r2', 'body:r3'])
    const bodyRow = rows[1]
    expect(bodyRow?.kind === 'body' ? bodyRow.hits.map((hit) => hit.messageIndex) : []).toEqual([0, 3])
  })

  it('清单里没有对应行的命中整行丢弃（raw 快照与已对账清单的差异不凭空造行）', () => {
    const rows = resultRowsOf(page({ bodyHits: [bodyHit('不存在')] }), titleOf)
    expect(rows).toEqual([])
  })

  it('同一会话既标题命中又正文命中时是两行（前缀分家）', () => {
    const rows = resultRowsOf(page({
      titleHits: [titleHit('r1')],
      bodyHits: [bodyHit('r1', { messageIndex: 2 })],
    }), titleOf)
    expect(rows.map((row) => row.key)).toEqual(['title:r1', 'body:r1'])
  })

  it('正文行只要有孩子命中就标子会话', () => {
    const rows = resultRowsOf(page({
      bodyHits: [bodyHit('r2', { messageIndex: 0 }), bodyHit('r2', { messageIndex: 1, isChild: true, rowId: 'kid' })],
    }), titleOf)
    const bodyRow = rows[0]
    expect(bodyRow?.kind === 'body' ? bodyRow.isChild : null).toBe(true)
  })
})

/** 直渲面：结果行本由面板的检索接线算好交进来，这里用同一份 `resultRowsOf` 造，只保留 `titleOf` 作夹具。 */
function Results({
  titleOf: lookup = titleOf,
  ...props
}: Omit<SearchResultsProps, 'rows'> & { readonly titleOf?: (groupId: string) => string | null }) {
  const state = props.controller.state
  const rows = state.status === 'ready' ? resultRowsOf(state.page, lookup) : []
  return <SearchResults {...props} rows={rows} />
}

describe('SearchResults', () => {
  it('标题区与正文区分开渲染，标题行带「标题」标签', () => {
    render(
      <Results
        controller={controllerOf(page({
          titleHits: [titleHit('r1', { snippet: '竞品调研', ranges: [] })],
          bodyHits: [bodyHit('r2', { messageIndex: 0 })],
        }))}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    expect(screen.getByText(t('search.titleSection'))).toBeInTheDocument()
    expect(screen.getByText(t('search.bodySection'))).toBeInTheDocument()
    expect(screen.getByText(t('search.tag.title'))).toBeInTheDocument()
  })

  it('正文行的摘录里命中词包成 mark，且一行最多两条摘录', () => {
    const { container } = render(
      <Results
        controller={controllerOf(page({
          bodyHits: [bodyHit('r2', { messageIndex: 0 }), bodyHit('r2', { messageIndex: 1 }), bodyHit('r2', { messageIndex: 2 })],
        }))}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    const row = container.querySelector('[data-search-row="body:r2"]')
    expect(row?.querySelectorAll('[data-dsh-session-delete="search-snippet"]')).toHaveLength(ROW_SNIPPET_LIMIT)
    expect(row?.querySelector('mark')?.textContent).toBe('附件')
    // 三处命中 ⇒ 行上标「3 处」
    expect(row?.textContent).toContain(t('search.hit.count', { count: 3 }))
  })

  it('正文行的标题不做高亮（摘录区间不能套到标题上），摘要按会话去重', () => {
    const { container } = render(
      <Results
        controller={controllerOf(page({
          titleHits: [titleHit('r1', { snippet: '竞品调研', ranges: [] })],
          bodyHits: [bodyHit('r1', { messageIndex: 0 }), bodyHit('r2', { messageIndex: 0 })],
        }))}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    const bodyRow = container.querySelector('[data-search-row="body:r1"]')
    // 标题格里没有 mark，摘录里才有
    const titleCell = bodyRow?.querySelector('[role="gridcell"] > span > span')
    expect(titleCell?.querySelector('mark')).toBeNull()
    expect(bodyRow?.querySelectorAll('mark').length).toBe(1)
    // 两行、两个会话（r1 同时出现在两个区里也只算一个会话）
    expect(screen.getByText(t('search.summary', { sessions: 2, hits: 3 }))).toBeInTheDocument()
  })

  it('标题行画命中摘录本身（服务端 ranges 属于那一串），且不再重复一条摘录行', () => {
    const longTitle = `…${'前'.repeat(20)}附件${'后'.repeat(20)}…`
    const { container } = render(
      <Results
        controller={controllerOf(page({
          titleHits: [titleHit('r1', { snippet: longTitle, ranges: [[21, 23]] })],
        }))}
        titleOf={() => '完全不同的显示名'}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    const row = container.querySelector('[data-search-row="title:r1"]')
    // 标题行渲染的是命中摘录（不是 titleOf 的显示名）：ranges 只对得上摘录。
    expect(row?.textContent).toContain(longTitle)
    expect(row?.textContent).not.toContain('完全不同的显示名')
    expect(row?.querySelector('mark')?.textContent).toBe('附件')
    expect(row?.querySelectorAll('[data-dsh-session-delete="search-snippet"]')).toHaveLength(0)
  })

  it('结果区按 Esc 清空检索（从结果行拿焦点也生效）', () => {
    const onClearQuery = vi.fn()
    const { container } = render(
      <Results
        controller={controllerOf(page({ bodyHits: [bodyHit('r2')] }))}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={onClearQuery}
        t={t}
      />,
    )
    const grid = container.querySelector('[role="grid"]')
    if (grid === null) throw new Error('夹具脱节：应有结果 grid')
    fireEvent.keyDown(grid, { key: 'Escape' })
    expect(onClearQuery).toHaveBeenCalledTimes(1)
  })

  it('扫描未完成时给显式「继续检索」入口（鼠标 / 触屏也能翻页），扫完即收', () => {
    const loadMore = vi.fn()
    const scanning = render(
      <Results
        controller={{ ...controllerOf(page({ cursor: 'c1', scanned: 4, total: 9 })), loadMore }}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    fireEvent.click(screen.getByText(t('search.loadMore')))
    expect(loadMore).toHaveBeenCalledTimes(1)
    scanning.unmount()

    render(
      <Results
        controller={controllerOf(page({ cursor: null, scanned: 9, total: 9 }))}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    expect(screen.queryByText(t('search.loadMore'))).toBeNull()
  })

  it('扫描未完成时显示进度行，扫完不显示', () => {
    const scanning = render(
      <Results
        controller={controllerOf(page({ cursor: 'c1', scanned: 4, total: 9 }))}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    expect(screen.getByText(t('search.scanning', { done: 4, total: 9 }))).toBeInTheDocument()
    scanning.unmount()

    render(
      <Results
        controller={controllerOf(page({ cursor: null, scanned: 9, total: 9 }))}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    expect(screen.queryByText(t('search.scanning', { done: 9, total: 9 }))).toBeNull()
  })

  it('有跳过的会话时单独一行说「未参与检索」并带原因', () => {
    render(
      <Results
        controller={controllerOf(page({
          skipped: [
            { rowId: 'r2', groupId: 'r2', reason: 'unreadable' },
            { rowId: 'r3', groupId: 'r3', reason: 'too-large' },
          ],
        }))}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    const line = screen.getByText(/未参与检索/)
    expect(line.textContent).toContain('读不出日志 1')
    expect(line.textContent).toContain('日志太大 1')
  })

  it('a11y：rowcount 含两个区头；点行把焦点还给容器；选中行滚进视口', () => {
    const scrollIntoView = vi.fn()
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    // jsdom 没有实现 scrollIntoView：替身只用来钉「选中变化时会调用它」。
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: scrollIntoView })
    try {
      const { container } = render(
        <Results
          controller={controllerOf(page({
            titleHits: [titleHit('r1')],
            bodyHits: [bodyHit('r2')],
          }), {})}
          titleOf={titleOf}
          selectedKey="body:r2"
          onSelect={() => undefined}
          onOpenDetail={() => undefined}
          onClearQuery={() => undefined}
          t={t}
        />,
      )
      const grid = container.querySelector('[role="grid"]')
      if (grid === null) throw new Error('夹具脱节：应有结果 grid')
      // 两行 + 标题区头 + 正文区头
      expect(grid.getAttribute('aria-rowcount')).toBe('4')
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
      const row = container.querySelector('[data-search-row="body:r2"]') as HTMLElement
      fireEvent.click(row)
      expect(document.activeElement).toBe(grid)
    } finally {
      if (original === undefined) delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
      else Object.defineProperty(Element.prototype, 'scrollIntoView', original)
    }
  })

  it('清单未就绪时给「无法对齐」的独立状态，不折成「没有找到」', () => {
    render(
      <Results
        controller={controllerOf(page())}
        titleOf={() => null}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        listReady={false}
        t={t}
      />,
    )
    expect(screen.getByText(t('search.listNotReady'))).toBeInTheDocument()
    expect(screen.queryByText(t('search.empty.title', { query: '附件' }))).toBeNull()
    // 对齐不上时不出摘要：0 个会话 / 0 处命中只会把「读不出」折成「没有」。
    expect(document.querySelector('[data-dsh-session-delete="search-summary"]')).toBeNull()
  })

  it('空结果落空态，不折成「回收站为空」', () => {
    render(
      <Results
        controller={controllerOf(page())}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    expect(screen.getByText(t('search.empty.title', { query: '附件' }))).toBeInTheDocument()
    expect(screen.getByText(t('search.empty.hint'))).toBeInTheDocument()
  })

  it('失败落失败态，带原文与重试', () => {
    const refresh = vi.fn()
    render(
      <Results
        controller={controllerOf(page(), { state: { status: 'failed', message: '读不出日志' }, refresh })}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    expect(screen.getByText('读不出日志')).toBeInTheDocument()
    fireEvent.click(screen.getByText(t('common.retry')))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('续页失败：保留已加载结果，底部出原文与重试（重试发同一游标）', () => {
    const loadMore = vi.fn()
    const failedPage = page({ bodyHits: [bodyHit('r2')], cursor: 'c1', total: 2 })
    render(
      <Results
        controller={controllerOf(failedPage, {
          loadMore,
          state: { status: 'ready', page: failedPage, paging: false, pagingFailure: '续页读不出', query: '附件', version: 1 },
        })}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    expect(screen.getByText(t('search.pagingFailed', { message: '续页读不出' }))).toBeInTheDocument()
    expect(screen.getByText(t('search.bodySection'))).toBeInTheDocument()
    fireEvent.click(screen.getByText(t('common.retry')))
    expect(loadMore).toHaveBeenCalledTimes(1)
  })

  it('游标失效：保留已得结果，出「结果可能不完整」与重新检索', () => {
    const refresh = vi.fn()
    const incompletePage = page({ bodyHits: [bodyHit('r2')], incomplete: true })
    render(
      <Results
        controller={controllerOf(incompletePage, { refresh })}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    expect(screen.getByText(t('search.incomplete'))).toBeInTheDocument()
    fireEvent.click(screen.getByText(t('search.incomplete.retry')))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('点行选中；双击打开详情', () => {
    const onSelect = vi.fn()
    const onOpenDetail = vi.fn()
    const { container } = render(
      <Results
        controller={controllerOf(page({ bodyHits: [bodyHit('r2')] }))}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={onSelect}
        onOpenDetail={onOpenDetail}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    const row = container.querySelector('[data-search-row="body:r2"]')
    if (row === null) throw new Error('夹具脱节：应当有正文结果行')
    fireEvent.click(row)
    expect(onSelect).toHaveBeenCalledTimes(1)
    fireEvent.doubleClick(row)
    expect(onOpenDetail).toHaveBeenCalledTimes(1)
  })

  it('选中行标 aria-selected 且容器指 aria-activedescendant', () => {
    const { container } = render(
      <Results
        controller={controllerOf(page({ bodyHits: [bodyHit('r2')] }))}
        titleOf={titleOf}
        selectedKey="body:r2"
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    const row = container.querySelector('[data-search-row="body:r2"]')
    expect(row?.getAttribute('aria-selected')).toBe('true')
    expect(row?.getAttribute('tabindex')).toBe('-1')
    const grid = container.querySelector('[role="grid"]')
    expect(grid?.getAttribute('tabindex')).toBe('0')
    expect(grid?.getAttribute('aria-activedescendant')).toBe(`sd-search-row-body:r2`)
  })

  it('↑↓ 跨区移动、Enter 打开详情', () => {
    const onSelect = vi.fn()
    const onOpenDetail = vi.fn()
    const loadMore = vi.fn()
    const { container } = render(
      <Results
        controller={controllerOf(page({
          titleHits: [titleHit('r1', { snippet: '竞品调研', ranges: [] })],
          bodyHits: [bodyHit('r2', { messageIndex: 0 })],
          cursor: 'c1',
        }), { loadMore })}
        titleOf={titleOf}
        selectedKey="title:r1"
        onSelect={onSelect}
        onOpenDetail={onOpenDetail}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    const grid = container.querySelector('[role="grid"]')
    if (grid === null) throw new Error('夹具脱节：应当有结果 grid')
    fireEvent.keyDown(grid, { key: 'ArrowDown' })
    expect(onSelect).toHaveBeenCalledTimes(1)
    // 从标题行（第 0 行）向下到正文行
    expect((onSelect.mock.calls[0]?.[0] as { key: string }).key).toBe('body:r2')

    fireEvent.keyDown(grid, { key: 'Enter' })
    expect(onOpenDetail).toHaveBeenCalledTimes(1)
    expect(loadMore).not.toHaveBeenCalled()
  })

  it('方向键只走 onMove（移光标）；没有 onMove 才回退 onSelect', () => {
    const onSelect = vi.fn()
    const onMove = vi.fn()
    const { container, rerender } = render(
      <Results
        controller={controllerOf(page({
          titleHits: [titleHit('r1', { snippet: '竞品调研', ranges: [] })],
          bodyHits: [bodyHit('r2', { messageIndex: 0 })],
        }))}
        titleOf={titleOf}
        selectedKey="title:r1"
        onSelect={onSelect}
        onMove={onMove}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    const grid = container.querySelector('[role="grid"]')
    if (grid === null) throw new Error('夹具脱节：应当有结果 grid')
    fireEvent.keyDown(grid, { key: 'ArrowDown' })
    expect(onMove).toHaveBeenCalledTimes(1)
    expect(onSelect).not.toHaveBeenCalled()
    rerender(
      <Results
        controller={controllerOf(page({ bodyHits: [bodyHit('r2', { messageIndex: 0 })] }))}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={onSelect}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    const grid2 = container.querySelector('[role="grid"]')
    if (grid2 === null) throw new Error('夹具脱节：应当有结果 grid')
    fireEvent.keyDown(grid2, { key: 'ArrowDown' })
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('已选中最后一行时再按下 ⇒ 续页', () => {
    const loadMore = vi.fn()
    const { container } = render(
      <Results
        controller={controllerOf(page({
          titleHits: [titleHit('r1', { snippet: '竞品调研', ranges: [] })],
          bodyHits: [bodyHit('r2', { messageIndex: 0 })],
          cursor: 'c1',
        }), { loadMore })}
        titleOf={titleOf}
        selectedKey="body:r2"
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    const grid = container.querySelector('[role="grid"]')
    if (grid === null) throw new Error('夹具脱节：应当有结果 grid')
    fireEvent.keyDown(grid, { key: 'ArrowDown' })
    expect(loadMore).toHaveBeenCalledTimes(1)
  })

  it('焦点在摘录按钮上按 Enter 不劫持为打开整本详情', () => {
    const onOpenDetail = vi.fn()
    const { container } = render(
      <Results
        controller={controllerOf(page({
          bodyHits: [bodyHit('r2', { messageIndex: 0 })],
        }))}
        titleOf={titleOf}
        selectedKey="body:r2"
        onSelect={() => undefined}
        onOpenDetail={onOpenDetail}
        onClearQuery={() => undefined}
        t={t}
      />,
    )
    const snippetBtn = container.querySelector('[data-dsh-session-delete="search-snippet"]')
    if (snippetBtn === null) throw new Error('夹具脱节：应当有摘录按钮')
    fireEvent.keyDown(snippetBtn, { key: 'Enter' })
    expect(onOpenDetail).not.toHaveBeenCalled()
  })

  it('英文 locale 下 skipped 说明使用半角括号，不混入中文标点', () => {
    const enMock: Translate = (key, params) => {
      if (key === 'search.skipped.unreadable') return 'log unreadable'
      if (key === 'search.skipped.tooLarge') return 'log too large'
      if (key === 'search.skipped.withReasons') {
        return `${String(params?.count)} sessions were not searched (${String(params?.reasons)})`
      }
      return t(key, params)
    }
    render(
      <Results
        controller={controllerOf(page({
          bodyHits: [bodyHit('r2', { messageIndex: 0 })],
          skipped: [
            { rowId: 'x1', groupId: 'x1', reason: 'unreadable' },
            { rowId: 'x2', groupId: 'x2', reason: 'too-large' },
          ],
        }))}
        titleOf={titleOf}
        selectedKey={null}
        onSelect={() => undefined}
        onOpenDetail={() => undefined}
        onClearQuery={() => undefined}
        t={enMock}
      />,
    )
    const skipped = screen.getByText('2 sessions were not searched (log unreadable 1 · log too large 1)')
    expect(skipped).toBeInTheDocument()
    expect(skipped.textContent).not.toMatch(/[（）]/)
  })
})