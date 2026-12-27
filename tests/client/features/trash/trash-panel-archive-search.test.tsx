// 归档档的检索接线（`src/client/features/trash/archive-pane.tsx`）与**两档共用一个检索框**（`src/client/features/search/search-box.tsx` + 面板壳）。
//
// 判据：检索词归面板壳、切档保留；两档各扫各的语料（scope 不同）；归档档的动作是解除归档 / 移入回收站；
// 未归档会话不会被归档检索命中（语料由 Node 半按归档集给，客户端只渲染回来的命中）。
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import type { ArchiveListWire, SearchPageWire, SearchPreviewWire, TrashRowWire } from '../../../../src/shared/wire.js'
import { installWidthObserver, type WidthObserver } from '../../support/observe-width.js'
import { must } from '../../../support/fixture.js'
import { listOk, createFakeRemote, remoteOk, type FakeRemote } from '../../support/fake-remote.js'

import { trashRow as listRow } from '../../support/fixtures.js'

const trashRow = (id: string, title: string): TrashRowWire =>
  listRow({
    id,
    sessionId: `session-${id}`,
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
  sessionIdHits: [],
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
    list: vi.fn(async () => listOk([trashRow('t1', '回收站里的会话')])),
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

  it('检索态点「多选」保留检索框与检索词，结果区收成命中清单；退出后回到结果视图', async () => {
    const deps = makeDeps()
    await renderWide(deps)
    fireEvent.click(screen.getByLabelText('归档'))
    await screen.findByText('归档一：附件边界')
    await typeSearch('附件')
    expect(document.querySelector('[data-dsh-session-delete="search-results"]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-session-delete="search-results"]')).toBeNull()
    })
    // 多选态里检索框不隐藏、检索词不清空；清单按命中行过滤（两个归档会话都有命中）。
    const box = screen.getByRole('searchbox')
    expect(box).toHaveValue('附件')
    expect(screen.getByRole('grid', { name: '归档' })).toBeInTheDocument()
    await waitFor(() => {
      expect(document.querySelectorAll('[data-dsh-session-delete="archive-row"]')).toHaveLength(2)
    })
    fireEvent.click(screen.getByRole('button', { name: '退出多选' }))
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-session-delete="search-results"]')).not.toBeNull()
    })
    expect(screen.getByRole('searchbox')).toHaveValue('附件')
    expect(deps.search).toHaveBeenLastCalledWith(
      expect.objectContaining({ scope: 'archive', query: '附件' }),
      expect.any(AbortSignal),
    )
  })

  it('多选态里输入检索词只留命中行；已勾选跨检索保留，清空检索回全量', async () => {
    const deps = makeDeps({
      search: vi.fn(async () => remoteOk(page({ bodyHits: [hit('a2', 0)], total: 1 }))),
    })
    await renderWide(deps)
    fireEvent.click(screen.getByLabelText('归档'))
    await screen.findByText('归档一：附件边界')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    const archiveRow = (title: string): HTMLElement =>
      must(
        [...document.querySelectorAll<HTMLElement>('[data-dsh-session-delete="archive-row"]')].find((row) =>
          row.textContent.includes(title),
        ),
        `归档行「${title}」`,
      )
    fireEvent.click(archiveRow('归档二：基线'))
    expect(archiveRow('归档二：基线')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('button', { name: '移入回收站所选 1 条' })).toBeInTheDocument()

    const input = screen.getByRole('searchbox')
    fireEvent.change(input, { target: { value: '附件' } })
    await waitFor(() => {
      expect(document.querySelectorAll('[data-dsh-session-delete="archive-row"]')).toHaveLength(1)
    })
    // 命中只留归档二这一行，勾选状态与页脚计数不因检索换结果而丢。
    expect(archiveRow('归档二：基线')).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByText('归档一：附件边界')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '移入回收站所选 1 条' })).toBeInTheDocument()

    fireEvent.change(input, { target: { value: '' } })
    await waitFor(() => {
      expect(document.querySelectorAll('[data-dsh-session-delete="archive-row"]')).toHaveLength(2)
    })
    expect(archiveRow('归档二：基线')).toHaveAttribute('aria-selected', 'true')
    expect(archiveRow('归档一：附件边界')).toHaveAttribute('aria-selected', 'false')
  })

  it('没有宿主快捷键服务时不拦截桌面和 Web 会话搜索', async () => {
    await renderWide(makeDeps())
    const input = screen.getByRole('searchbox')
    expect(input).not.toHaveAttribute('aria-keyshortcuts')
    for (const altKey of [true, false]) {
      expect(fireEvent.keyDown(window, { ctrlKey: true, altKey, key: 'k' })).toBe(true)
      expect(input).not.toHaveFocus()
    }
  })

  it('收起清单后保留详情，宿主命令展开清单并聚焦检索', async () => {
    await renderWide(makeDeps())
    const input = screen.getByRole('searchbox')
    fireEvent.click(screen.getByRole('button', { name: '收起会话列表' }))
    expect(input).not.toBeVisible()
    expect(screen.getByRole('button', { name: '展开会话列表' })).toHaveAttribute('aria-expanded', 'false')
    const run = must(getDefaultClientScene().searchTarget.get()?.(), '检索目标')
    act(run)
    await waitFor(() => expect(input).toHaveFocus())
    expect(input).toBeVisible()
  })

  it('多选检索首屏无命中仍能续页，换词立即禁止全选旧结果', async () => {
    await renderWide(
      makeDeps({
        search: vi.fn(async (input) =>
          remoteOk(
            input.cursor === 'c1'
              ? page({ bodyHits: [hit('t1', 0)], scanned: 2, total: 2 })
              : page({ cursor: 'c1', scanned: 1, total: 2 }),
          ),
        ),
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    const input = screen.getByRole('searchbox')
    fireEvent.change(input, { target: { value: '甲' } })
    fireEvent.click(await screen.findByRole('button', { name: '继续检索' }))
    const all = () => screen.getByRole('checkbox', { name: '全选' })
    await waitFor(() => expect(all()).toBeEnabled())
    fireEvent.change(input, { target: { value: '乙' } })
    expect(all()).toBeDisabled()
  })

  it('多选态「全选」只作用于当前检索命中的行；清空检索后勾选保留且未命中行不被带上', async () => {
    const deps = makeDeps({
      search: vi.fn(async () => remoteOk(page({ bodyHits: [hit('a2', 0)], total: 1 }))),
    })
    await renderWide(deps)
    fireEvent.click(screen.getByLabelText('归档'))
    await screen.findByText('归档一：附件边界')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    const archiveRow = (title: string): HTMLElement =>
      must(
        [...document.querySelectorAll<HTMLElement>('[data-dsh-session-delete="archive-row"]')].find((row) =>
          row.textContent.includes(title),
        ),
        `归档行「${title}」`,
      )
    const input = screen.getByRole('searchbox')
    fireEvent.change(input, { target: { value: '附件' } })
    await waitFor(() => {
      expect(document.querySelectorAll('[data-dsh-session-delete="archive-row"]')).toHaveLength(1)
    })
    fireEvent.change(input, { target: { value: '新词' } })
    expect(screen.getByRole('checkbox', { name: '全选' })).toBeDisabled()
    await waitFor(() => expect(screen.getByRole('checkbox', { name: '全选' })).toBeEnabled())
    fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
    expect(archiveRow('归档二：基线')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('已选 1 / 1')).toBeInTheDocument()

    fireEvent.change(input, { target: { value: '' } })
    await waitFor(() => {
      expect(document.querySelectorAll('[data-dsh-session-delete="archive-row"]')).toHaveLength(2)
    })
    expect(archiveRow('归档二：基线')).toHaveAttribute('aria-selected', 'true')
    expect(archiveRow('归档一：附件边界')).toHaveAttribute('aria-selected', 'false')
    expect(screen.getByText('已选 1 / 2')).toBeInTheDocument()
  })

  it('回收站档同样支持多选态检索：只留命中行，勾选后页脚计数不变', async () => {
    const deps = makeDeps({
      list: vi.fn(async () => listOk([trashRow('t1', '回收站里的会话'), trashRow('t2', '另一条回收站会话')])),
      search: vi.fn(async () => remoteOk(page({ bodyHits: [hit('t2', 0)], total: 1 }))),
    })
    await renderWide(deps)
    await screen.findByText('另一条回收站会话')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    const input = screen.getByRole('searchbox')
    fireEvent.change(input, { target: { value: '另一条' } })
    await waitFor(() => {
      expect(document.querySelectorAll('[data-dsh-session-delete="trash-row"]')).toHaveLength(1)
    })
    // 只判清单：右侧详情可能仍画着检索前选中的那条标题。
    expect(
      must(document.querySelector('[data-dsh-session-delete="trash-list"]'), 'trash-list').textContent,
    ).not.toContain('回收站里的会话')
    const row = must(document.querySelector<HTMLElement>('[data-dsh-session-delete="trash-row"]'), '回收站行')
    fireEvent.click(row)
    expect(row).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('button', { name: '恢复 1 条' })).toBeInTheDocument()

    fireEvent.change(input, { target: { value: '' } })
    await waitFor(() => {
      expect(document.querySelectorAll('[data-dsh-session-delete="trash-row"]')).toHaveLength(2)
    })
    expect(must(document.querySelector('[data-dsh-session-delete="trash-list"]'), 'trash-list').textContent).toContain(
      '回收站里的会话',
    )
  })

  it('仅看已选时检索只命中未选会话，结果区显示空态并保留原勾选', async () => {
    const deps = makeDeps({
      list: vi.fn(async () => listOk([trashRow('t1', '回收站里的会话'), trashRow('t2', '另一条回收站会话')])),
      search: vi.fn(async () => remoteOk(page({ bodyHits: [hit('t2', 0)], total: 1 }))),
    })
    await renderWide(deps)
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /回收站里的会话/ }))
    fireEvent.click(screen.getByRole('button', { name: '仅看已选' }))
    const input = screen.getByRole('searchbox')
    fireEvent.change(input, { target: { value: '另一条' } })
    expect(await screen.findByText('没有找到「另一条」')).toBeVisible()
    expect(screen.getByRole('button', { name: '恢复 1 条' })).toBeEnabled()
    fireEvent.change(input, { target: { value: '' } })
    expect(await screen.findByRole('checkbox', { name: /回收站里的会话/ })).toBeChecked()
  })

  it('「仅看已选 / 显示全部」住在工具行，切换时清掉检索词', async () => {
    const deps = makeDeps({
      list: vi.fn(async () => listOk([trashRow('t1', '回收站里的会话'), trashRow('t2', '另一条回收站会话')])),
    })
    const { container } = await renderWide(deps)
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    expect(screen.queryByRole('button', { name: '仅看已选' })).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: /回收站里的会话/ }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '另一条' } })
    const onlySelected = screen.getByRole('button', { name: '仅看已选' })
    expect(onlySelected.closest('[data-dsh-session-delete="trash-toolbar"]')).not.toBeNull()
    fireEvent.click(onlySelected)
    expect(screen.getByRole('searchbox')).toHaveValue('')
    const showAll = screen.getByRole('button', { name: '显示全部' })
    expect(showAll.closest('[data-dsh-session-delete="trash-toolbar"]')).not.toBeNull()
    expect(container.querySelectorAll('[data-dsh-session-delete="trash-row"]')).toHaveLength(1)
  })

  it('多选态检索过滤后 Shift 范围只勾命中行，不带上被藏起来的行', async () => {
    const makeArchiveRow = (sessionId: string, title: string, updatedAt: number) => ({
      sessionId,
      projectDir: '--p--',
      title,
      updatedAt,
      updatedAtSource: 'prompt' as const,
      subagent: false,
    })
    const deps = makeDeps({
      archiveList: vi.fn(async () =>
        remoteOk({
          available: true as const,
          rows: [
            makeArchiveRow('a1', '归档一：边界甲', 3),
            makeArchiveRow('a2', '归档二：被藏起来', 2),
            makeArchiveRow('a3', '归档三：边界乙', 1),
          ],
          totalBytes: 3072,
          missingSizeCount: 0,
        }),
      ),
      search: vi.fn(async (input) =>
        remoteOk(
          input.scope === 'archive'
            ? page({
                titleHits: [
                  {
                    rowId: 'a1',
                    groupId: 'a1',
                    kind: 'title' as const,
                    snippet: '归档一：边界甲',
                    ranges: [[5, 7]] as const,
                    isChild: false,
                  },
                  {
                    rowId: 'a3',
                    groupId: 'a3',
                    kind: 'title' as const,
                    snippet: '归档三：边界乙',
                    ranges: [[5, 7]] as const,
                    isChild: false,
                  },
                ],
                total: 2,
              })
            : page(),
        ),
      ),
    })
    await renderWide(deps)
    fireEvent.click(screen.getByLabelText('归档'))
    await screen.findAllByText('归档一：边界甲')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '边界' } })
    await waitFor(() => {
      expect(document.querySelectorAll('[data-dsh-session-delete="archive-row"]')).toHaveLength(2)
    })
    const archiveRow = (title: string): HTMLElement =>
      must(
        [...document.querySelectorAll<HTMLElement>('[data-dsh-session-delete="archive-row"]')].find((row) =>
          row.textContent.includes(title),
        ),
        `归档行「${title}」`,
      )
    fireEvent.click(archiveRow('归档一：边界甲'))
    fireEvent.click(archiveRow('归档三：边界乙'), { shiftKey: true })
    // 中间那条「归档二」被检索过滤掉了，不该被 Shift 范围顺带勾上。
    expect(screen.getByRole('button', { name: '移入回收站所选 2 条' })).toBeInTheDocument()
    expect(screen.queryByText(/已选 3/)).not.toBeInTheDocument()
  })

  it('检索中进入多选只让结果视图退场（右栏留在当前详情），清空检索仍还原检索前选中', async () => {
    const deps = makeDeps()
    await renderWide(deps)
    fireEvent.click(screen.getByLabelText('归档'))
    await screen.findByText('归档一：附件边界')
    fireEvent.click(document.querySelector('[data-session-id="a2"]') as HTMLElement)
    await waitFor(() => {
      expect(document.querySelector('[data-session-id="a2"][aria-selected="true"]')).not.toBeNull()
    })
    const detailHead = (): HTMLElement =>
      must(document.querySelector<HTMLElement>('[data-dsh-session-delete="session-detail-head"]'), '详情标题区')
    await waitFor(() => {
      expect(detailHead()).toHaveTextContent('归档二：基线')
    })

    await typeSearch('附件')
    await waitFor(() => {
      expect(detailHead()).toHaveTextContent('归档一：附件边界')
    })
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    // 多选态让结果视图让位，但检索没结束：右栏不该被还原跳回检索前的「归档二」。
    expect(detailHead()).toHaveTextContent('归档一：附件边界')
    fireEvent.click(screen.getByRole('button', { name: '退出多选' }))
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-session-delete="search-results"]')).not.toBeNull()
    })
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } })
    await waitFor(() => {
      expect(detailHead()).toHaveTextContent('归档二：基线')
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
    // 窄档读数页不再挂搜索框（阅读页让给正文）：先返回结果清单，再清除检索。
    fireEvent.click(screen.getByRole('button', { name: '← 返回清单' }))
    await screen.findByLabelText('清除检索')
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
