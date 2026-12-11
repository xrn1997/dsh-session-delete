// 归档档的检索接线（`src/client/features/trash/archive-pane.tsx`）与**两档共用一个检索框**（`src/client/features/search/search-box.tsx` + 面板壳）。
//
// 判据：检索词归面板壳、切档保留；两档各扫各的语料（scope 不同）；归档档的动作是解除归档 / 移入回收站；
// 未归档会话不会被归档检索命中（语料由 Node 半按归档集给，客户端只渲染回来的命中）。
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import type { ArchiveListWire, SearchPageWire, SearchPreviewWire, TrashRowWire } from '../../../../src/shared/wire.js'
import { installWidthObserver, type WidthObserver } from '../../support/observe-width.js'
import { createFakeRemote, remoteOk, type FakeRemote } from '../../support/fake-remote.js'

const trashRow = (id: string, title: string): TrashRowWire => ({
  id,
  sessionId: `session-${id}`,
  projectDir: '--p--',
  workspaceId: 'ws',
  wasArchived: false,
  deletedAt: 1,
  sizeBytes: 1024,
  groupBytes: 1024,
  title,
})

/** 与真通道一致：每次读取都交回新对象（「清单换了一版」靠对象身份识别）。 */
const archiveListOf = (): ArchiveListWire => ({
  available: true,
  rows: [
    {
      sessionId: 'a1',
      projectDir: '--p--',
      title: '归档一：附件边界',
      updatedAt: 1,
      updatedAtSource: 'prompt',
      subagent: false,
    },
    {
      sessionId: 'a2',
      projectDir: '--p--',
      title: '归档二：基线',
      updatedAt: 2,
      updatedAtSource: 'prompt',
      subagent: false,
    },
  ],
  totalBytes: 2048,
  missingSizeCount: 0,
})

const hit = (groupId: string, messageIndex: number, over: Record<string, unknown> = {}) => ({
  rowId: groupId,
  groupId,
  kind: 'body' as const,
  role: 'user' as const,
  time: 1,
  messageIndex,
  snippet: '…附件…',
  ranges: [[2, 4]] as const,
  isChild: false,
  ...over,
})

const page = (over: Partial<SearchPageWire> = {}): SearchPageWire => ({
  titleHits: [],
  bodyHits: [],
  cursor: null,
  scanned: 0,
  total: 0,
  skipped: [],
  ...over,
})

const previewOf = (rowId: string, messageIndex = 0): SearchPreviewWire => ({
  groupId: rowId,
  rowId,
  hitIndex: 0,
  hitCount: 1,
  previousHitMessageIndex: null,
  nextHitMessageIndex: null,
  messages: [
    {
      messageIndex,
      role: 'user',
      time: 1,
      text: '归档日志里提到附件',
      truncated: false,
      isHit: true,
      ranges: [[6, 8]],
    },
  ],
})

function makeDeps(over: Partial<FakeRemote> = {}): FakeRemote {
  return createFakeRemote({
    list: vi.fn(async () => remoteOk([trashRow('t1', '回收站里的会话')])),
    archiveList: vi.fn(async () => remoteOk(archiveListOf())),
    // 两档各回自己的命中：scope 是判据，不是同一份结果换标签。
    search: vi.fn(async (input) => {
      if (input.scope === 'archive') {
        return remoteOk(
          page({
            titleHits: [
              {
                rowId: 'a1',
                groupId: 'a1',
                kind: 'title' as const,
                snippet: '归档一：附件边界',
                ranges: [[4, 6]] as const,
                isChild: false,
              },
            ],
            bodyHits: [hit('a2', 0)],
            total: 2,
          }),
        )
      }
      return remoteOk(page({ bodyHits: [hit('t1', 0)], total: 1 }))
    }),
    searchPreview: vi.fn(async (input) => remoteOk(previewOf(input.rowId, input.messageIndex))),
    ...over,
  })
}

async function renderWide(deps: FakeRemote) {
  const observer: WidthObserver = installWidthObserver()
  const view = render(<TrashPanel deps={deps} />)
  act(() => {
    observer.pump(1200)
  })
  await screen.findAllByText('回收站里的会话')
  return view
}

async function typeSearch(term: string): Promise<void> {
  const input = screen.getByRole('searchbox')
  fireEvent.change(input, { target: { value: term } })
  await waitFor(() => {
    expect(
      document.querySelector('[data-dsh-session-delete="search-results"], [data-dsh-session-delete="search-failed"]'),
    ).not.toBeNull()
  })
}

describe('两档共用检索框 · 归档档', () => {
  it('切到归档档后检索框仍在；检索按归档语料出结果', async () => {
    const deps = makeDeps()
    await renderWide(deps)
    fireEvent.click(screen.getByLabelText('归档'))
    await screen.findByText('归档一：附件边界')
    expect(screen.getByRole('searchbox')).toBeInTheDocument()

    await typeSearch('附件')
    expect(deps.search).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'archive', query: '附件' }),
      expect.any(AbortSignal),
    )
    const result = document.querySelector('[data-dsh-session-delete="search-results"]')
    expect(result).not.toBeNull()
    expect(result?.textContent).toContain('归档一：附件边界')
  })

  it('切档保留检索词、结果按新档重算（两档各扫各的语料）', async () => {
    const deps = makeDeps()
    await renderWide(deps)
    // 回收站档先搜
    await typeSearch('附件')
    expect(deps.search).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'trash' }), expect.any(AbortSignal))
    // 切到归档档：框里还是「附件」，自动按归档语料重查
    fireEvent.click(screen.getByLabelText('归档'))
    await waitFor(() => {
      expect(deps.search).toHaveBeenLastCalledWith(
        expect.objectContaining({ scope: 'archive', query: '附件' }),
        expect.any(AbortSignal),
      )
    })
    expect(screen.getByRole('searchbox')).toHaveValue('附件')
    // 归档结果里的标题行文本（标题与标签分处两个元素，按各自断言）
    await waitFor(() => {
      expect(document.querySelector('[data-search-row="title:a1"]')).not.toBeNull()
    })
  })

  it('归档档选中正文命中行 ⇒ 命中预览，动作是解除归档与移入回收站', async () => {
    const deps = makeDeps()
    await renderWide(deps)
    fireEvent.click(screen.getByLabelText('归档'))
    await screen.findByText('归档一：附件边界')
    await typeSearch('附件')

    const bodyRow = document.querySelector('[data-search-row="body:a2"]')
    if (bodyRow === null) throw new Error('夹具脱节：应当有归档正文结果行')
    fireEvent.click(bodyRow)
    await screen.findByText('解除归档')
    expect(deps.searchPreview).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'archive', rowId: 'a2' }),
      expect.any(AbortSignal),
    )
    // 归档档的「恢复」实为解除归档：apply 动作是 unarchive
    fireEvent.click(screen.getByText('解除归档'))
    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith('unarchive', ['a2'])
    })
  })

  it('检索态点「多选」先清空检索（归档档同一条互斥）', async () => {
    await renderWide(makeDeps())
    fireEvent.click(screen.getByLabelText('归档'))
    await screen.findByText('归档一：附件边界')
    await typeSearch('附件')
    expect(document.querySelector('[data-dsh-session-delete="search-results"]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-session-delete="search-results"]')).toBeNull()
    })
    expect(screen.queryByRole('searchbox')).toBeNull()
    await screen.findAllByText('归档一：附件边界')
    fireEvent.click(screen.getByRole('button', { name: '退出多选' }))
    await waitFor(() => {
      expect(screen.getByRole('searchbox')).toHaveValue('')
    })
  })

  it('归档档的危险档那颗是「移入回收站」（可恢复，走 delete 动作）', async () => {
    const deps = makeDeps()
    await renderWide(deps)
    fireEvent.click(screen.getByLabelText('归档'))
    await screen.findByText('归档一：附件边界')
    await typeSearch('附件')
    const bodyRow = document.querySelector('[data-search-row="body:a2"]')
    if (bodyRow === null) throw new Error('夹具脱节：应当有归档正文结果行')
    fireEvent.click(bodyRow)
    await screen.findByText('移入回收站')
    fireEvent.click(screen.getByText('移入回收站'))
    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith('delete', ['a2'])
    })
  })

  it('归档切档往返后清空检索仍还原选中（还原点住面板壳）', async () => {
    const deps = makeDeps()
    await renderWide(deps)
    fireEvent.click(screen.getByLabelText('归档'))
    await screen.findByText('归档一：附件边界')
    fireEvent.click(document.querySelector('[data-session-id="a2"]') as HTMLElement)
    await waitFor(() => {
      expect(document.querySelector('[data-session-id="a2"][aria-selected="true"]')).not.toBeNull()
    })
    await typeSearch('附件')
    fireEvent.click(screen.getByLabelText('回收站'))
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-session-delete="trash-toolbar"]')).not.toBeNull()
    })
    fireEvent.click(screen.getByLabelText('归档'))
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-session-delete="archive-toolbar"]')).not.toBeNull()
    })
    fireEvent.click(screen.getByLabelText('清除检索'))
    await waitFor(() => {
      expect(document.querySelector('[data-session-id="a2"][aria-selected="true"]')).not.toBeNull()
    })
  })

  it('归档窄档清空检索：回到归档清单，不留在检索时的预览会话', async () => {
    const deps = makeDeps()
    const observer: WidthObserver = installWidthObserver()
    render(<TrashPanel deps={deps} />)
    act(() => {
      observer.pump(400)
    })
    await screen.findByText('回收站里的会话')
    fireEvent.click(screen.getByLabelText('归档'))
    await screen.findByText('归档一：附件边界')
    await typeSearch('附件')
    fireEvent.click(document.querySelector('[data-search-row="body:a2"]') as HTMLElement)
    await screen.findByText('解除归档')
    fireEvent.click(screen.getByLabelText('清除检索'))
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-session-delete="search-results"]')).toBeNull()
    })
    // 归档清单回 DOM；检索时选中的那条不再占着详情（它没有独立的 drilled 位，靠 selected 还原）。
    await screen.findAllByText('归档一：附件边界')
    expect(document.querySelector('[data-session-id="a1"]')).not.toBeNull()
    expect(screen.queryByText('解除归档')).toBeNull()
  })
})
