/**
 * 检索 → 预览 → 命中跳转 → 还原点的**用户场景层**：判据是「输入检索词后屏幕上出现什么、点命中后右栏是哪一页、
 * 点『在完整详情中打开』后正文有没有滚到那一块、清空检索后右栏回没回到进入检索前的那条」。
 *
 * 只在网络边界替换读写请求，结果行用 `data-search-row` 定位，断言阅读位置与实际提交的会话。
 * 滚动用 `scrollIntoView` 的替身接住（jsdom 没有实现它，真机由浏览器滚）。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import type { RemoteOutcome, TrashDetailLike } from '../../../../src/client/api/remote.js'
import type {
  SearchPageWire,
  SearchPreviewWire,
  SearchSkippedWire,
  TrashEntryWire,
  TrashRowWire,
} from '../../../../src/shared/wire.js'
import { installWidthObserver } from '../../../client/support/observe-width.js'
import { listOk, createFakeRemote, remoteFail, remoteOk, type FakeRemote } from '../../../client/support/fake-remote.js'
import { trashDetailOf } from '../../../client/support/fixtures.js'
import { trashRow } from '../../../client/support/outcomes.js'

/** 一条回收站行（标题是用户在清单里认这条的唯一凭据）。 */
function row(entryId: string, title: string): TrashRowWire {
  return { ...trashRow(entryId, `session-${entryId}`), title }
}

/** 详情：默认一段没有命中的正文；用例按块覆盖。 */
function detailOf(over: Partial<TrashDetailLike> = {}): TrashDetailLike {
  return trashDetailOf('a', {
    cwd: 'C:/p',
    createdAt: 1,
    lastActivity: 2,
    logTitle: '会话',
    turnCount: 1,
    userMessageCount: 1,
    assistantMessageCount: 1,
    ...over,
  })
}

/** 一条用户询问块（`time` 是命中跳转的对齐键）。 */
function promptBlock(id: string, time: number, text: string) {
  return { kind: 'user' as const, id, time, text, truncated: false, attachments: [] }
}

/** 检索命中页：一条正文命中（`/search` 的成功值）。 */
function hitPage(hit: { rowId: string; time: number; snippet: string; skipped?: SearchSkippedWire[] }): SearchPageWire {
  return {
    titleHits: [],
    sessionIdHits: [],
    bodyHits: [
      {
        rowId: hit.rowId,
        groupId: hit.rowId,
        kind: 'body',
        role: 'user',
        time: hit.time,
        messageIndex: 0,
        snippet: hit.snippet,
        ranges: [],
        isChild: false,
      },
    ],
    cursor: null,
    scanned: 2,
    total: 2,
    skipped: hit.skipped ?? [],
  }
}

/** 空命中页：扫完了但一处都没命中。 */
const EMPTY_PAGE: SearchPageWire = {
  titleHits: [],
  sessionIdHits: [],
  bodyHits: [],
  cursor: null,
  scanned: 2,
  total: 2,
  skipped: [],
}

/** 命中预览：一条命中消息（右栏预览要显示的那一段）。 */
function previewOf(input: { readonly rowId: string; readonly messageIndex: number }): SearchPreviewWire {
  return {
    groupId: input.rowId,
    rowId: input.rowId,
    hitIndex: 0,
    hitCount: 1,
    previousHitMessageIndex: null,
    nextHitMessageIndex: null,
    messages: [
      {
        messageIndex: input.messageIndex,
        role: 'user',
        time: 5000,
        text: '正文里提到附件',
        truncated: false,
        isHit: true,
        ranges: [],
      },
    ],
  }
}

/** 宽档：左清单右详情（jsdom 量不到宽度，这趟替身是必需的）。 */
function renderWide(deps: FakeRemote) {
  const observer = installWidthObserver()
  const view = render(<TrashPanel deps={deps} />)
  act(() => {
    observer.pump(1200)
  })
  return view
}

/** 面板依赖面：清单两行、检索与详情按用例给。 */
function makeDeps(over: Partial<FakeRemote> = {}): FakeRemote {
  return createFakeRemote({
    memory: { trash: [row('a', '竞品调研'), row('b', '基线')] },
    detail: vi.fn(async (entryId: string) =>
      remoteOk(
        detailOf(
          entryId === 'b'
            ? { entryId: 'b', blocks: [promptBlock('b-1', 1000, '乙会话的正文')] }
            : { blocks: [promptBlock('a-1', 5000, '这里提到附件')] },
        ),
      ),
    ),
    search: vi.fn(async () => remoteOk(hitPage({ rowId: 'a', time: 5000, snippet: '…附件在这个会话里…' }))),
    searchPreview: vi.fn(async (input) => remoteOk(previewOf(input))),
    ...over,
  })
}

function holdResponse() {
  let release = () => {}
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  return { pending, release }
}

/** 检索页只含第一处，第二处的消息时间须从预览取得。 */
function adjacentHitDeps(pending?: Promise<void>) {
  return makeDeps({
    search: vi.fn(async () => remoteOk(hitPage({ rowId: 'a', time: 1000, snippet: '附件' }))),
    searchPreview: vi.fn(async (input) => {
      if (input.messageIndex === 1) await pending
      const preview = previewOf(input)
      return remoteOk({
        ...preview,
        messages: preview.messages.map((m) => ({ ...m, time: input.messageIndex === 0 ? 1000 : 5000 })),
        hitIndex: input.messageIndex,
        hitCount: 2,
        nextHitMessageIndex: input.messageIndex === 0 ? 1 : null,
      })
    }),
  })
}

/** 输入检索词，命中区上屏由调用方用 findBy 等待。 */
async function searchFor(query: string): Promise<void> {
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: query } })
}

const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
let scrollIntoView = vi.fn()

beforeEach(() => {
  scrollIntoView = vi.fn()
  HTMLElement.prototype.scrollIntoView = scrollIntoView
})

afterEach(() => {
  if (originalScrollIntoView === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  else Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
})

/** 按结果行身份取 DOM（`title:x` / `sessionId:x` / `body:x`）。 */
async function resultRowOf(view: ReturnType<typeof renderWide>, key: string): Promise<HTMLElement> {
  return await waitFor(() => {
    const row = view.container.querySelector<HTMLElement>(`[data-search-row="${key}"]`)
    if (row === null) throw new Error(`夹具脱节：没有找到结果行 ${key}`)
    return row
  })
}

describe('检索 → 预览 → 命中跳转 → 还原点', () => {
  it('结果首次提交已有选中，紧接着点另一行不会被自动选中覆盖', async () => {
    const deps = makeDeps({
      search: vi.fn(async () =>
        remoteOk({
          ...hitPage({ rowId: 'a', time: 5000, snippet: '附件' }),
          titleHits: [
            { kind: 'title' as const, rowId: 'b', groupId: 'b', snippet: '基线', ranges: [], isChild: false },
          ],
        }),
      ),
    })
    const view = renderWide(deps)
    await screen.findAllByText('竞品调研')
    let selected: string | null | undefined
    const observer = new MutationObserver(() => {
      const body = view.container.querySelector('[data-search-row="body:a"]')
      if (!body) return
      observer.disconnect()
      selected = view.container.querySelector('[data-search-row="title:b"]')?.getAttribute('aria-selected')
      fireEvent.click(body)
    })
    observer.observe(view.container, { childList: true, subtree: true })
    try {
      await searchFor('附件')
      await screen.findByText(/命中预览 · 第 1 \/ 1 处/)
      expect(selected).toBe('true')
      expect(await resultRowOf(view, 'body:a')).toHaveAttribute('aria-selected', 'true')
    } finally {
      observer.disconnect()
    }
  })

  it('按服务端下标跳到页外命中，改词当帧撤下旧页并从新词首处预览', async () => {
    const deps = makeDeps({
      searchPreview: vi.fn(async (input) =>
        remoteOk({
          ...previewOf(input),
          hitIndex: input.messageIndex === 0 ? 0 : 1,
          hitCount: 2,
          nextHitMessageIndex: input.messageIndex === 0 ? 17 : null,
        }),
      ),
    })
    renderWide(deps)
    await screen.findAllByText('竞品调研')
    await searchFor('附件')
    fireEvent.click(await screen.findByRole('button', { name: '下一处' }))
    await screen.findByText(/命中预览 · 第 2 \/ 2 处/)
    expect(deps.searchPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: '附件', messageIndex: 17 }),
      expect.any(AbortSignal),
    )
    deps.searchPreview.mockClear()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '新词' } })
    expect(screen.queryByRole('grid', { name: '检索结果' })).toBeNull()
    await screen.findByText(/命中预览 · 第 1 \/ 2 处/)
    expect(deps.searchPreview.mock.calls.map(([input]) => input)).toEqual([
      expect.objectContaining({ query: '新词', messageIndex: 0 }),
    ])
  })

  it('检索中切到维护再关闭，重开面板仍显示检索前选中的会话', async () => {
    const deps = makeDeps({
      search: vi.fn(async () =>
        remoteOk({
          ...EMPTY_PAGE,
          titleHits: [
            { kind: 'title' as const, rowId: 'b', groupId: 'b', snippet: '基线', ranges: [], isChild: false },
          ],
        }),
      ),
    })
    const view = renderWide(deps)
    await screen.findByText('这里提到附件')
    await searchFor('基线')
    await screen.findByText('乙会话的正文')
    fireEvent.click(screen.getByRole('button', { name: '维护' }))
    view.unmount()
    renderWide(deps)
    expect(await screen.findByText('这里提到附件')).toBeVisible()
  })

  it('标题切换期间仍显示旧正文时，不提供针对新会话的右栏操作', async () => {
    const gate = holdResponse()
    const deps = makeDeps({
      search: vi.fn(async () =>
        remoteOk({
          ...EMPTY_PAGE,
          titleHits: ['a', 'b'].map((id) => ({
            kind: 'title' as const,
            rowId: id,
            groupId: id,
            snippet: '会话' + id,
            ranges: [],
            isChild: false,
          })),
        }),
      ),
      detail: vi.fn(async (entryId: string) => {
        if (entryId === 'b') await gate.pending
        return remoteOk(detailOf({ entryId, blocks: [promptBlock(entryId, 1, '正文' + entryId)] }))
      }),
    })
    const view = renderWide(deps)
    await screen.findByText('正文a')
    await searchFor('会话')
    fireEvent.click(await resultRowOf(view, 'title:b'))
    expect(screen.getByText('正文a')).toBeVisible()
    expect(screen.queryByRole('button', { name: '恢复这条会话' })).toBeNull()
    gate.release()
    await screen.findByText('正文b')
    fireEvent.click(screen.getByRole('button', { name: '恢复这条会话' }))
    await waitFor(() => expect(deps.applyOutcomes).toHaveBeenCalledWith('restore', ['b']))
  })

  it('下一处尚未出现在检索页，等预览给出时间后再打开完整详情', async () => {
    const gate = holdResponse()
    const view = renderWide(adjacentHitDeps(gate.pending))
    await screen.findAllByText('竞品调研')
    await searchFor('附件')
    fireEvent.click(await screen.findByRole('button', { name: '下一处' }))
    const open = () => screen.getByRole('button', { name: '在完整详情中打开' })
    expect(open()).toBeDisabled()
    fireEvent.keyDown(screen.getByRole('grid', { name: '检索结果' }), { key: 'Enter' })
    expect(screen.getByRole('searchbox')).toHaveValue('附件')
    gate.release()
    await waitFor(() => expect(open()).toBeEnabled())
    fireEvent.click(open())
    const target = view.container.querySelector('[data-sd-msg][data-block-time="5000"]')
    expect(target).not.toBeNull()
    await waitFor(() => expect(scrollIntoView.mock.instances).toContain(target))
  })

  it('窄屏从页外命中返回结果，按 Enter 仍能跳到刚才预览的消息', async () => {
    const observer = installWidthObserver()
    const view = render(<TrashPanel deps={adjacentHitDeps()} />)
    act(() => observer.pump(400))
    await screen.findByText('竞品调研')
    await searchFor('附件')
    fireEvent.click(await resultRowOf(view, 'body:a'))
    fireEvent.click(await screen.findByRole('button', { name: '下一处' }))
    await screen.findByText('命中预览 · 第 2 / 2 处')
    fireEvent.click(screen.getByRole('button', { name: '← 返回清单' }))
    fireEvent.keyDown(screen.getByRole('grid', { name: '检索结果' }), { key: 'Enter' })
    expect(await screen.findByText('这里提到附件')).toBeVisible()
    const target = view.container.querySelector('[data-sd-msg][data-block-time="5000"]')
    expect(target).not.toBeNull()
    await waitFor(() => expect(scrollIntoView.mock.instances).toContain(target))
  })

  it('从父会话命中手动查看其他子会话时，收起父会话的检索操作，返回后恢复', async () => {
    const child = { ...trashRow('kid', 'session-kid'), title: '其他子会话', parentEntryId: 'a' }
    const deps = makeDeps({
      search: vi.fn(async () =>
        remoteOk({
          ...EMPTY_PAGE,
          titleHits: [
            { kind: 'title' as const, rowId: 'a', groupId: 'a', isChild: false, snippet: '竞品调研', ranges: [] },
          ],
        }),
      ),
      detail: vi.fn(async (entryId: string) =>
        remoteOk(detailOf(entryId === 'a' ? { subagents: [child] } : { entryId })),
      ),
    })
    renderWide(deps)
    await screen.findAllByText('竞品调研')
    await searchFor('调研')
    await screen.findByRole('button', { name: '恢复这条会话' })
    fireEvent.click(screen.getByRole('button', { name: /^子会话\s*1$/ }))
    fireEvent.click(screen.getByRole('button', { name: /其他子会话/ }))
    const back = await screen.findByRole('button', { name: '← 返回父会话' })
    expect(screen.queryByRole('button', { name: '恢复这条会话' })).toBeNull()
    expect(screen.queryByRole('button', { name: '在完整详情中打开' })).toBeNull()
    fireEvent.click(back)
    expect(await screen.findByRole('button', { name: '恢复这条会话' })).toBeEnabled()
  })

  it('检索命中：点摘录出预览，点「在完整详情中打开」清空检索并让正文滚到命中块', async () => {
    const deps = makeDeps()
    const view = renderWide(deps)
    await screen.findAllByText('竞品调研')

    await searchFor('附件')
    expect(await screen.findByText('正文命中')).toBeInTheDocument()
    expect(deps.search).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'trash', query: '附件' }),
      expect.any(AbortSignal),
    )

    fireEvent.click(await screen.findByRole('button', { name: /附件在这个会话里/ }))
    expect(await screen.findByText(/命中预览 · 第 1 \/ 1 处/)).toBeInTheDocument()
    expect(screen.getByText('正文里提到附件')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '在完整详情中打开' }))
    await waitFor(() => {
      expect(screen.getByRole('searchbox')).toHaveValue('')
    })
    const target = view.container.querySelector('[data-sd-msg][data-block-time="5000"]')
    expect(target).not.toBeNull()
    // 检索结果自己的「滚进可视区」也走同一个 API；判据是**命中块**被滚到，不是次数。
    await waitFor(() => {
      expect(scrollIntoView.mock.instances).toContain(target)
    })
    expect(screen.getByText('这里提到附件')).toBeInTheDocument()
  })

  it('双击正文命中行：退出检索并在完整详情滚到命中块', async () => {
    const deps = makeDeps()
    const view = renderWide(deps)
    await screen.findAllByText('竞品调研')

    await searchFor('附件')
    const row = await resultRowOf(view, 'body:a')
    fireEvent.click(row)
    fireEvent.click(row)
    fireEvent.doubleClick(row)
    await waitFor(() => {
      expect(screen.getByRole('searchbox')).toHaveValue('')
    })
    const target = view.container.querySelector('[data-sd-msg][data-block-time="5000"]')
    expect(target).not.toBeNull()
    await waitFor(() => {
      expect(scrollIntoView.mock.instances).toContain(target)
    })
  })

  it('双击正文命中摘录：与双击整行同一逻辑，滚到这一处命中', async () => {
    const deps = makeDeps({
      detail: vi.fn(async (entryId: string) =>
        remoteOk(
          detailOf(
            entryId === 'a'
              ? {
                  blocks: [promptBlock('a-1', 5000, '这里提到附件'), promptBlock('a-2', 6000, '第二处也提到附件')],
                }
              : { blocks: [] },
          ),
        ),
      ),
      search: vi.fn(async () =>
        remoteOk({
          titleHits: [],
          sessionIdHits: [],
          bodyHits: [
            {
              rowId: 'a',
              groupId: 'a',
              kind: 'body' as const,
              role: 'user' as const,
              time: 5000,
              messageIndex: 0,
              snippet: '…附件第一处…',
              ranges: [[1, 3]] as const,
              isChild: false,
            },
            {
              rowId: 'a',
              groupId: 'a',
              kind: 'body' as const,
              role: 'user' as const,
              time: 6000,
              messageIndex: 1,
              snippet: '…附件第二处…',
              ranges: [[1, 3]] as const,
              isChild: false,
            },
          ],
          cursor: null,
          scanned: 2,
          total: 2,
          skipped: [],
        }),
      ),
    })
    const view = renderWide(deps)
    await screen.findAllByText('竞品调研')

    await searchFor('附件')
    const snippet = await screen.findByRole('button', { name: /附件第二处/ })
    fireEvent.click(snippet)
    fireEvent.click(snippet)
    fireEvent.doubleClick(snippet)
    await waitFor(() => {
      expect(screen.getByRole('searchbox')).toHaveValue('')
    })
    const target = view.container.querySelector('[data-sd-msg][data-block-time="6000"]')
    expect(target).not.toBeNull()
    await waitFor(() => {
      expect(scrollIntoView.mock.instances).toContain(target)
    })
  })

  it('标题命中行双击与正文行同一逻辑：同会话有正文命中时一并定位到命中块', async () => {
    const deps = makeDeps({
      search: vi.fn(async () =>
        remoteOk({
          titleHits: [
            {
              rowId: 'a',
              groupId: 'a',
              kind: 'title' as const,
              snippet: '附件调研',
              ranges: [[0, 2]] as const,
              isChild: false,
            },
          ],
          sessionIdHits: [],
          bodyHits: [
            {
              rowId: 'a',
              groupId: 'a',
              kind: 'body' as const,
              role: 'user' as const,
              time: 5000,
              messageIndex: 0,
              snippet: '…附件在这个会话里…',
              ranges: [[1, 3]] as const,
              isChild: false,
            },
          ],
          cursor: null,
          scanned: 2,
          total: 2,
          skipped: [],
        }),
      ),
    })
    const view = renderWide(deps)
    await screen.findAllByText('竞品调研')

    await searchFor('附件')
    const row = await resultRowOf(view, 'title:a')
    fireEvent.doubleClick(row)
    await waitFor(() => {
      expect(screen.getByRole('searchbox')).toHaveValue('')
    })
    const target = view.container.querySelector('[data-sd-msg][data-block-time="5000"]')
    expect(target).not.toBeNull()
    await waitFor(() => {
      expect(scrollIntoView.mock.instances).toContain(target)
    })
  })

  it('检索结果多选：结果行直接勾选命中会话并批量恢复', async () => {
    const deps = makeDeps()
    const view = renderWide(deps)
    await screen.findAllByText('竞品调研')

    await searchFor('附件')
    await screen.findByText('正文命中')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    const resultRow = await resultRowOf(view, 'body:a')
    const box = within(resultRow).getByRole('checkbox', { name: /竞品调研/ })
    fireEvent.click(box)
    expect(resultRow).toHaveAttribute('aria-selected', 'true')
    const restore = screen.getByRole('button', { name: '恢复 1 条' })
    expect(restore).toBeEnabled()
    fireEvent.click(restore)
    expect(await screen.findByText('恢复 1 个会话？')).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '恢复' }))
    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith('restore', ['a'])
    })
  })

  it('清空检索回到进入检索前的那条（还原点），不把临时选中留在右栏', async () => {
    const deps = makeDeps()
    renderWide(deps)
    await screen.findAllByText('竞品调研')

    // 进入检索前用户看的是「基线」。
    fireEvent.click(screen.getByRole('row', { name: /基线/ }))
    expect(await screen.findByText('乙会话的正文')).toBeInTheDocument()

    await searchFor('附件')
    expect(await screen.findByText(/命中预览 · 第 1 \/ 1 处/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '清除检索' }))
    expect(await screen.findByText('乙会话的正文')).toBeInTheDocument()
    expect(screen.getByRole('searchbox')).toHaveValue('')
    expect(screen.queryByText(/命中预览/)).toBeNull()
  })

  it('命中在更早一页：先给「命中在更早一页」提示条，补页后滚到命中块', async () => {
    const detail = vi.fn(async (entryId: string, before?: number) => {
      if (entryId !== 'a') return remoteOk(detailOf({ entryId: 'b', blocks: [] }))
      if (before === 2) {
        return remoteOk(detailOf({ blocks: [promptBlock('a-1', 3000, '这一句提到附件')], olderCursor: null }))
      }
      return remoteOk(detailOf({ blocks: [promptBlock('a-0', 1000, '第一句没有关键词')], olderCursor: 2 }))
    })
    const deps = makeDeps({
      detail,
      search: vi.fn(async () => remoteOk(hitPage({ rowId: 'a', time: 3000, snippet: '…提到附件…' }))),
    })
    const view = renderWide(deps)
    await screen.findAllByText('竞品调研')

    await searchFor('附件')
    fireEvent.click(await screen.findByRole('button', { name: /提到附件/ }))
    fireEvent.click(await screen.findByRole('button', { name: '在完整详情中打开' }))

    const notice = await screen.findByText('命中在更早一页')
    const bar = notice.closest('[data-dsh-session-delete="detail-jump-missing"]')
    if (bar === null) throw new Error('夹具脱节：提示条应有自己的容器')
    const older = within(bar as HTMLElement)
      .getByText('加载更早')
      .closest('button')
    if (older === null) throw new Error('夹具脱节：提示条里的「加载更早」应是一颗按钮')
    fireEvent.click(older)

    await waitFor(() => {
      expect(detail).toHaveBeenCalledWith('a', 2, expect.anything())
    })
    const target = view.container.querySelector('[data-sd-msg][data-block-time="3000"]')
    expect(target).not.toBeNull()
    await waitFor(() => {
      expect(scrollIntoView.mock.instances).toContain(target)
    })
  })

  it('检索无命中：只说没找到这个词，清空检索回到清单', async () => {
    const deps = makeDeps({ search: vi.fn(async () => remoteOk(EMPTY_PAGE)) })
    renderWide(deps)
    await screen.findAllByText('竞品调研')

    await searchFor('不存在')
    expect(await screen.findByText('没有找到「不存在」')).toBeInTheDocument()
    expect(screen.getByText(/换个词试试/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '清除检索' }))
    expect((await screen.findAllByText('竞品调研')).length).toBeGreaterThan(0)
  })

  it('检索失败可重试：先给失败原文，点「重试」后同一查询重跑出结果', async () => {
    const search = vi
      .fn()
      .mockResolvedValueOnce(remoteFail({ code: 'sessiondelete/io', message: '宿主连接已断开' }))
      .mockResolvedValue(remoteOk(hitPage({ rowId: 'a', time: 5000, snippet: '…附件在这个会话里…' })))
    const deps = makeDeps({ search })
    renderWide(deps)
    await screen.findAllByText('竞品调研')

    await searchFor('附件')
    expect(await screen.findByText('检索失败')).toBeInTheDocument()
    expect(screen.getByText('宿主连接已断开')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('正文命中')).toBeInTheDocument()
    expect(search.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('会话 id 命中单列一区：行显示 id 与所在会话标题，点击选中该会话', async () => {
    const id = 'session-b8aa2680-a54b-4f54-9383-5dd847db4772'
    const detail = vi.fn(async (entryId: string) =>
      remoteOk(
        detailOf(
          entryId === 'a'
            ? { entryId: 'a', blocks: [promptBlock('a-1', 5000, '这里提到附件')] }
            : { entryId: 'b', blocks: [] },
        ),
      ),
    )
    const deps = makeDeps({
      list: vi.fn(async () => listOk([{ ...trashRow('a', id), title: '竞品调研' }, row('b', '基线')])),
      detail,
      search: vi.fn(async () =>
        remoteOk({
          titleHits: [],
          sessionIdHits: [
            {
              rowId: 'a',
              groupId: 'a',
              kind: 'sessionId' as const,
              snippet: id,
              ranges: [[8, 16]] as const,
              isChild: false,
            },
          ],
          bodyHits: [],
          cursor: null,
          scanned: 2,
          total: 2,
          skipped: [],
        }),
      ),
    })
    renderWide(deps)
    await screen.findAllByText('竞品调研')

    await searchFor('b8aa2680')
    expect(await screen.findByText('会话 id 命中')).toBeInTheDocument()
    const resultRow = await screen.findByRole('row', { name: new RegExp(id) })
    expect(within(resultRow).getByText('竞品调研')).toBeInTheDocument()
    fireEvent.click(resultRow)
    await waitFor(() => {
      expect(resultRow).toHaveAttribute('aria-selected', 'true')
      expect(detail.mock.calls.some(([entryId]) => entryId === 'a')).toBe(true)
    })
  })

  it('会话 id 命中子会话：Enter 在完整详情中打开那条孩子', async () => {
    const rootId = 'session-aaaa0000-0000-4000-8000-000000000000'
    const childId = 'session-b8aa2680-a54b-4f54-9383-5dd847db4772'
    const childEntry = {
      id: 'kid',
      sessionId: childId,
      projectDir: '--p--',
      workspaceId: 'ws',
      wasArchived: false,
      deletedAt: 1,
      title: '孩子会话',
      sizeBytes: 0,
      parentEntryId: 'a',
    }
    const detail = vi.fn(async (entryId: string) =>
      remoteOk(
        entryId === 'kid'
          ? detailOf({
              entryId: 'kid',
              blocks: [promptBlock('kid-1', 1000, '孩子的正文')],
            })
          : detailOf({ entryId: 'a', subagents: [childEntry] }),
      ),
    )
    const deps = makeDeps({
      list: vi.fn(async () =>
        listOk([
          { ...trashRow('a', rootId), title: '竞品调研' },
          { ...trashRow('kid', childId), title: '孩子会话', parentEntryId: 'a' },
        ]),
      ),
      detail,
      search: vi.fn(async () =>
        remoteOk({
          titleHits: [],
          sessionIdHits: [
            {
              rowId: 'kid',
              groupId: 'a',
              kind: 'sessionId' as const,
              snippet: childId,
              ranges: [[8, 16]] as const,
              isChild: true,
            },
          ],
          bodyHits: [],
          cursor: null,
          scanned: 2,
          total: 2,
          skipped: [],
        }),
      ),
    })
    renderWide(deps)
    await screen.findAllByText('竞品调研')

    await searchFor('b8aa2680')
    const resultRow = await screen.findByRole('row', { name: new RegExp(childId) })
    fireEvent.click(resultRow)
    await waitFor(() => {
      expect(resultRow).toHaveAttribute('aria-selected', 'true')
    })
    fireEvent.keyDown(resultRow, { key: 'Enter' })
    expect(await screen.findByText('孩子的正文')).toBeInTheDocument()
    expect(detail.mock.calls.some(([entryId]) => entryId === 'kid')).toBe(true)
  })

  it('父子 ID 同时命中时整行默认读父会话，点孩子 ID 打开摘要外的孩子', async () => {
    const rootId = 'session-aaaa0000-0000-4000-8000-000000000000'
    const childId = 'session-b8aa2680-a54b-4f54-9383-5dd847db4772'
    const childEntry = {
      id: 'kid',
      sessionId: childId,
      projectDir: '--p--',
      workspaceId: 'ws',
      wasArchived: false,
      deletedAt: 1,
      title: '孩子会话',
      sizeBytes: 0,
      parentEntryId: 'a',
    }
    const detail = vi.fn(async (entryId: string) =>
      remoteOk(
        entryId === 'kid'
          ? detailOf({ entryId: 'kid', blocks: [promptBlock('kid-1', 1000, '孩子的正文')] })
          : detailOf({ entryId: 'a', blocks: [promptBlock('a-1', 5000, '父会话正文')] }),
      ),
    )
    const entry = vi.fn(async (entryId: string) =>
      entryId === 'kid'
        ? remoteOk(childEntry)
        : remoteFail({ code: 'sessiondelete/trash-empty', message: '回收站里没有这一条' }),
    )
    const deps = makeDeps({
      list: vi.fn(async () =>
        listOk([
          { ...trashRow('a', rootId), title: '竞品调研' },
          { ...trashRow('kid', childId), title: '孩子会话', parentEntryId: 'a' },
        ]),
      ),
      detail,
      entry,
      search: vi.fn(async () =>
        remoteOk({
          titleHits: [],
          sessionIdHits: [
            {
              rowId: 'a',
              groupId: 'a',
              kind: 'sessionId' as const,
              snippet: rootId,
              ranges: [[8, 16]] as const,
              isChild: false,
            },
            {
              rowId: 'kid',
              groupId: 'a',
              kind: 'sessionId' as const,
              snippet: childId,
              ranges: [[8, 16]] as const,
              isChild: true,
            },
          ],
          bodyHits: [],
          cursor: null,
          scanned: 2,
          total: 2,
          skipped: [],
        }),
      ),
    })
    renderWide(deps)
    await screen.findAllByText('竞品调研')

    await searchFor('b8aa2680')
    const resultRow = await screen.findByRole('row', { name: new RegExp(childId) })
    fireEvent.click(resultRow)
    expect(await screen.findByText('父会话正文')).toBeInTheDocument()
    fireEvent.click(within(resultRow).getByRole('button', { name: /b8aa2680/ }))
    expect(await screen.findByText('孩子的正文')).toBeInTheDocument()
    expect(entry).toHaveBeenCalledWith('kid', expect.anything())
    expect(detail.mock.calls.some(([entryId]) => entryId === 'kid')).toBe(true)
  })

  it('会话 id 命中首条是子会话（摘要外）：自动选中即打开孩子', async () => {
    const childId = 'session-b8aa2680-a54b-4f54-9383-5dd847db4772'
    const childEntry = {
      id: 'kid',
      sessionId: childId,
      projectDir: '--p--',
      workspaceId: 'ws',
      wasArchived: false,
      deletedAt: 1,
      title: '孩子会话',
      sizeBytes: 0,
      parentEntryId: 'a',
    }
    const detail = vi.fn(async (entryId: string) =>
      remoteOk(
        entryId === 'kid'
          ? detailOf({ entryId: 'kid', blocks: [promptBlock('kid-1', 1000, '孩子的正文')] })
          : detailOf({ entryId: 'a', blocks: [promptBlock('a-1', 5000, '父会话正文')] }),
      ),
    )
    const entry = vi.fn(async (entryId: string) =>
      entryId === 'kid'
        ? remoteOk(childEntry)
        : remoteFail({ code: 'sessiondelete/trash-empty', message: '回收站里没有这一条' }),
    )
    const deps = makeDeps({
      list: vi.fn(async () =>
        listOk([
          { ...trashRow('a', 'session-aaaa0000-0000-4000-8000-000000000000'), title: '竞品调研' },
          { ...trashRow('kid', childId), title: '孩子会话', parentEntryId: 'a' },
        ]),
      ),
      detail,
      entry,
      search: vi.fn(async () =>
        remoteOk({
          titleHits: [],
          sessionIdHits: [
            {
              rowId: 'kid',
              groupId: 'a',
              kind: 'sessionId' as const,
              snippet: childId,
              ranges: [[8, 16]] as const,
              isChild: true,
            },
          ],
          bodyHits: [],
          cursor: null,
          scanned: 2,
          total: 2,
          skipped: [],
        }),
      ),
    })
    renderWide(deps)
    await screen.findAllByText('竞品调研')

    await searchFor('b8aa2680')
    expect(await screen.findByText('孩子的正文')).toBeInTheDocument()
    expect(entry).toHaveBeenCalledWith('kid', expect.anything())
  })

  it('子会话命中但清册里已没有：明说打不开，不静默停在父详情', async () => {
    const childId = 'session-b8aa2680-a54b-4f54-9383-5dd847db4772'
    const detail = vi.fn(async (entryId: string) =>
      remoteOk(detailOf({ entryId, blocks: [promptBlock('a-1', 5000, '父会话正文')] })),
    )
    const entry = vi.fn(async () => remoteFail({ code: 'sessiondelete/trash-empty', message: '回收站里没有这一条' }))
    const deps = makeDeps({
      list: vi.fn(async () =>
        listOk([{ ...trashRow('a', 'session-aaaa0000-0000-4000-8000-000000000000'), title: '竞品调研' }]),
      ),
      detail,
      entry,
      search: vi.fn(async () =>
        remoteOk({
          titleHits: [],
          sessionIdHits: [
            {
              rowId: 'kid',
              groupId: 'a',
              kind: 'sessionId' as const,
              snippet: childId,
              ranges: [[8, 16]] as const,
              isChild: true,
            },
          ],
          bodyHits: [],
          cursor: null,
          scanned: 2,
          total: 2,
          skipped: [],
        }),
      ),
    })
    renderWide(deps)
    await screen.findAllByText('竞品调研')

    await searchFor('b8aa2680')
    expect(await screen.findByText('这条命中所在的子会话已经找不到了（可能已被移走或恢复）。')).toBeInTheDocument()
    expect(entry).toHaveBeenCalledWith('kid', expect.anything())
  })

  it('正文命中子会话（摘要外）：Enter 走清册补行打开孩子并跳到命中块', async () => {
    const childId = 'session-b8aa2680-a54b-4f54-9383-5dd847db4772'
    const childEntry = {
      id: 'kid',
      sessionId: childId,
      projectDir: '--p--',
      workspaceId: 'ws',
      wasArchived: false,
      deletedAt: 1,
      title: '孩子会话',
      sizeBytes: 0,
      parentEntryId: 'a',
    }
    const detail = vi.fn(async (entryId: string) =>
      remoteOk(
        entryId === 'kid'
          ? detailOf({ entryId: 'kid', blocks: [promptBlock('kid-1', 1000, '孩子的正文')] })
          : detailOf({ entryId: 'a', blocks: [promptBlock('a-1', 5000, '父会话正文')] }),
      ),
    )
    const entry = vi.fn(async (entryId: string) =>
      entryId === 'kid'
        ? remoteOk(childEntry)
        : remoteFail({ code: 'sessiondelete/trash-empty', message: '回收站里没有这一条' }),
    )
    const deps = makeDeps({
      list: vi.fn(async () =>
        listOk([
          { ...trashRow('a', 'session-aaaa0000-0000-4000-8000-000000000000'), title: '竞品调研' },
          { ...trashRow('kid', childId), title: '孩子会话', parentEntryId: 'a' },
        ]),
      ),
      detail,
      entry,
      search: vi.fn(async () =>
        remoteOk({
          titleHits: [],
          sessionIdHits: [],
          bodyHits: [
            {
              rowId: 'kid',
              groupId: 'a',
              kind: 'body' as const,
              role: 'user' as const,
              time: 1000,
              messageIndex: 0,
              snippet: '孩子的正文',
              ranges: [[0, 5]] as const,
              isChild: true,
            },
          ],
          cursor: null,
          scanned: 2,
          total: 2,
          skipped: [],
        }),
      ),
    })
    renderWide(deps)
    await screen.findAllByText('竞品调研')

    await searchFor('b8aa2680')
    const resultRow = await screen.findByRole('row', { name: /孩子的正文/ })
    fireEvent.keyDown(resultRow, { key: 'Enter' })
    expect(await screen.findByText('孩子的正文')).toBeInTheDocument()
    expect(entry).toHaveBeenCalledWith('kid', expect.anything())
    expect(detail.mock.calls.some(([entryId]) => entryId === 'kid')).toBe(true)
  })

  it.for(['查询词变化', '关闭面板'])('%s 后在飞的子会话请求作废，不再读取旧孩子详情', async (change) => {
    const childId = 'session-b8aa2680-a54b-4f54-9383-5dd847db4772'
    const childEntry: TrashEntryWire = {
      id: 'kid',
      sessionId: childId,
      projectDir: '--p--',
      workspaceId: 'ws',
      wasArchived: false,
      deletedAt: 1,
      title: '孩子会话',
      sizeBytes: 0,
      parentEntryId: 'a',
    }
    let resolveEntry!: (value: RemoteOutcome<TrashEntryWire>) => void
    const entry = vi.fn(
      () =>
        new Promise<RemoteOutcome<TrashEntryWire>>((resolve) => {
          resolveEntry = resolve
        }),
    )
    const detail = vi.fn(async (entryId: string) =>
      remoteOk(
        entryId === 'kid'
          ? detailOf({ entryId: 'kid', blocks: [promptBlock('kid-1', 1000, '孩子的正文')] })
          : detailOf({ entryId: 'a', blocks: [promptBlock('a-1', 5000, '父会话正文')] }),
      ),
    )
    const childPage: SearchPageWire = {
      titleHits: [],
      sessionIdHits: [
        {
          rowId: 'kid',
          groupId: 'a',
          kind: 'sessionId',
          snippet: childId,
          ranges: [[8, 16]],
          isChild: true,
        },
      ],
      bodyHits: [],
      cursor: null,
      scanned: 2,
      total: 2,
      skipped: [],
    }
    const deps = makeDeps({
      list: vi.fn(async () =>
        listOk([
          { ...trashRow('a', 'session-aaaa0000-0000-4000-8000-000000000000'), title: '竞品调研' },
          { ...trashRow('kid', childId), title: '孩子会话', parentEntryId: 'a' },
        ]),
      ),
      detail,
      entry,
      search: vi.fn(async (input: { readonly query: string }) =>
        input.query === 'b8aa2680' ? remoteOk(childPage) : remoteOk(EMPTY_PAGE),
      ),
    })
    const view = renderWide(deps)
    await screen.findAllByText('竞品调研')

    await searchFor('b8aa2680')
    await waitFor(() => {
      expect(entry).toHaveBeenCalled()
    })
    if (change === '关闭面板') view.unmount()
    else {
      await searchFor('nomatch')
      expect(await screen.findByText(/没有找到/)).toBeInTheDocument()
    }
    act(() => {
      resolveEntry(remoteOk(childEntry))
    })
    await act(async () => {})
    expect(detail.mock.calls.some(([id]) => id === 'kid')).toBe(false)
    expect(screen.queryByText('孩子的正文')).not.toBeInTheDocument()
  })
})
