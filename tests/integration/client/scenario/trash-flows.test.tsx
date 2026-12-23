/**
 * 回收站面板的**用户场景层**：一条用例从"用户点了一下"写到"屏幕上剩下什么 / 请求发了什么"。
 *
 * 这一层是用户场景，替代逐组件 / 白盒断言，不重复实现细节：判据只有 ARIA 角色、可见文本、行还在不在，
 * 以及越过 seam 的那一次请求（`applyOutcomes` / `emptyTrash` 的入参）。controller 的 state、hook 的返回值、
 * 行上的 `data-*` 钩子都不在这里钉。逐组件的细节断言仍住 `tests/client/features/trash/`：本文件红了先看那边，
 * 别在这里补第二份同一判据。
 *
 * 假远端复用 `tests/client/support/fake-remote.ts` 那一份（不新造全局假件）。恢复 / 彻底删除 / 清空之后
 * 面板会把清单重读一遍，所以 `list` 的第二次回值就是"成功那一行真的没了"这条用户因果的现场；本文件
 * 不把"面板自己会重读"再抄一遍，只用它落出用户看得见的结果。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { BatchBar } from '../../../../src/client/features/batch/index.js'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import { enterSelection } from '../../../../src/client/state/batch-selection-store.js'
import type { ApplyOutcome, SearchPageWire, SearchPreviewWire, TrashRowWire } from '../../../../src/shared/wire.js'
import type { ApplyAction } from '../../../../src/shared/routes.js'
import { installWidthObserver } from '../../../client/support/observe-width.js'
import { createFakeRemote, remoteOk, type FakeRemote } from '../../../client/support/fake-remote.js'
import { failed, outcomes, restoreOutcomes, trashRow } from '../../../client/support/outcomes.js'
import { pick } from '../../../support/fixture.js'

/** 一条回收站行：标题是本文件唯一需要的用户可见身份，其余取 `outcomes.ts` 的缺省。 */
function row(entryId: string, title: string): TrashRowWire {
  return { ...trashRow(entryId, `session-${entryId}`), title }
}

/** 逐条 `/apply` 回执：恢复的成功支必须是一行真数据（单条的 `null` 是协议错），`fail` 点名的 id
 *  换成那一句失败原文——与 support/outcomes.ts 的两种构造器同一口径。 */
function receiptsOf(
  action: ApplyAction,
  ids: readonly string[],
  fail: Readonly<Record<string, string>> = {},
): ApplyOutcome[] {
  const receipts = action === 'restore' ? restoreOutcomes(ids) : outcomes(action, ids)
  return receipts.map((receipt) => {
    const message = fail[receipt.id]
    return message === undefined ? receipt : failed(action, receipt.id, message)
  })
}

/** 面板依赖面：`applyOutcomes` 按真实动作给回执，其余仍走假远端缺省。 */
function makeDeps(over: Partial<FakeRemote> = {}): FakeRemote {
  return createFakeRemote({
    applyOutcomes: vi.fn(async (action: ApplyAction, ids: readonly string[]) => remoteOk(receiptsOf(action, ids))),
    ...over,
  })
}

/** 宽档：RO 交回 1200 ⇒ 左清单右详情 / 命中预览。jsdom 量不到宽（恒 0），这趟替身是必需的。 */
function renderWide(deps: FakeRemote): void {
  const observer = installWidthObserver()
  render(<TrashPanel deps={deps} />)
  act(() => {
    observer.pump(1200)
  })
}

/** 检索命中的一页：只有一条正文命中（标题命中区不出现，检索框输入后落的就是这页）。 */
const HIT_PAGE: SearchPageWire = {
  titleHits: [],
  sessionIdHits: [],
  bodyHits: [
    {
      rowId: 'a',
      groupId: 'a',
      kind: 'body',
      role: 'user',
      time: 1,
      messageIndex: 0,
      snippet: '…附件在这个会话里…',
      ranges: [],
      isChild: false,
    },
  ],
  cursor: null,
  scanned: 2,
  total: 2,
  skipped: [],
}

/** 命中预览：一条命中消息，位置 1 / 1（点击那一处命中后右栏该显示的东西）。 */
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
        time: 1,
        text: '正文里提到附件',
        truncated: false,
        isHit: true,
        ranges: [],
      },
    ],
  }
}

describe('回收站 · 用户场景', () => {
  it('单条恢复：点行内「恢复」并带上这一条，成功后那一行从清单里消失', async () => {
    const deps = makeDeps({
      list: vi
        .fn()
        .mockResolvedValueOnce(remoteOk([row('a', '待恢复的会话')]))
        .mockResolvedValue(remoteOk([])),
    })
    renderWide(deps)
    const line = await screen.findByRole('row', { name: /待恢复的会话/ })
    fireEvent.click(within(line).getByRole('button', { name: '恢复' }))
    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith('restore', ['a'])
    })
    expect(await screen.findByText('回收站是空的')).toBeInTheDocument()
    expect(screen.queryByRole('row', { name: /待恢复的会话/ })).toBeNull()
  })

  it('批量恢复部分失败：成功行消失，失败原因留在失败行自己身上', async () => {
    const entries = [row('a', '第一条'), row('b', '第二条')]
    const deps = makeDeps({
      list: vi
        .fn()
        .mockResolvedValueOnce(remoteOk(entries))
        .mockResolvedValue(remoteOk([pick(entries, 1)])),
      applyOutcomes: vi.fn(async (action: ApplyAction, ids: readonly string[]) =>
        remoteOk(receiptsOf(action, ids, { b: '原项目目录已不存在' })),
      ),
    })
    renderWide(deps)
    // 宽档两栏同时在屏上，同一个标题会出现在清单行与详情头两处 ⇒ 就绪屏障只能写 findAll。
    await screen.findAllByText('第一条')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(screen.getByRole('row', { name: /第一条/ }))
    fireEvent.click(screen.getByRole('row', { name: /第二条/ }))
    expect(await screen.findByText('已选 2 / 2')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '恢复 2 条' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '恢复' }))
    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith('restore', ['a', 'b'])
    })
    const kept = await screen.findByRole('row', { name: /第二条/ })
    expect(within(kept).getByText('原项目目录已不存在')).toBeInTheDocument()
    expect(screen.queryByRole('row', { name: /第一条/ })).toBeNull()
  })

  it('彻底删除：先出确认框且不发请求，确认后才走一次 purge', async () => {
    const deps = makeDeps({
      list: vi
        .fn()
        .mockResolvedValueOnce(remoteOk([row('a', '待彻底删除的会话')]))
        .mockResolvedValue(remoteOk([])),
    })
    renderWide(deps)
    const line = await screen.findByRole('row', { name: /待彻底删除的会话/ })
    fireEvent.click(within(line).getByRole('button', { name: /^彻底删除/ }))
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText(/没有任何副本可以恢复/)).toBeInTheDocument()
    fireEvent.click(dialog.getByRole('button', { name: '彻底删除' }))
    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith('purge', ['a'])
    })
    expect(deps.applyOutcomes).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('回收站是空的')).toBeInTheDocument()
  })

  it('清空回收站：先确认，确认后 emptyTrash 只调一次', async () => {
    const deps = makeDeps({
      list: vi
        .fn()
        .mockResolvedValueOnce(remoteOk([row('a', '第一条'), row('b', '第二条')]))
        .mockResolvedValue(remoteOk([])),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '清空回收站…' }))
    expect(deps.emptyTrash).not.toHaveBeenCalled()
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText(/没有任何副本可以恢复/)).toBeInTheDocument()
    fireEvent.click(dialog.getByRole('button', { name: '彻底删除' }))
    await waitFor(() => {
      expect(deps.emptyTrash).toHaveBeenCalledTimes(1)
    })
    expect(await screen.findByText('回收站是空的')).toBeInTheDocument()
  })

  it('宿主批量多选同时开着时，面板内多选快捷键归面板：Delete 不误删宿主勾选集', async () => {
    const deps = makeDeps({
      list: vi.fn(async () => remoteOk([row('a', '待彻底删除的会话')])),
    })
    const observer = installWidthObserver()
    render(
      <>
        <TrashPanel deps={deps} />
        <BatchBar deps={deps} />
      </>,
    )
    act(() => {
      observer.pump(1200)
    })
    await screen.findAllByText('待彻底删除的会话')

    // 宿主侧栏先按自己的菜单进了批量多选，并勾着一条会话。
    act(() => {
      enterSelection({ sessionId: 'host-session', title: '宿主会话' })
    })
    // 即使面板尚未进多选，焦点明确在面板中时也不能写宿主名单。
    const panelRow = screen.getByRole('row', { name: /待彻底删除的会话/ })
    await act(async () => {
      fireEvent.keyDown(panelRow, { key: 'Delete' })
    })
    expect(deps.applyOutcomes).not.toHaveBeenCalledWith('delete', ['host-session'])
    // 面板自己的多选与勾选也开着。
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(screen.getByRole('row', { name: /待彻底删除的会话/ }))
    expect(await screen.findByText('已选 1 / 1')).toBeInTheDocument()

    fireEvent.keyDown(screen.getByRole('row', { name: /待彻底删除的会话/ }), { key: 'Delete' })
    expect(await screen.findByText('彻底删除 1 个会话？')).toBeInTheDocument()
    expect(deps.applyOutcomes).not.toHaveBeenCalledWith('delete', ['host-session'])
  })

  it('检索 → 预览：输入查询命中后，选中一处命中就看到那段正文', async () => {
    const deps = makeDeps({
      list: vi.fn(async () => remoteOk([row('a', '竞品调研'), row('b', '基线')])),
      search: vi.fn(async () => remoteOk(HIT_PAGE)),
      searchPreview: vi.fn(async (input) => remoteOk(previewOf(input))),
    })
    renderWide(deps)
    await screen.findAllByText('竞品调研')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '附件' } })
    expect(await screen.findByText('正文命中')).toBeInTheDocument()
    expect(deps.search).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'trash', query: '附件' }),
      expect.any(AbortSignal),
    )
    fireEvent.click(screen.getByRole('button', { name: /附件在这个会话里/ }))
    expect(await screen.findByText(/命中预览 · 第 1 \/ 1 处/)).toBeInTheDocument()
    expect(screen.getByText('正文里提到附件')).toBeInTheDocument()
    expect(deps.searchPreview).toHaveBeenCalledWith(
      expect.objectContaining({ rowId: 'a', messageIndex: 0 }),
      expect.any(AbortSignal),
    )
  })
})
