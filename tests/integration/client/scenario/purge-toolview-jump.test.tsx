/**
 * 会话内工具回执直达回收站：`pendingPurgeImport` 投递后，回收站切档、展开、查码重验、再决定直接
 * 进入「仅看已选」或落回预填对话框。覆盖整批有效、过期、部分失效、已有勾选与写锁互斥。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import type { RemoteOutcome } from '../../../../src/client/api/remote.js'
import type { ApplyOutcome, PurgeSelectionWire, TrashRowWire, WriteProgressWire } from '../../../../src/shared/wire.js'
import type { ApplyAction } from '../../../../src/shared/routes.js'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import { installWidthObserver } from '../../../client/support/observe-width.js'
import { createFakeRemote, remoteFail, remoteOk, type FakeRemote } from '../../../client/support/fake-remote.js'
import { outcomes, restoreOutcomes, trashRow } from '../../../client/support/outcomes.js'

function row(entryId: string, title: string): TrashRowWire {
  return { ...trashRow(entryId, `session-${entryId}`), title }
}

function renderWide(deps: FakeRemote, strict = false): void {
  const observer = installWidthObserver()
  render(
    strict ? (
      <StrictMode>
        <TrashPanel deps={deps} />
      </StrictMode>
    ) : (
      <TrashPanel deps={deps} />
    ),
  )
  act(() => {
    observer.pump(1200)
  })
}

function defer<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((inner) => {
    resolve = inner
  })
  return { promise, resolve }
}

const pending = (): Promise<RemoteOutcome<WriteProgressWire>> => Promise.resolve(remoteOk({ status: 'idle' }))

describe('工具回执直达回收站 · 待导入清单码', () => {
  afterEach(() => {
    getDefaultClientScene().pendingPurgeImport.reset()
    getDefaultClientScene().capabilities.reset()
  })

  it('整批有效且无其它勾选：从归档档切回回收站、清检索并进入仅看已选', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const before = row('a', '原来的会话')
    const target = row('b', '待删除的会话')
    const deps = createFakeRemote({
      list: vi.fn().mockResolvedValue(remoteOk([before, target])),
      purgeSelection: vi.fn().mockResolvedValue(remoteOk({ total: 1, entries: [{ id: 'b', deletedAt: 0 }] })),
    })
    renderWide(deps)
    await screen.findByRole('row', { name: /原来的会话/ })

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索标题、正文与会话 id' }), {
      target: { value: '原来' },
    })
    fireEvent.click(screen.getByRole('button', { name: '归档' }))
    expect(screen.getByRole('button', { name: '归档' })).toHaveAttribute('aria-pressed', 'true')

    act(() => {
      getDefaultClientScene().pendingPurgeImport.set({ token: 1, code: 'K7M9-X2PF' })
    })

    await waitFor(() => expect(deps.purgeSelection).toHaveBeenCalledTimes(1))
    expect(deps.purgeSelection).toHaveBeenCalledWith('K7M9-X2PF', expect.any(AbortSignal))
    expect(await screen.findByRole('button', { name: '显示全部' })).toBeVisible()
    expect(screen.getByRole('checkbox', { name: /待删除的会话/ })).toBeChecked()
    expect(screen.queryByRole('checkbox', { name: /原来的会话/ })).toBeNull()
    expect(screen.getByRole('button', { name: '回收站' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('searchbox', { name: '搜索标题、正文与会话 id' })).toHaveValue('')
    expect(getDefaultClientScene().pendingPurgeImport.get()).toBeNull()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('检索中且左栏折叠时自动展开列表并清检索', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const target = row('a', '待删除的会话')
    const deps = createFakeRemote({
      list: vi.fn().mockResolvedValue(remoteOk([target])),
      purgeSelection: vi.fn().mockResolvedValue(remoteOk({ total: 1, entries: [{ id: 'a', deletedAt: 0 }] })),
    })
    renderWide(deps)
    await screen.findByRole('row', { name: /待删除的会话/ })
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索标题、正文与会话 id' }), {
      target: { value: '待删除' },
    })
    fireEvent.click(screen.getByRole('button', { name: '收起会话列表' }))
    expect(screen.getByRole('button', { name: '展开会话列表' })).toHaveAttribute('aria-expanded', 'false')

    act(() => {
      getDefaultClientScene().pendingPurgeImport.set({ token: 1, code: 'K7M9-X2PF' })
    })

    expect(await screen.findByRole('button', { name: '显示全部' })).toBeVisible()
    expect(screen.getByRole('checkbox', { name: /待删除的会话/ })).toBeChecked()
    expect(screen.getByRole('searchbox', { name: '搜索标题、正文与会话 id' })).toHaveValue('')
    fireEvent.click(screen.getByRole('button', { name: '退出多选' }))
    expect(screen.getByRole('button', { name: '收起会话列表' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('StrictMode 重挂 effect 后仍完成首次查码导入', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const target = row('a', '待删除的会话')
    const deps = createFakeRemote({
      list: vi.fn().mockResolvedValue(remoteOk([target])),
      purgeSelection: vi.fn().mockResolvedValue(remoteOk({ total: 1, entries: [{ id: 'a', deletedAt: 0 }] })),
    })
    act(() => {
      getDefaultClientScene().pendingPurgeImport.set({ token: 1, code: 'K7M9-X2PF' })
    })
    renderWide(deps, true)

    expect(await screen.findByRole('button', { name: '显示全部' })).toBeVisible()
    expect(screen.getByRole('checkbox', { name: /待删除的会话/ })).toBeChecked()
    expect(getDefaultClientScene().pendingPurgeImport.get()).toBeNull()
  })

  it('待导入码处理中用户切到归档档时不被强行拉回', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const lookup = defer<RemoteOutcome<PurgeSelectionWire>>()
    const deps = createFakeRemote({
      list: vi.fn().mockResolvedValue(remoteOk([row('a', '会话')])),
      purgeSelection: vi.fn().mockReturnValue(lookup.promise),
    })
    renderWide(deps)
    await screen.findByRole('row', { name: /会话/ })

    act(() => {
      getDefaultClientScene().pendingPurgeImport.set({ token: 1, code: 'K7M9-X2PF' })
    })
    await waitFor(() => expect(deps.purgeSelection).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: '归档' }))
    expect(screen.getByRole('button', { name: '归档' })).toHaveAttribute('aria-pressed', 'true')

    await act(async () => {
      lookup.resolve(remoteOk({ total: 1, entries: [{ id: 'a', deletedAt: 0 }] }))
      await lookup.promise
    })
    expect(screen.getByRole('button', { name: '归档' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('清单码失效：预填对话框并显示错误', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const deps = createFakeRemote({
      list: vi.fn().mockResolvedValue(remoteOk([row('a', '留下的会话')])),
      purgeSelection: vi.fn().mockResolvedValue(remoteOk({ total: 0, entries: [] })),
    })
    renderWide(deps)
    await screen.findByRole('row', { name: /留下的会话/ })

    act(() => {
      getDefaultClientScene().pendingPurgeImport.set({ token: 1, code: 'K7M9-X2PF' })
    })

    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.getByRole('textbox', { name: '清单码' })).toHaveValue('K7M9-X2PF')
    expect(await dialog.findByRole('alert')).toHaveTextContent('清单码无效或已过期，请向助手索取新码。')
    expect(getDefaultClientScene().pendingPurgeImport.get()).toBeNull()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('清单重读失败时落回预填对话框并显示失败原因', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const deps = createFakeRemote({
      list: vi.fn().mockResolvedValue(remoteFail({ code: 'sessiondelete/io', message: '清单读不到' })),
      purgeSelection: vi.fn().mockResolvedValue(remoteOk({ total: 1, entries: [{ id: 'a', deletedAt: 0 }] })),
    })
    renderWide(deps)
    await screen.findByText('回收站读不到')

    act(() => {
      getDefaultClientScene().pendingPurgeImport.set({ token: 1, code: 'K7M9-X2PF' })
    })

    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.getByRole('textbox', { name: '清单码' })).toHaveValue('K7M9-X2PF')
    expect(await dialog.findByRole('alert')).toHaveTextContent('清单读不到')
    expect(getDefaultClientScene().pendingPurgeImport.get()).toBeNull()
  })

  it('部分条目失效：预填对话框展示剩余有效条目，确认后才替换勾选', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const first = row('a', '原来的会话')
    const target = row('b', '助手移入的会话')
    const deps = createFakeRemote({
      list: vi.fn().mockResolvedValue(remoteOk([first, target])),
      purgeSelection: vi.fn().mockResolvedValue(remoteOk({ total: 2, entries: [{ id: 'b', deletedAt: 0 }] })),
    })
    renderWide(deps)
    await screen.findByRole('row', { name: /原来的会话/ })

    act(() => {
      getDefaultClientScene().pendingPurgeImport.set({ token: 1, code: 'K7M9-X2PF' })
    })

    const dialog = within(await screen.findByRole('dialog'))
    expect(await dialog.findByText('已跳过 1 组不存在或范围有变的会话。')).toBeVisible()
    expect(dialog.getByText('助手移入的会话')).toBeVisible()
    expect(screen.queryByRole('button', { name: '显示全部' })).toBeNull()
    fireEvent.click(dialog.getByRole('button', { name: '选中 1 组' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('button', { name: '显示全部' })).toBeVisible()
    expect(screen.getByRole('checkbox', { name: /助手移入的会话/ })).toBeChecked()
    expect(screen.queryByRole('checkbox', { name: /原来的会话/ })).toBeNull()
  })

  it('已有其它手动勾选：不静默替换，对话框确认后才替换', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const before = row('a', '原来的勾选')
    const target = row('b', '助手移入的会话')
    const deps = createFakeRemote({
      list: vi.fn().mockResolvedValue(remoteOk([before, target])),
      purgeSelection: vi.fn().mockResolvedValue(remoteOk({ total: 1, entries: [{ id: 'b', deletedAt: 0 }] })),
    })
    renderWide(deps)
    await screen.findByRole('row', { name: /原来的勾选/ })
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /原来的勾选/ }))
    expect(screen.getByRole('checkbox', { name: /原来的勾选/ })).toBeChecked()

    act(() => {
      getDefaultClientScene().pendingPurgeImport.set({ token: 1, code: 'K7M9-X2PF' })
    })

    const dialog = within(await screen.findByRole('dialog'))
    expect(await dialog.findByText('将替换当前已选的 1 组，包括隐藏的勾选。')).toBeVisible()
    expect(dialog.getByRole('textbox', { name: '清单码' })).toHaveValue('K7M9-X2PF')
    // 未确认前不自动替换。
    expect(screen.getByRole('dialog')).toBeVisible()
    expect(screen.getByRole('checkbox', { name: /原来的勾选/ })).toBeChecked()
    fireEvent.click(dialog.getByRole('button', { name: '选中 1 组' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('checkbox', { name: /助手移入的会话/ })).toBeChecked()
    expect(screen.queryByRole('checkbox', { name: /原来的勾选/ })).toBeNull()
  })

  it('写锁在飞时暂缓接管，写动作落定后再查码导入', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const only = row('a', '会话一')
    const restore = defer<RemoteOutcome<ApplyOutcome[]>>()
    const applyOutcomes = vi.fn((action: ApplyAction, ids: readonly string[]) =>
      action === 'restore' ? restore.promise : Promise.resolve(remoteOk(outcomes(action, ids))),
    )
    const deps = createFakeRemote({
      list: vi.fn().mockResolvedValue(remoteOk([only])),
      purgeSelection: vi.fn().mockResolvedValue(remoteOk({ total: 1, entries: [{ id: 'a', deletedAt: 0 }] })),
      applyOutcomes,
      progress: vi.fn(pending),
    })
    renderWide(deps)
    const line = await screen.findByRole('row', { name: /会话一/ })
    fireEvent.click(within(line).getByRole('button', { name: '恢复' }))
    await waitFor(() => expect(applyOutcomes).toHaveBeenCalledTimes(1))

    act(() => {
      getDefaultClientScene().pendingPurgeImport.set({ token: 1, code: 'K7M9-X2PF' })
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(deps.purgeSelection).not.toHaveBeenCalled()

    await act(async () => {
      restore.resolve(remoteOk(restoreOutcomes(['a'])))
      await restore.promise
    })
    await waitFor(() => expect(deps.purgeSelection).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('button', { name: '显示全部' })).toBeVisible()
    expect(screen.getByRole('checkbox', { name: /会话一/ })).toBeChecked()
  })

  it('直达查码在飞时用户手动打开导入框：旧查码撤回，晚到结果不关框、不改写输入也不自动勾选', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const before = row('a', '原来的会话')
    const target = row('b', '助手移入的会话')
    const lookup = defer<RemoteOutcome<PurgeSelectionWire>>()
    const deps = createFakeRemote({
      list: vi.fn().mockResolvedValue(remoteOk([before, target])),
      purgeSelection: vi.fn(() => lookup.promise),
    })
    renderWide(deps)
    await screen.findByRole('row', { name: /原来的会话/ })

    act(() => {
      getDefaultClientScene().pendingPurgeImport.set({ token: 1, code: 'K7M9-X2PF' })
    })
    await waitFor(() => expect(deps.purgeSelection).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: '导入清单' }))
    const dialog = within(await screen.findByRole('dialog'))
    const input = dialog.getByRole('textbox', { name: '清单码' })
    fireEvent.change(input, { target: { value: 'A2B3-C4D5' } })

    await act(async () => {
      lookup.resolve(remoteOk({ total: 1, entries: [{ id: 'b', deletedAt: 0 }] }))
      await lookup.promise
      await Promise.resolve()
    })

    expect(screen.getByRole('dialog')).toBeVisible()
    expect(dialog.getByRole('textbox', { name: '清单码' })).toHaveValue('A2B3-C4D5')
    expect(screen.queryByRole('button', { name: '显示全部' })).toBeNull()
    expect(screen.getByRole('row', { name: /原来的会话/ })).toBeVisible()
    expect(getDefaultClientScene().pendingPurgeImport.get()).toBeNull()
    expect(deps.purgeSelection).toHaveBeenCalledTimes(1)
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('直达查码在飞时切到归档档再切回回收站：旧票已作废，切回后不补跑查码也不弹框', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const lookup = defer<RemoteOutcome<PurgeSelectionWire>>()
    const deps = createFakeRemote({
      list: vi.fn().mockResolvedValue(remoteOk([row('a', '会话')])),
      purgeSelection: vi.fn().mockReturnValue(lookup.promise),
    })
    renderWide(deps)
    await screen.findByRole('row', { name: /会话/ })

    act(() => {
      getDefaultClientScene().pendingPurgeImport.set({ token: 1, code: 'K7M9-X2PF' })
    })
    await waitFor(() => expect(deps.purgeSelection).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: '归档' }))
    expect(screen.getByRole('button', { name: '归档' })).toHaveAttribute('aria-pressed', 'true')
    await act(async () => {
      await Promise.resolve()
    })
    expect(getDefaultClientScene().pendingPurgeImport.get()).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '回收站' }))
    expect(screen.getByRole('button', { name: '回收站' })).toHaveAttribute('aria-pressed', 'true')
    await act(async () => {
      await Promise.resolve()
    })

    expect(deps.purgeSelection).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('button', { name: '显示全部' })).toBeNull()
  })

  it('查码未完成时离开回收站面板（真卸载）：场景里的待导入票作废，不会留给下次进入补跑', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(true)
    const lookup = defer<RemoteOutcome<PurgeSelectionWire>>()
    const deps = createFakeRemote({
      list: vi.fn().mockResolvedValue(remoteOk([row('a', '会话')])),
      purgeSelection: vi.fn().mockReturnValue(lookup.promise),
    })
    const observer = installWidthObserver()
    const view = render(<TrashPanel deps={deps} />)
    act(() => {
      observer.pump(1200)
    })
    await screen.findByRole('row', { name: /会话/ })

    act(() => {
      getDefaultClientScene().pendingPurgeImport.set({ token: 1, code: 'K7M9-X2PF' })
    })
    await waitFor(() => expect(deps.purgeSelection).toHaveBeenCalledTimes(1))

    view.unmount()
    await act(async () => {
      await Promise.resolve()
    })
    expect(getDefaultClientScene().pendingPurgeImport.get()).toBeNull()
  })

  it('挂载时 purgeSelection 能力为 false：不进场掐掉直达查码，服务端重验后仍完成导入', async () => {
    getDefaultClientScene().capabilities.setPurgeSelection(false)
    const target = row('b', '助手移入的会话')
    const deps = createFakeRemote({
      list: vi.fn().mockResolvedValue(remoteOk([target])),
      purgeSelection: vi.fn().mockResolvedValue(remoteOk({ total: 1, entries: [{ id: 'b', deletedAt: 0 }] })),
    })
    getDefaultClientScene().pendingPurgeImport.set({ token: 1, code: 'K7M9-X2PF' })
    renderWide(deps)

    expect(await screen.findByRole('button', { name: '显示全部' })).toBeVisible()
    expect(screen.getByRole('checkbox', { name: /助手移入的会话/ })).toBeChecked()
    expect(getDefaultClientScene().pendingPurgeImport.get()).toBeNull()
    expect(deps.purgeSelection).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: '导入清单' })).toBeNull()
  })
})
