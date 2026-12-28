/**
 * 彻底删除 / 清空回收站的**用户场景层**：确认框（先确认再发请求）、确认时现测的释放量、写入在飞的进度行，
 * 以及落定后清单的可见结果。
 *
 * 读取走网络边界：`search`（检索行）、`list`（重读后行没了）、`releasePreview`（确认框那行"将释放"）、`progress`（在飞 k/N）；
 * 写入用 `applyOutcomes` / `emptyTrash`。不钉 pending 状态机内部，也不钉行上 `data-*` 钩子。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import type { PurgeResultLike, RemoteOutcome } from '../../../../src/client/api/remote.js'
import type { ApplyOutcome, WriteProgressWire } from '../../../../src/shared/wire.js'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import { installWidthObserver } from '../../../client/support/observe-width.js'
import { listOk, createFakeRemote, remoteFail, remoteOk, type FakeRemote } from '../../../client/support/fake-remote.js'
import { ok, trashRow } from '../../../client/support/outcomes.js'

/** 一条回收站行：标题是用户可见身份，其余取 `outcomes.ts` 的缺省。 */
function row(entryId: string, title: string) {
  return { ...trashRow(entryId, `session-${entryId}`), title }
}

/** 宽档：左清单右详情（jsdom 量不到宽度，这趟替身是必需的）。 */
function renderWide(deps: FakeRemote): void {
  const observer = installWidthObserver()
  render(<TrashPanel deps={deps} />)
  act(() => {
    observer.pump(1200)
  })
}

/** 在飞的进度快照：清空与彻底删除各一格（认领按 action 与 ids）。 */
function progressOf(
  action: 'purge' | 'empty',
  ids: readonly string[],
): () => Promise<RemoteOutcome<WriteProgressWire>> {
  return async () =>
    remoteOk({
      status: 'running',
      action,
      ids: [...ids],
      done: 0,
      total: ids.length,
      step: 'deleting',
      startedAt: Date.now(),
    })
}

describe('彻底删除与清空 · 用户场景', () => {
  afterEach(() => {
    getDefaultClientScene().capabilities.reset()
  })

  it('未授权彻底删除时隐藏导入清单（空表不留工具栏）；撤权会收起已打开的导入弹窗', async () => {
    const scene = getDefaultClientScene()
    scene.capabilities.setPurgeSelection(false)
    const deps = createFakeRemote({ list: vi.fn().mockResolvedValue(listOk([])) })
    renderWide(deps)
    await screen.findByText('回收站是空的')
    expect(screen.queryByRole('button', { name: '导入清单' })).toBeNull()
    act(() => {
      scene.capabilities.setPurgeSelection(true)
    })
    fireEvent.click(await screen.findByRole('button', { name: '导入清单' }))
    expect(screen.getByRole('dialog')).toBeVisible()
    act(() => {
      scene.capabilities.setPurgeSelection(false)
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('button', { name: '导入清单' })).toBeNull()
  })

  it('输入错误、修改清单码或取消都保留原勾选，晚到的查询结果不能套到新码上', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const before = row('a', '已选会话')
    const target = row('b', '另一个会话')
    const selection = remoteOk({ total: 1, entries: [target] })
    let resolveLookup!: (value: typeof selection) => void
    const pending = new Promise<typeof selection>((resolve) => {
      resolveLookup = resolve
    })
    const deps = createFakeRemote({ list: vi.fn().mockResolvedValue(listOk([before, target])) })
    deps.purgeSelection.mockReturnValueOnce(pending)
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '多选' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /已选会话/ }))
    fireEvent.click(screen.getByRole('button', { name: '导入清单' }))
    const dialog = within(screen.getByRole('dialog'))
    const input = dialog.getByRole('textbox')
    const lookup = () => fireEvent.click(dialog.getByRole('button', { name: '导入并勾选' }))
    fireEvent.change(input, { target: { value: 'bad' } })
    lookup()
    expect(dialog.getByRole('alert')).toBeVisible()
    expect(deps.purgeSelection).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'K7M9-X2PF' } })
    lookup()
    fireEvent.change(input, { target: { value: 'AP23-AP23' } })
    lookup()
    expect(await dialog.findByRole('alert')).toBeVisible()
    await act(async () => {
      resolveLookup(selection)
      await pending
    })
    expect(dialog.queryByText(target.title)).toBeNull()
    fireEvent.click(dialog.getByRole('button', { name: '取消' }))
    expect(screen.getByRole('checkbox', { name: /已选会话/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /另一个会话/ })).not.toBeChecked()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('清单码全部匹配时自动关窗并进入仅看已选，可直接核对对应条目且不发写请求', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const first = row('a', '原来的会话')
    const target = row('b', '待删除的会话')
    const deps = createFakeRemote({
      list: vi.fn().mockResolvedValue(listOk([first, target])),
      purgeSelection: vi.fn().mockResolvedValue(remoteOk({ total: 1, entries: [target] })),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '导入清单' }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'K7M9-X2PF' } })
    fireEvent.click(dialog.getByRole('button', { name: '导入并勾选' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('checkbox', { name: /待删除的会话/ })).toBeChecked()
    expect(screen.queryByRole('checkbox', { name: /原来的会话/ })).toBeNull()
    expect(screen.getByRole('button', { name: '显示全部' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '显示全部' }))
    expect(screen.getByRole('checkbox', { name: /原来的会话/ })).not.toBeChecked()
    expect(screen.getByRole('button', { name: '仅看已选' })).toBeVisible()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('清单码只替换勾选：原选择不混入，跳过失效项，仍须手动确认才发送明确条目', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const before = row('a', '原来的勾选')
    const target = row('b', '助手移入的会话')
    const deps = createFakeRemote({
      list: vi
        .fn()
        .mockResolvedValueOnce(listOk([before]))
        .mockResolvedValue(listOk([before, target])),
      purgeSelection: vi.fn().mockResolvedValue(remoteOk({ total: 2, entries: [target] })),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '多选' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /原来的勾选/ }))
    expect(deps.purgeSelection).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '导入清单' }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText(/替换.*1/)).toBeVisible()
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: ' k7m9x2pf ' } })
    fireEvent.click(dialog.getByRole('button', { name: '导入并勾选' }))
    expect(await dialog.findByText(/跳过.*1/)).toBeVisible()
    fireEvent.click(dialog.getByRole('button', { name: '选中 1 组' }))
    expect(screen.getByRole('checkbox', { name: /助手移入的会话/ })).toBeChecked()
    expect(screen.queryByRole('checkbox', { name: /原来的勾选/ })).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '彻底删除 1 条' }))
    const confirm = within(screen.getByRole('dialog'))
    expect(confirm.getByText(target.title)).toBeVisible()
    expect(confirm.queryByText(before.title)).toBeNull()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
    fireEvent.click(confirm.getByRole('button', { name: '彻底删除' }))
    await waitFor(() =>
      expect(deps.applyOutcomes).toHaveBeenCalledWith('purge', ['b'], {
        selectionCode: 'K7M9-X2PF',
        purgeRevisions: [target.purgeRevision],
      }),
    )
    expect(deps.emptyTrash).not.toHaveBeenCalled()
  })

  it('导入长组时“仅看已选”不截断默认窗口，最后一条已选也能核对', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const many = Array.from({ length: 105 }, (_, index) => row(`e${index}`, `会话 ${index}`))
    const deps = createFakeRemote({
      list: vi.fn().mockResolvedValue(listOk(many)),
      purgeSelection: vi.fn().mockResolvedValue(remoteOk({ total: many.length, entries: many })),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '导入清单' }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'K7M9-X2PF' } })
    fireEvent.click(dialog.getByRole('button', { name: '导入并勾选' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('button', { name: '显示全部' })).toBeVisible()
    expect(screen.getByRole('checkbox', { name: /会话 104/ })).toBeChecked()
    expect(screen.queryByText(/显示更多/)).toBeNull()
  })

  it('彻底删除：先确认再发请求；在飞时出进度行，落定后行消失、框收起', async () => {
    const target = row('a', '待彻底删除的会话')
    let releasePurge!: (value: RemoteOutcome<ApplyOutcome[]>) => void
    const applyOutcomes = vi.fn(
      () =>
        new Promise<RemoteOutcome<ApplyOutcome[]>>((resolve) => {
          releasePurge = resolve
        }),
    )
    const deps = createFakeRemote({
      list: vi
        .fn()
        .mockResolvedValueOnce(listOk([target]))
        .mockResolvedValue(listOk([])),
      applyOutcomes,
      progress: vi.fn(progressOf('purge', ['a'])),
    })
    renderWide(deps)

    const line = await screen.findByRole('row', { name: /待彻底删除的会话/ })
    fireEvent.click(within(line).getByRole('button', { name: /^彻底删除/ }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText(/没有任何副本可以恢复/)).toBeInTheDocument()
    expect(applyOutcomes).not.toHaveBeenCalled()

    fireEvent.click(dialog.getByRole('button', { name: '彻底删除' }))
    expect(await screen.findByText(/正在彻底删除 0\/1 · 删除中/)).toBeInTheDocument()
    expect(applyOutcomes).toHaveBeenCalledTimes(1)
    expect(applyOutcomes).toHaveBeenCalledWith('purge', ['a'], { purgeRevisions: [target.purgeRevision] })

    await act(async () => {
      releasePurge(remoteOk([ok('purge', 'a', { removed: 1, freedBytes: 10 })]))
    })
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(await screen.findByText('回收站是空的')).toBeInTheDocument()
  })

  it.each(['单删', '清空', '超时'])('%s 后已无父行，面板仍能区分部分删除和结果未知', async (mode) => {
    const target = row('a', '待删除的会话')
    const failure =
      mode === '超时'
        ? { code: 'client/unknown', message: '请求超时' }
        : { code: 'sessiondelete/io', message: '子会话仍在', details: { removed: 1, freedBytes: 200 } }
    const deps = createFakeRemote({
      list: vi
        .fn()
        .mockResolvedValueOnce(listOk([target]))
        .mockResolvedValue(listOk([])),
      applyOutcomes: vi
        .fn()
        .mockResolvedValue(
          mode === '超时'
            ? remoteFail(failure)
            : remoteOk([{ id: target.id, action: 'purge', ok: false, error: failure }]),
        ),
      emptyTrash: vi.fn().mockResolvedValue(remoteFail(failure)),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: mode === '清空' ? /^清空回收站/ : /^彻底删除/ }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '彻底删除' }))
    expect(await screen.findByText('回收站是空的')).toBeVisible()
    expect(
      screen.getByText(mode === '超时' ? /未取得.*结果.*请求超时/ : /1 个会话目录.*无法恢复.*子会话仍在/),
    ).toBeVisible()
    expect(screen.queryByText('回收站读不到')).toBeNull()
  })

  it('确认后清单发生变化，清空被拒绝后出现新行和提示，只有重新确认才会再写', async () => {
    const original = [row('a', '原来的会话')]
    const latest = [...original, row('b', '另一页刚移入的会话')]
    const deps = createFakeRemote({
      list: vi
        .fn()
        .mockResolvedValueOnce(listOk(original, 'a'.repeat(43)))
        .mockResolvedValue(listOk(latest, 'b'.repeat(43))),
      emptyTrash: vi
        .fn()
        .mockResolvedValueOnce(remoteFail({ code: 'sessiondelete/not-found', message: '范围变化，请重新核对' }))
        .mockResolvedValue(remoteOk({ removed: 2, freedBytes: 10 })),
    })
    renderWide(deps)
    async function confirm() {
      fireEvent.click(await screen.findByRole('button', { name: '清空回收站…' }))
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '彻底删除' }))
    }
    await confirm()
    expect(await screen.findByRole('row', { name: /另一页刚移入的会话/ })).toBeVisible()
    expect(screen.getByText(/范围变化，请重新核对/)).toBeVisible()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(deps.emptyTrash).toHaveBeenCalledTimes(1)
    expect(deps.emptyTrash).toHaveBeenCalledWith('a'.repeat(43))
    await confirm()
    await waitFor(() => expect(deps.emptyTrash).toHaveBeenLastCalledWith('b'.repeat(43)))
  })

  it('清空回收站：确认后只发一次 emptyTrash；在飞时有自己的进度行，落定后回到空态', async () => {
    let releaseEmpty!: (value: RemoteOutcome<PurgeResultLike>) => void
    const emptyTrash = vi.fn(
      () =>
        new Promise<RemoteOutcome<PurgeResultLike>>((resolve) => {
          releaseEmpty = resolve
        }),
    )
    const deps = createFakeRemote({
      list: vi
        .fn()
        .mockResolvedValueOnce(listOk([row('a', '第一条'), row('b', '第二条')]))
        .mockResolvedValue(listOk([])),
      emptyTrash,
      progress: vi.fn(progressOf('empty', ['a', 'b'])),
    })
    renderWide(deps)

    fireEvent.click(await screen.findByRole('button', { name: '清空回收站…' }))
    expect(emptyTrash).not.toHaveBeenCalled()
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: '彻底删除' }))

    expect(await screen.findByText(/正在清空回收站 0\/2 · 删除中/)).toBeInTheDocument()
    expect(emptyTrash).toHaveBeenCalledTimes(1)

    await act(async () => {
      releaseEmpty(remoteOk({ removed: 2, freedBytes: 20 }))
    })
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(await screen.findByText('回收站是空的')).toBeInTheDocument()
  })

  it.each(['普通清单', '检索结果'])('%s 释放量测到另一代会话时收回旧确认，刷新列表且不发送删除', async (source) => {
    const original = row('a', '之前的会话')
    const current = { ...original, title: '重新移入的会话', purgeRevision: 'n'.repeat(43) }
    const deps = createFakeRemote({
      list: vi
        .fn()
        .mockResolvedValueOnce(listOk([original]))
        .mockResolvedValue(listOk([current])),
      search: vi.fn(async () =>
        remoteOk({
          titleHits: [],
          bodyHits: [],
          cursor: null,
          scanned: 1,
          total: 1,
          skipped: [],
          sessionIdHits: [
            {
              kind: 'sessionId' as const,
              rowId: original.id,
              groupId: original.id,
              isChild: false,
              snippet: original.sessionId,
              ranges: [],
            },
          ],
        }),
      ),
      releasePreview: vi
        .fn()
        .mockResolvedValue(
          remoteOk({ groups: [{ id: current.id, bytes: 1203, purgeRevision: current.purgeRevision }] }),
        ),
    })
    renderWide(deps)
    if (source === '检索结果') {
      fireEvent.change(await screen.findByRole('searchbox'), { target: { value: original.sessionId } })
      await screen.findByRole('grid', { name: '检索结果' })
    }
    const line = await screen.findByRole('row', { name: /之前的会话/ })
    fireEvent.click(within(line).getByRole('button', { name: /^彻底删除/ }))
    // 刷新清单后，控制器才会按新一代的条目撤销旧确认。等两个可见结果都落定。
    await waitFor(() => {
      expect(screen.getByRole('row', { name: /重新移入的会话/ })).toBeVisible()
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    if (source === '检索结果') expect(screen.getByRole('searchbox')).toHaveValue(original.sessionId)
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('确认框现测「将释放」：读得到就显示那行实测字节，读不到只说无法测量', async () => {
    const measured = createFakeRemote({
      list: vi
        .fn()
        .mockResolvedValueOnce(listOk([row('a', '待删除')]))
        .mockResolvedValue(listOk([])),
      releasePreview: vi.fn(async () =>
        remoteOk({ groups: [{ id: 'a', bytes: 162, purgeRevision: row('a', '待删除').purgeRevision }] }),
      ),
    })
    renderWide(measured)
    const line = await screen.findByRole('row', { name: /待删除/ })
    fireEvent.click(within(line).getByRole('button', { name: /^彻底删除/ }))
    expect(await screen.findByText(/162B/)).toBeInTheDocument()
  })

  it('取消彻底删除：不发请求，行还在', async () => {
    const applyOutcomes = vi.fn(async () => remoteOk<ApplyOutcome[]>([]))
    const deps = createFakeRemote({
      list: vi.fn(async () => listOk([row('a', '留下的会话')])),
      applyOutcomes,
    })
    renderWide(deps)
    const line = await screen.findByRole('row', { name: /留下的会话/ })
    fireEvent.click(within(line).getByRole('button', { name: /^彻底删除/ }))

    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(applyOutcomes).not.toHaveBeenCalled()
    expect(screen.getByRole('row', { name: /留下的会话/ })).toBeInTheDocument()
  })

  it('取消清空：emptyTrash 一次都不发', async () => {
    const emptyTrash = vi.fn(async () => remoteOk({ removed: 0, freedBytes: 0 }))
    const deps = createFakeRemote({
      list: vi.fn(async () => listOk([row('a', '第一条'), row('b', '第二条')])),
      emptyTrash,
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '清空回收站…' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }))
    expect(emptyTrash).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('清空在飞时取消与关闭都被按住：框不消失、写不重发', async () => {
    let releaseEmpty!: (value: RemoteOutcome<PurgeResultLike>) => void
    const emptyTrash = vi.fn(
      () =>
        new Promise<RemoteOutcome<PurgeResultLike>>((resolve) => {
          releaseEmpty = resolve
        }),
    )
    const deps = createFakeRemote({
      list: vi
        .fn()
        .mockResolvedValueOnce(listOk([row('a', '第一条')]))
        .mockResolvedValue(listOk([])),
      emptyTrash,
      progress: vi.fn(progressOf('empty', ['a'])),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '清空回收站…' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '彻底删除' }))
    await screen.findByText(/正在清空回收站/)

    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByRole('button', { name: '取消' })).toBeDisabled()
    fireEvent.click(dialog.getByRole('button', { name: '关闭' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(emptyTrash).toHaveBeenCalledTimes(1)

    await act(async () => {
      releaseEmpty(remoteOk({ removed: 1, freedBytes: 10 }))
    })
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })
})
