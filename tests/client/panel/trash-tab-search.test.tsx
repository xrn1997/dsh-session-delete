// 回收站档的检索接线（`src/client/panel/trash-tab.tsx`）：检索框、结果视图替换清单、命中预览、动作按组根、
// 写后重跑、清空还原、⌘K / Esc。
//
// 宽档用断点替身（jsdom 没有真实布局，见 `support/observe-width.ts`）；检索两段与 `/apply` 由假远端驱动。
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TrashPanel } from '../../../src/client/panel/trash-panel.js'
import type { SearchPageWire, SearchPreviewWire, TrashEntryWire, TrashRowWire } from '../../../src/shared/wire.js'
import type { TrashDetailLike } from '../../../src/client/core/remote.js'
import { zhTranslate } from '../../../src/client/core/copy.js'
import { installWidthObserver, type WidthObserver } from '../support/observe-width.js'
import { createFakeRemote, remoteOk, type FakeRemote } from '../support/fake-remote.js'

const row = (id: string, title: string): TrashRowWire => ({
  id, sessionId: `session-${id}`, projectDir: '--p--', workspaceId: 'ws',
  wasArchived: false, deletedAt: 1, sizeBytes: 1024, releaseBytes: 1024, title,
})

const rows = [row('a', '竞品调研'), row('b', '基线')]

const detailOf = (entryId: string): TrashDetailLike => ({
  entryId, cwd: 'C:/p', createdAt: 1, lastActivity: 2, logTitle: '', models: [],
  turnCount: 0, userMessageCount: 1, assistantMessageCount: 1, toolCallCount: 0, injectedCount: 0,
  blocks: [{ kind: 'user', id: '0', time: 1, text: '这条详情里的正文', truncated: false, attachments: [] }],
  olderCursor: null,
})

const page = (over: Partial<SearchPageWire> = {}): SearchPageWire => ({
  titleHits: [], bodyHits: [], cursor: null, scanned: 2, total: 2, skipped: [], ...over,
})

/** 假件的命中序：a 两处、b 一处、kid 一处（与 HIT_PAGE 的摘录一致）。 */
const PREVIEW_HITS: Record<string, readonly number[]> = { a: [0, 1], b: [0], kid: [0] }

const previewOf = (rowId: string, messageIndex = 0): SearchPreviewWire => {
  const hits = PREVIEW_HITS[rowId] ?? [0]
  const at = Math.max(0, hits.indexOf(messageIndex))
  return {
    groupId: rowId,
    rowId,
    hitIndex: at,
    hitCount: hits.length,
    previousHitMessageIndex: hits[at - 1] ?? null,
    nextHitMessageIndex: hits[at + 1] ?? null,
    messages: [{
      messageIndex, role: 'user', time: 1, text: '正文里提到附件',
      truncated: false, isHit: true, ranges: [[4, 6]],
    }],
  }
}

/** 检索命中的一页：a 标题命中 + a 的正文命中（两处）+ b 的正文命中（一处）。 */
const HIT_PAGE = page({
  titleHits: [{
    rowId: 'a', groupId: 'a', kind: 'title',
    snippet: '竞品调研', ranges: [], isChild: false,
  }],
  bodyHits: [
    { rowId: 'a', groupId: 'a', kind: 'body', role: 'user', time: 1, messageIndex: 0, snippet: '…附件…', ranges: [[2, 4]], isChild: false },
    { rowId: 'a', groupId: 'a', kind: 'body', role: 'assistant', time: 2, messageIndex: 1, snippet: '…再提附件…', ranges: [[3, 5]], isChild: false },
    { rowId: 'b', groupId: 'b', kind: 'body', role: 'user', time: 3, messageIndex: 0, snippet: '…附件…', ranges: [[2, 4]], isChild: false },
  ],
})

function makeDeps(over: Partial<FakeRemote> = {}): FakeRemote {
  return createFakeRemote({
    // 与真通道一致：每次 `/list` 都交回新数组（写后重读的「清单换了一版」靠对象身份识别）。
    list: vi.fn(async () => remoteOk([...rows])),
    detail: vi.fn(async (entryId: string) => remoteOk(detailOf(entryId))),
    search: vi.fn(async () => remoteOk(HIT_PAGE)),
    searchPreview: vi.fn(async (input) => remoteOk(previewOf(input.rowId, input.messageIndex))),
    ...over,
  })
}

async function renderWide(deps: FakeRemote) {
  const observer: WidthObserver = installWidthObserver()
  const view = render(<TrashPanel deps={deps} />)
  act(() => { observer.pump(1200) })
  await screen.findAllByText('竞品调研')
  return view
}

/** 输入检索词并等结果落地（去抖 250ms 由真实计时器走：`findBy*` 会等）。 */
async function typeSearch(term: string): Promise<void> {
  const input = screen.getByRole('searchbox')
  fireEvent.change(input, { target: { value: term } })
  await waitFor(() => {
    const landed = document.querySelector(
      '[data-dsh-session-delete="search-results"], [data-dsh-session-delete="search-failed"]',
    )
    expect(landed).not.toBeNull()
  })
}

describe('回收站档 · 检索接线', () => {
  it('工具行有检索框；输入后清单换成结果视图（标题区 + 正文区）', async () => {
    const deps = makeDeps()
    await renderWide(deps)
    expect(screen.getByRole('searchbox')).toBeInTheDocument()
    await typeSearch('附件')
    expect(deps.search).toHaveBeenCalledWith(expect.objectContaining({ scope: 'trash', query: '附件' }), expect.any(AbortSignal))
    expect(screen.getByText('标题命中')).toBeInTheDocument()
    expect(screen.getByText('正文命中')).toBeInTheDocument()
    // 清单的分组视图退场（结果区里没有项目组头）
    expect(screen.getByRole('button', { name: '全部折叠' })).toBeInTheDocument()
  })

  it('多选态下检索框退场；退出多选后回来', async () => {
    await renderWide(makeDeps())
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    await waitFor(() => { expect(screen.queryByRole('searchbox')).toBeNull() })
    fireEvent.click(screen.getByRole('button', { name: '退出多选' }))
    await waitFor(() => { expect(screen.getByRole('searchbox')).toBeInTheDocument() })
  })

  it('选中正文命中行后右栏是命中预览（不是详情），并显示位置', async () => {
    const deps = makeDeps()
    await renderWide(deps)
    await typeSearch('附件')
    // 自动选中第一条结果（标题行）⇒ 右栏是详情；选正文行 ⇒ 预览
    const bodyRow = document.querySelector('[data-search-row="body:a"]')
    if (bodyRow === null) throw new Error('夹具脱节：应当有 body:a 结果行')
    fireEvent.click(bodyRow)
    await screen.findByText(/命中预览 · 第 1 \/ 2 处/)
    expect(deps.searchPreview).toHaveBeenCalledWith(expect.objectContaining({ rowId: 'a', messageIndex: 0 }), expect.any(AbortSignal))
  })

  it('恢复动作作用于组根（整组），成功后重跑检索', async () => {
    const deps = makeDeps()
    await renderWide(deps)
    await typeSearch('附件')
    const bodyRow = document.querySelector('[data-search-row="body:a"]')
    if (bodyRow === null) throw new Error('夹具脱节：应当有 body:a 结果行')
    fireEvent.click(bodyRow)
    await screen.findByText('恢复这条会话')

    const before = (deps.search as ReturnType<typeof vi.fn>).mock.calls.length
    fireEvent.click(screen.getByText('恢复这条会话'))
    await waitFor(() => { expect(deps.applyOutcomes).toHaveBeenCalled() })
    // 动作的 id 是**组根条目 id**（a），不是命中消息的 rowId
    expect(deps.applyOutcomes).toHaveBeenCalledWith('restore', ['a'])
    await waitFor(() => {
      expect((deps.search as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(before)
    })
  })

  it('标题命中行选中时右栏是正常详情，打开的是那条的详情', async () => {
    const deps = makeDeps({ search: vi.fn(async () => remoteOk(page({ titleHits: HIT_PAGE.titleHits }))) })
    await renderWide(deps)
    await typeSearch('竞品')
    const titleRow = document.querySelector('[data-search-row="title:a"]')
    if (titleRow === null) throw new Error('夹具脱节：应当有 title:a 结果行')
    fireEvent.click(titleRow)
    // 标题行不走命中预览：右栏是详情投影（内容在不在才是判据；同一行可能挂载时已读过）
    await screen.findByText('这条详情里的正文')
    expect(screen.queryByText(/命中预览 · 第/)).toBeNull()
  })

  it('清空检索回到清单，原来的选中行与详情还在', async () => {
    await renderWide(makeDeps())
    // 先在清单里选中 b（宽档里同一个标题会出现在清单行与详情头两处，点清单那一处）
    const baseline = await screen.findAllByText('基线')
    fireEvent.click(baseline[0] as HTMLElement)
    await screen.findByText('这条详情里的正文')
    await typeSearch('附件')
    expect(document.querySelector('[data-search-row="body:a"]')).not.toBeNull()
    fireEvent.click(screen.getByLabelText('清除检索'))
    await waitFor(() => { expect(screen.queryByText('正文命中')).toBeNull() })
    // 清单回来，选中仍是 b（详情读的是 b；检索期间的自动选中必须还原，不能把 b 留在 a 上）
    expect((await screen.findAllByText('基线')).length).toBeGreaterThan(0)
    expect(document.querySelector('[data-entry-id="b"][aria-selected="true"]')).not.toBeNull()
    expect(screen.getByText('这条详情里的正文')).toBeInTheDocument()
  })

  it('窄档从详情里输入检索：先退回清单；清空后详情还原', async () => {
    const deps = makeDeps()
    const observer: WidthObserver = installWidthObserver()
    render(<TrashPanel deps={deps} />)
    act(() => { observer.pump(400) })
    await screen.findAllByText('竞品调研')
    fireEvent.click(document.querySelector('[data-entry-id="a"]') as HTMLElement)
    await screen.findByText('这条详情里的正文')
    await typeSearch('附件')
    // 结果列在眼前（详情先让位），清空后回到刚才那条详情。
    await screen.findByText('正文命中')
    expect(document.querySelector('[data-dsh-session-delete="search-results"]')).not.toBeNull()
    fireEvent.click(screen.getByLabelText('清除检索'))
    await screen.findByText('这条详情里的正文')
  })

  it('切档往返后清空检索仍还原进入检索前的选中（还原点住面板壳）', async () => {
    const deps = makeDeps()
    await renderWide(deps)
    const baseline = screen.getAllByText('基线')
    fireEvent.click(baseline[0] as HTMLElement)
    await screen.findByText('这条详情里的正文')
    await typeSearch('附件')
    fireEvent.click(screen.getByLabelText('归档'))
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-session-delete="archive-toolbar"]')).not.toBeNull()
    })
    fireEvent.click(screen.getByLabelText('回收站'))
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-session-delete="trash-toolbar"]')).not.toBeNull()
    })
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-session-delete="search-results"]')).not.toBeNull()
    })
    fireEvent.click(screen.getByLabelText('清除检索'))
    await waitFor(() => {
      expect(document.querySelector('[data-entry-id="b"][aria-selected="true"]')).not.toBeNull()
    })
    await screen.findByText('这条详情里的正文')
  })

  it('⌘K 聚焦检索框；Esc 清空检索', async () => {
    await renderWide(makeDeps())
    const input = screen.getByRole('searchbox')
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    expect(document.activeElement).toBe(input)
    await typeSearch('附件')
    fireEvent.keyDown(input, { key: 'Escape' })
    await waitFor(() => { expect(screen.queryByText('正文命中')).toBeNull() })
    expect(screen.getByRole('searchbox')).toHaveValue('')
  })

  it('检索态点「多选」先清空检索：结果视图退场、清单与检索框可用', async () => {
    await renderWide(makeDeps())
    await typeSearch('附件')
    expect(document.querySelector('[data-dsh-session-delete="search-results"]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-session-delete="search-results"]')).toBeNull()
    })
    // 检索框退场（多选态不并存），清单行回来（可勾选）
    expect(screen.queryByRole('searchbox')).toBeNull()
    await screen.findAllByText('竞品调研')
    fireEvent.click(screen.getByRole('button', { name: '退出多选' }))
    await waitFor(() => { expect(screen.getByRole('searchbox')).toHaveValue('') })
  })

  it('窄档：单击正文行下钻到命中预览，预览页「返回清单」回到结果', async () => {
    const deps = makeDeps()
    const observer: WidthObserver = installWidthObserver()
    render(<TrashPanel deps={deps} />)
    act(() => { observer.pump(400) })
    await screen.findAllByText('竞品调研')
    await typeSearch('附件')
    fireEvent.click(document.querySelector('[data-search-row="body:a"]') as HTMLElement)
    await screen.findByText('← 返回清单')
    expect(screen.getByText('恢复这条会话')).toBeInTheDocument()
    fireEvent.click(screen.getByText('← 返回清单'))
    await waitFor(() => {
      expect(document.querySelector('[data-search-row="body:a"]')).not.toBeNull()
    })
    expect(screen.getByRole('searchbox')).toHaveValue('附件')
  })

  it('子会话命中：在完整详情中打开的是孩子视图，不是父的详情', async () => {
    const child: TrashEntryWire = {
      id: 'kid', sessionId: 'session-kid', projectDir: '--p--', workspaceId: 'ws',
      wasArchived: false, deletedAt: 1, title: '子会话', sizeBytes: 10, parentEntryId: 'p',
    }
    const deps = makeDeps({
      list: vi.fn(async () => remoteOk([row('p', '父会话')])),
      detail: vi.fn(async (entryId: string) => remoteOk(
        entryId === 'p' ? { ...detailOf('p'), subagents: [child] } : detailOf('kid'),
      )),
      search: vi.fn(async () => remoteOk(page({
        bodyHits: [{
          rowId: 'kid', groupId: 'p', kind: 'body', role: 'user', time: 1, messageIndex: 0,
          snippet: '…附件…', ranges: [[2, 4]], isChild: true,
        }],
      }))),
      searchPreview: vi.fn(async (input) => remoteOk({ ...previewOf(input.rowId, input.messageIndex), groupId: 'p' })),
    })
    const observer: WidthObserver = installWidthObserver()
    render(<TrashPanel deps={deps} />)
    act(() => { observer.pump(1200) })
    await screen.findAllByText('父会话')
    await typeSearch('附件')
    const bodyRow = document.querySelector('[data-search-row="body:p"]')
    if (bodyRow === null) throw new Error('夹具脱节：应当有 body:p 结果行')
    fireEvent.click(bodyRow)
    await screen.findByText('在完整详情中打开')
    fireEvent.click(screen.getByText('在完整详情中打开'))
    // 先读父（拿孩子行），再切孩子视图：打开的是孩子那条会话。
    await waitFor(() => { expect(deps.detail).toHaveBeenCalledWith('kid') })
    expect(screen.getByRole('searchbox')).toHaveValue('')
  })

  it('子会话命中不在父详情摘要里：出明确提示，不静默停在父详情', async () => {
    const deps = makeDeps({
      list: vi.fn(async () => remoteOk([row('p', '父会话')])),
      // 父详情没有 subagents 段：命中所在的孩子不在摘要里（上限外 / 已被写走）。
      detail: vi.fn(async (entryId: string) => remoteOk(entryId === 'p' ? detailOf('p') : detailOf('kid'))),
      search: vi.fn(async () => remoteOk(page({
        bodyHits: [{
          rowId: 'kid', groupId: 'p', kind: 'body', role: 'user', time: 1, messageIndex: 0,
          snippet: '…附件…', ranges: [[2, 4]], isChild: true,
        }],
      }))),
    })
    const observer: WidthObserver = installWidthObserver()
    render(<TrashPanel deps={deps} />)
    act(() => { observer.pump(1200) })
    await waitFor(() => { expect(document.querySelector('[data-entry-id="p"]')).not.toBeNull() })
    await typeSearch('附件')
    fireEvent.click(document.querySelector('[data-search-row="body:p"]') as HTMLElement)
    await screen.findByText('在完整详情中打开')
    fireEvent.click(screen.getByText('在完整详情中打开'))
    expect(await screen.findByText(zhTranslate('search.childMissing'))).toBeInTheDocument()
  })

  it('清空检索还原进入前的孩子视图', async () => {
    const child: TrashEntryWire = {
      id: 'kid', sessionId: 'session-kid', projectDir: '--p--', workspaceId: 'ws',
      wasArchived: false, deletedAt: 1, title: '孩子会话', sizeBytes: 10, parentEntryId: 'p',
    }
    const deps = makeDeps({
      list: vi.fn(async () => remoteOk([row('p', '父会话')])),
      detail: vi.fn(async (entryId: string) => remoteOk(
        entryId === 'p' ? { ...detailOf('p'), subagents: [child] } : detailOf('kid'),
      )),
      search: vi.fn(async () => remoteOk(page())),
    })
    const observer: WidthObserver = installWidthObserver()
    render(<TrashPanel deps={deps} />)
    act(() => { observer.pump(1200) })
    await waitFor(() => { expect(document.querySelector('[data-entry-id="p"]')).not.toBeNull() })
    fireEvent.click(document.querySelector('[data-entry-id="p"]') as HTMLElement)
    await screen.findByText('这条详情里的正文')
    fireEvent.click(document.querySelector('[data-dsh-session-delete="session-subagents-toggle"]') as HTMLElement)
    fireEvent.click(screen.getByRole('button', { name: /孩子会话/ }))
    expect(await screen.findByText(zhTranslate('detail.backToParent'))).toBeInTheDocument()
    await typeSearch('附件')
    expect(document.querySelector('[data-dsh-session-delete="search-results"]')).not.toBeNull()
    fireEvent.click(screen.getByLabelText('清除检索'))
    // 还原的不只是父行：孩子视图也回来（back-to-parent 那颗入口在）。
    expect(await screen.findByText(zhTranslate('detail.backToParent'))).toBeInTheDocument()
  })

  it('检索失败落失败态并带原文', async () => {
    const deps = makeDeps({ search: vi.fn(async () => ({ ok: false, failure: { code: 'sessiondelete/io', message: '读不出日志' } })) })
    await renderWide(deps)
    await typeSearch('附件')
    expect(screen.getByText('读不出日志')).toBeInTheDocument()
  })

  it('预览里的动作失败：原文落在预览上（检索态没有清单行可挂）', async () => {
    const deps = makeDeps({
      applyOutcomes: vi.fn(async () => remoteOk([{
        id: 'a',
        action: 'restore' as const,
        ok: false as const,
        error: { code: 'sessiondelete/io', message: '恢复失败：读不出日志' },
      }])),
    })
    await renderWide(deps)
    await typeSearch('附件')
    fireEvent.click(document.querySelector('[data-search-row="body:a"]') as HTMLElement)
    await screen.findByText('恢复这条会话')
    fireEvent.click(screen.getByText('恢复这条会话'))
    // 失败原文可能先出现在全局失败提示上；这条用例钉的是**预览上的落点**：原文必须在预览的失败块里。
    const previewFailure = await waitFor(() => {
      const node = document.querySelector('[data-dsh-session-delete="search-preview-failure"]')
      expect(node).not.toBeNull()
      return node as HTMLElement
    })
    expect(previewFailure).toHaveTextContent('恢复失败：读不出日志')
  })

  it('组行里点子会话摘录：预览目标换到子会话那一处（行是组域、预览是会话域）', async () => {
    const deps = makeDeps({
      search: vi.fn(async () => remoteOk(page({
        titleHits: [],
        bodyHits: [
          { rowId: 'a', groupId: 'a', kind: 'body', role: 'user', time: 1, messageIndex: 0, snippet: '…父会话提到附件…', ranges: [[2, 4]], isChild: false },
          { rowId: 'kid', groupId: 'a', kind: 'body', role: 'assistant', time: 2, messageIndex: 0, snippet: '…子会话也提附件…', ranges: [[2, 4]], isChild: true },
        ],
      }))),
      searchPreview: vi.fn(async (input) => remoteOk({
        ...previewOf(input.rowId, input.messageIndex),
        groupId: 'a',
      })),
    })
    await renderWide(deps)
    await typeSearch('附件')
    // 点行先落到父会话命中；行内子会话那条摘录可点，目标换成孩子会话。
    fireEvent.click(document.querySelector('[data-search-row="body:a"]') as HTMLElement)
    await waitFor(() => {
      expect(deps.searchPreview).toHaveBeenCalledWith(expect.objectContaining({ rowId: 'a' }), expect.any(AbortSignal))
    })
    fireEvent.click(document.querySelector('[data-search-snippet-row="kid"]') as HTMLElement)
    await waitFor(() => {
      expect(deps.searchPreview).toHaveBeenLastCalledWith(expect.objectContaining({ rowId: 'kid', messageIndex: 0 }), expect.any(AbortSignal))
    })
  })

  it('预览的「下一处」走服务端相邻命中：能走到本页未加载的命中，位置按整条会话算', async () => {
    // 会话 a 有 3 处命中，但搜索页只加载了前 2 条摘录：预览导航不能拿「本页加载了几条」当边界。
    const sessionHits = [0, 1, 2]
    const positions = (messageIndex: number): number => Math.max(0, sessionHits.indexOf(messageIndex))
    const deps = makeDeps({
      searchPreview: vi.fn(async (input) => remoteOk({
        groupId: 'a',
        rowId: input.rowId,
        hitIndex: positions(input.messageIndex),
        hitCount: sessionHits.length,
        previousHitMessageIndex: sessionHits[positions(input.messageIndex) - 1] ?? null,
        nextHitMessageIndex: sessionHits[positions(input.messageIndex) + 1] ?? null,
        messages: [{
          messageIndex: input.messageIndex, role: 'user', time: 1, text: '…附件…',
          truncated: false, isHit: true, ranges: [[2, 4]],
        }],
      })),
    })
    await renderWide(deps)
    await typeSearch('附件')
    fireEvent.click(document.querySelector('[data-search-row="body:a"]') as HTMLElement)
    await screen.findByText(/命中预览 · 第 1 \/ 3 处/)
    fireEvent.click(screen.getByText('下一处'))
    await screen.findByText(/命中预览 · 第 2 \/ 3 处/)
    fireEvent.click(screen.getByText('下一处'))
    await screen.findByText(/命中预览 · 第 3 \/ 3 处/)
    expect(deps.searchPreview).toHaveBeenLastCalledWith(expect.objectContaining({ rowId: 'a', messageIndex: 2 }), expect.any(AbortSignal))
    expect(screen.getByText('下一处').closest('button')).toBeDisabled()
  })

  it('恢复回执交给结果重跑后，被恢复的会话不再出现在结果里', async () => {
    // 第一次检索回三条命中；重跑后只回 b（a 已恢复）
    const onlyB = HIT_PAGE.bodyHits.slice(2)
    const search = vi.fn()
      .mockResolvedValueOnce(remoteOk(HIT_PAGE))
      .mockResolvedValue(remoteOk(page({ bodyHits: onlyB })))
    const deps = makeDeps({ search: search as unknown as FakeRemote['search'] })
    await renderWide(deps)
    await typeSearch('附件')
    expect(document.querySelector('[data-search-row="body:a"]')).not.toBeNull()
    fireEvent.click(document.querySelector('[data-search-row="body:a"]') as HTMLElement)
    await screen.findByText('恢复这条会话')
    fireEvent.click(screen.getByText('恢复这条会话'))
    await waitFor(() => { expect(document.querySelector('[data-search-row="body:a"]')).toBeNull() })
  })

  it('打开完整详情：从结果行走选中与下钻', async () => {
    const deps = makeDeps()
    await renderWide(deps)
    await typeSearch('附件')
    const bodyRow = document.querySelector('[data-search-row="body:a"]')
    if (bodyRow === null) throw new Error('夹具脱节：应当有 body:a 结果行')
    fireEvent.click(bodyRow)
    await screen.findByText('在完整详情中打开')
    fireEvent.click(screen.getByText('在完整详情中打开'))
    // 打开完整详情 = 退出检索 + 选中那一条：检索框回到空串，右栏是详情
    await waitFor(() => { expect(screen.getByRole('searchbox')).toHaveValue('') })
    await screen.findByText('这条详情里的正文')
  })

  it('窄档：↑↓ 在结果行间移动不下钻，也不为看不见的预览读日志', async () => {
    const deps = makeDeps()
    const observer: WidthObserver = installWidthObserver()
    render(<TrashPanel deps={deps} />)
    act(() => { observer.pump(400) })
    await screen.findAllByText('竞品调研')
    await typeSearch('附件')
    const grid = document.querySelector<HTMLElement>('[role="grid"]')
    if (grid === null) throw new Error('夹具脱节：窄档也应有结果 grid')
    // 结果视图自己会先选中第一条（`use-search-view.ts` 的「结果集换落到第一条」effect）；那是 passive
    // effect，DOM 先上屏、选中后落一拍——不等它，方向键就从"没有选中"起跳，落到的会是标题行。
    await waitFor(() => {
      expect(document.querySelector('[data-search-row][aria-selected="true"]')).not.toBeNull()
    })
    fireEvent.keyDown(grid, { key: 'ArrowDown' })
    await waitFor(() => {
      expect(document.querySelector('[data-search-row="body:a"]')?.getAttribute('aria-selected')).toBe('true')
    })
    // 结果列还在（没有下钻）；右栏不在眼前，一次整本日志的预览读都不该发。
    expect(document.querySelector('[data-dsh-session-delete="search-results"]')).not.toBeNull()
    expect(deps.searchPreview).not.toHaveBeenCalled()
  })

  it('窄档清空检索：从检索时下钻的预览回到分组清单', async () => {
    const deps = makeDeps()
    const observer: WidthObserver = installWidthObserver()
    render(<TrashPanel deps={deps} />)
    act(() => { observer.pump(400) })
    await screen.findAllByText('竞品调研')
    await typeSearch('附件')
    fireEvent.click(document.querySelector('[data-search-row="body:a"]') as HTMLElement)
    await screen.findByText('恢复这条会话')
    fireEvent.click(screen.getByLabelText('清除检索'))
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-session-delete="search-results"]')).toBeNull()
    })
    // 下钻位复位：清单行回 DOM，预览退场。
    expect(document.querySelector('[data-entry-id="a"]')).not.toBeNull()
    expect(screen.queryByText('恢复这条会话')).toBeNull()
  })

  it('确认框开着时 ⌘K 不抢焦点（顶层浮层优先）', async () => {
    await renderWide(makeDeps())
    fireEvent.click(screen.getByRole('button', { name: '清空回收站…' }))
    const dialog = await screen.findByRole('dialog')
    const input = screen.getByRole('searchbox')
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    expect(document.activeElement).not.toBe(input)
    expect(dialog.contains(document.activeElement)).toBe(true)
  })
})