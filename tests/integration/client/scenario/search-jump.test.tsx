/**
 * 检索 → 预览 → 命中跳转 → 还原点的**用户场景层**：判据是「输入检索词后屏幕上出现什么、点命中后右栏是哪一页、
 * 点『在完整详情中打开』后正文有没有滚到那一块、清空检索后右栏回没回到进入检索前的那条」。
 *
 * 网络边界只翻 `search` / `searchPreview` / `detail` 三个读；不替身控制器，也不钉 `data-search-*` 钩子。
 * 滚动用 `scrollIntoView` 的替身接住（jsdom 没有实现它，真机由浏览器滚）。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import type { TrashDetailLike } from '../../../../src/client/api/remote.js'
import type { SearchPageWire, SearchPreviewWire, SearchSkippedWire, TrashRowWire } from '../../../../src/shared/wire.js'
import { installWidthObserver } from '../../../client/support/observe-width.js'
import { createFakeRemote, remoteFail, remoteOk, type FakeRemote } from '../../../client/support/fake-remote.js'
import { trashRow } from '../../../client/support/outcomes.js'

/** 一条回收站行（标题是用户在清单里认这条的唯一凭据）。 */
function row(entryId: string, title: string): TrashRowWire {
  return { ...trashRow(entryId, `session-${entryId}`), title }
}

/** 详情：默认一段没有命中的正文；用例按块覆盖。 */
function detailOf(over: Partial<TrashDetailLike> = {}): TrashDetailLike {
  return {
    entryId: 'a',
    cwd: 'C:/p',
    createdAt: 1,
    lastActivity: 2,
    logTitle: '会话',
    models: [],
    turnCount: 1,
    userMessageCount: 1,
    assistantMessageCount: 1,
    toolCallCount: 0,
    injectedCount: 0,
    blocks: [],
    olderCursor: null,
    ...over,
  }
}

/** 一条用户询问块（`time` 是命中跳转的对齐键）。 */
function promptBlock(id: string, time: number, text: string) {
  return { kind: 'user' as const, id, time, text, truncated: false, attachments: [] }
}

/** 检索命中页：一条正文命中（`/search` 的成功值）。 */
function hitPage(hit: { rowId: string; time: number; snippet: string; skipped?: SearchSkippedWire[] }): SearchPageWire {
  return {
    titleHits: [],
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
const EMPTY_PAGE: SearchPageWire = { titleHits: [], bodyHits: [], cursor: null, scanned: 2, total: 2, skipped: [] }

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
    list: vi.fn(async () => remoteOk([row('a', '竞品调研'), row('b', '基线')])),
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

/** 输入检索词并等到命中区上屏（检索有 250ms 去抖，交给 `findBy` 等）。 */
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

describe('检索 → 预览 → 命中跳转 → 还原点', () => {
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
})
