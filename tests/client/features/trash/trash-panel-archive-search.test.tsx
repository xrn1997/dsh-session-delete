// 归档档的检索接线（`src/client/features/trash/archive-pane.tsx`）与**两档共用一个检索框**（`src/client/features/search/search-box.tsx` + 面板壳）。
//
// 判据：检索词归面板壳、切档保留；两档各扫各的语料（scope 不同）；归档档的动作是解除归档 / 移入回收站；
// 未归档会话不会被归档检索命中（语料由 Node 半按归档集给，客户端只渲染回来的命中）。
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import type { ArchiveListWire, SearchPageWire, SearchPreviewWire, TrashRowWire } from '../../../../src/shared/wire.js'
import { installWidthObserver, type WidthObserver } from '../../support/observe-width.js'
import { must } from '../../../support/fixture.js'
import { listOk, createFakeRemote, remoteFail, remoteOk, type FakeRemote } from '../../support/fake-remote.js'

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

  it('检索态点「多选」保留检索框、检索词与结果视图，结果行可直接勾选；退出后仍在结果视图', async () => {
    const deps = makeDeps()
    await renderWide(deps)
    fireEvent.click(screen.getByLabelText('归档'))
    await screen.findByText('归档一：附件边界')
    await typeSearch('附件')
    expect(document.querySelector('[data-dsh-session-delete="search-results"]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    await screen.findByRole('button', { name: '退出多选' })
    // 多选态里检索框不隐藏、检索词不清空；结果行保留并出现勾选框（不再切回分组清单）。
    const box = screen.getByRole('searchbox')
    expect(box).toHaveValue('附件')
    expect(document.querySelector('[data-dsh-session-delete="search-results"]')).not.toBeNull()
    expect(screen.queryByRole('grid', { name: '归档' })).toBeNull()
    await waitFor(() => {
      expect(document.querySelectorAll('[data-dsh-session-delete="search-row"]')).toHaveLength(2)
      expect(screen.getAllByRole('checkbox', { name: /勾选/ })).toHaveLength(2)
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
    const matched = await waitFor(() => {
      const row = document.querySelector<HTMLElement>('[data-search-row="body:a2"]')
      if (row === null) throw new Error('夹具脱节：应当有命中结果行')
      return row
    })
    // 命中只留归档二这一行，勾选状态与页脚计数不因检索换结果而丢。
    expect(matched).toHaveAttribute('aria-selected', 'true')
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
      expect(document.querySelector('[data-search-row="body:a2"]')).not.toBeNull()
    })
    fireEvent.change(input, { target: { value: '新词' } })
    expect(screen.getByRole('checkbox', { name: '全选' })).toBeDisabled()
    await waitFor(() => expect(screen.getByRole('checkbox', { name: '全选' })).toBeEnabled())
    fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
    const matched = must(document.querySelector<HTMLElement>('[data-search-row="body:a2"]'), '命中结果行')
    expect(matched).toHaveAttribute('aria-selected', 'true')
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
    const row = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-search-row="body:t2"]')
      if (found === null) throw new Error('夹具脱节：应当有命中结果行')
      return found
    })
    // 结果视图只留命中的会话，被藏起来的会话行不在 DOM。
    expect(
      must(document.querySelector('[data-dsh-session-delete="search-results"]'), 'search-results').textContent,
    ).not.toContain('回收站里的会话')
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
      expect(document.querySelectorAll('[data-dsh-session-delete="search-row"]')).toHaveLength(2)
    })
    const resultRow = (key: string): HTMLElement =>
      must(document.querySelector<HTMLElement>(`[data-search-row="${key}"]`), `结果行「${key}」`)
    fireEvent.click(resultRow('title:a1'))
    fireEvent.click(resultRow('title:a3'), { shiftKey: true })
    // 中间那条「归档二」被检索过滤掉了，不该被 Shift 范围顺带勾上。
    expect(screen.getByRole('button', { name: '移入回收站所选 2 条' })).toBeInTheDocument()
    expect(screen.queryByText(/已选 3/)).not.toBeInTheDocument()
  })

  it('检索中进入多选保留结果视图（右栏留在当前详情），清空检索仍还原检索前选中', async () => {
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
    // 多选暂停命中预览，检索没结束，右栏不该跳回检索前的「归档二」。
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

  it('窄屏正文预览失败后仍能返回原检索结果', async () => {
    const observer = installWidthObserver()
    const deps = makeDeps({
      searchPreview: vi.fn(async () => remoteFail({ code: 'sessiondelete/io', message: '正文读取失败' })),
    })
    render(<TrashPanel deps={deps} />)
    act(() => {
      observer.pump(400)
    })
    await screen.findByText('回收站里的会话')
    await typeSearch('附件')
    fireEvent.click(screen.getByRole('row', { name: /回收站里的会话/ }))
    await screen.findByText('正文读取失败')
    fireEvent.click(screen.getByRole('button', { name: '← 返回清单' }))
    expect(screen.getByRole('searchbox')).toHaveValue('附件')
    expect(screen.getByRole('row', { name: /回收站里的会话/ })).toBeVisible()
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

describe('检索结果按会话组操作', () => {
  const result = (key: string) => must(document.querySelector<HTMLElement>(`[data-search-row="${key}"]`), key)
  const grid = () => screen.getByRole('grid', { name: '检索结果' })
  const multi = () => fireEvent.click(screen.getByRole('button', { name: '多选' }))
  const title = (groupId: string) => ({
    kind: 'title' as const,
    groupId,
    rowId: groupId,
    isChild: false,
    snippet: '附件' + groupId,
    ranges: [[0, 2]] as const,
  })
  async function showArchive(count: number, mixed = false) {
    const rows = Array.from({ length: count }, (_, i) => ({
      sessionId: `a${i + 1}`,
      projectDir: '--p--',
      title: `附件a${i + 1}`,
      updatedAt: count - i,
      updatedAtSource: 'prompt' as const,
      subagent: false,
    }))
    await renderWide(
      makeDeps({
        archiveList: vi.fn(async () => remoteOk({ ...archiveListOf(), rows })),
        search: vi.fn(async () =>
          remoteOk(
            page({
              titleHits: mixed ? [title('a1'), title('a3')] : rows.map((r) => title(r.sessionId)),
              bodyHits: mixed ? [hit('a2', 0)] : [],
              total: count,
            }),
          ),
        ),
      }),
    )
    fireEvent.click(screen.getByLabelText('归档'))
    await screen.findAllByText('附件a1')
    await typeSearch('附件')
    multi()
  }

  it('标题、父子 ID 和续页正文共用一行，点子会话 ID 可定位，恢复只提交组根', async () => {
    const deps = makeDeps({
      search: vi.fn(async (input) =>
        remoteOk(
          input.cursor
            ? page({ bodyHits: [hit('t1', 0, { rowId: 'child', isChild: true })], total: 2 })
            : page({
                titleHits: [title('t1')],
                sessionIdHits: ['t1', 'child'].map((rowId) => ({
                  rowId,
                  groupId: 't1',
                  isChild: rowId !== 't1',
                  snippet: 'session-' + rowId,
                  kind: 'sessionId' as const,
                  ranges: [],
                })),
                cursor: 'more',
                total: 2,
              }),
        ),
      ),
      searchPreview: vi.fn(async (input) => remoteOk({ ...previewOf(input.rowId), groupId: 't1' })),
    })
    await renderWide(deps)
    await typeSearch('附件')
    const row = result('title:t1')
    expect(document.querySelectorAll('[data-search-row]')).toHaveLength(1)
    expect(await screen.findByText('恢复这条会话')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '继续检索' }))
    await screen.findByText('1 个会话 · 4 处命中')
    expect(document.querySelectorAll('[data-search-row]')).toHaveLength(1)
    fireEvent.click(within(row).getByRole('button', { name: /session-child/ }))
    await waitFor(() =>
      expect(deps.searchPreview).toHaveBeenLastCalledWith(
        expect.objectContaining({ rowId: 'child', messageIndex: 0 }),
        expect.any(AbortSignal),
      ),
    )
    fireEvent.click(within(row).getByRole('button', { name: '恢复' }))
    await waitFor(() => expect(deps.applyOutcomes).toHaveBeenCalledWith('restore', ['t1']))
    expect(screen.getByRole('searchbox')).toHaveValue('附件')
  })

  it('归档结果行的解除归档直接操作所在行，不会先跳转或清空查询', async () => {
    const deps = makeDeps()
    await renderWide(deps)
    fireEvent.click(screen.getByLabelText('归档'))
    await screen.findAllByText('归档一：附件边界')
    await typeSearch('附件')
    fireEvent.click(within(result('body:a2')).getByRole('button', { name: '解除归档' }))
    await waitFor(() => expect(deps.applyOutcomes).toHaveBeenCalledWith('unarchive', ['a2']))
    expect(screen.getByRole('searchbox')).toHaveValue('附件')
  })

  it('先点 ID 再续页，只自动预览该会话后来补入的正文', async () => {
    const deps = makeDeps({
      search: vi.fn(async (input) =>
        remoteOk(
          input.cursor
            ? page({ bodyHits: [hit('t1', 7)] })
            : page({
                sessionIdHits: [{ ...title('t1'), kind: 'sessionId', snippet: 'session-t1', ranges: [] }],
                bodyHits: [hit('t1', 2, { rowId: 'kid', isChild: true })],
                cursor: 'next',
              }),
        ),
      ),
    })
    await renderWide(deps)
    await typeSearch('session')
    fireEvent.click(within(result('sessionId:t1')).getByRole('button', { name: /session-t1/ }))
    expect(deps.searchPreview).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '继续检索' }))
    await screen.findByText('已加载 2 处')
    expect(deps.searchPreview).toHaveBeenCalledWith(
      expect.objectContaining({ rowId: 't1', messageIndex: 7 }),
      expect.any(AbortSignal),
    )
  })

  it('Shift 范围跟随屏幕顺序，标题之间不夹入下方的正文结果，Shift+方向键可以续选', async () => {
    await showArchive(3, true)
    fireEvent.click(result('title:a1'))
    fireEvent.click(result('title:a3'), { shiftKey: true })
    expect(result('body:a2')).toHaveAttribute('aria-selected', 'false')
    expect(screen.getByRole('button', { name: '移入回收站所选 2 条' })).toBeEnabled()
    fireEvent.keyDown(grid(), { key: 'ArrowDown', shiftKey: true })
    expect(result('body:a2')).toHaveAttribute('aria-selected', 'true')
  })

  it('全选覆盖所有已加载的命中，不套用普通清单的项目分页窗口', async () => {
    await showArchive(101)
    fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
    expect(screen.getByRole('button', { name: '移入回收站所选 101 条' })).toBeEnabled()
  })

  it('Tab 聚焦另一行的勾选框后，Shift+方向键从焦点行续选', async () => {
    await showArchive(4)
    fireEvent.click(result('title:a1'))
    const checkbox = within(result('title:a3')).getByRole('checkbox')
    checkbox.focus()
    fireEvent.keyDown(checkbox, { key: 'ArrowDown', shiftKey: true })
    expect(grid()).toHaveAttribute('aria-activedescendant', result('title:a4').id)
    expect(screen.getByRole('button', { name: '移入回收站所选 4 条' })).toBeEnabled()
  })

  it('结果区的 Ctrl+Enter 交给批量恢复', async () => {
    await renderWide(makeDeps())
    await typeSearch('附件')
    multi()
    fireEvent.click(result('body:t1'))
    fireEvent.keyDown(grid(), { key: 'Enter', ctrlKey: true })
    expect(screen.queryByRole('dialog')).not.toBeNull()
    expect(result('body:t1')).toHaveAttribute('aria-selected', 'true')
  })

  it('点摘录后空格操作同一行，退出多选时右栏跟随当前标题', async () => {
    await showArchive(3, true)
    fireEvent.click(must(result('body:a2').querySelector('[data-dsh-session-delete="search-snippet"]'), '命中摘录'))
    fireEvent.keyDown(grid(), { key: ' ' })
    expect(result('body:a2')).toHaveAttribute('aria-selected', 'false')
    fireEvent.click(result('title:a3'))
    fireEvent.click(screen.getByRole('button', { name: '退出多选' }))
    await waitFor(() =>
      expect(document.querySelector('[data-dsh-session-delete="session-detail-head"]')).toHaveTextContent('附件a3'),
    )
  })

  it('仅看已选时首个命中被过滤，键盘仍能操作当前可见行', async () => {
    await renderWide(
      makeDeps({
        list: vi.fn(async () => listOk([trashRow('t1', '回收站里的会话'), trashRow('t2', '另一条')])),
        search: vi.fn(async () => remoteOk(page({ bodyHits: [hit('t2', 0), hit('t1', 0)], total: 2 }))),
      }),
    )
    multi()
    fireEvent.click(screen.getByRole('checkbox', { name: /回收站里的会话/ }))
    fireEvent.click(screen.getByRole('button', { name: '仅看已选' }))
    await typeSearch('附件')
    expect(grid()).toHaveAttribute('aria-activedescendant', result('body:t1').id)
    fireEvent.keyDown(grid(), { key: ' ' })
    expect(result('body:t1')).toHaveAttribute('aria-selected', 'false')
  })
})
