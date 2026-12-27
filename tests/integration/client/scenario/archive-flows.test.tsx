/**
 * 归档档的**用户场景层**：与 `trash-flows.test.tsx` 同一层、同一套判据——只写「点了什么、屏幕剩什么、
 * 越过 seam 的那一次请求」。
 *
 * 这里补的是回收站那张表覆盖不到的三条用户承诺：归档档可以一步解除归档、可以多选批量解除、
 * 归档里的会话可以移入回收站（可恢复动作，不弹确认框）。逐组件的细节仍住 `tests/client/features/trash/archive-*`，
 * 本文件红了先看那边。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import type { ArchiveListWire, ArchiveRowWire } from '../../../../src/shared/wire.js'
import type { ApplyAction } from '../../../../src/shared/routes.js'
import { installWidthObserver } from '../../../client/support/observe-width.js'
import { listOk, createFakeRemote, remoteOk, type FakeRemote } from '../../../client/support/fake-remote.js'
import { outcomes } from '../../../client/support/outcomes.js'
import { archiveRow } from '../../../client/support/fixtures.js'

/** 归档清单的一页：`/archive-list` 的成功值（`available:true` 那支）。 */
function archivePage(rows: readonly ArchiveRowWire[]): ArchiveListWire {
  return { available: true, rows: [...rows], totalBytes: 0, missingSizeCount: 0 }
}

/** 面板依赖面：`/list` 恒空（本文件只看归档档），归档两读与 `apply` 按用例给。 */
function makeDeps(over: Partial<FakeRemote> = {}): FakeRemote {
  return createFakeRemote({
    list: vi.fn(async () => listOk([])),
    applyOutcomes: vi.fn(async (action: ApplyAction, ids: readonly string[]) => remoteOk(outcomes(action, ids))),
    ...over,
  })
}

/** 宽档：RO 交回 1200 ⇒ 左清单右详情（jsdom 量不到宽度，这趟替身是必需的）。 */
function renderWide(deps: FakeRemote): void {
  const observer = installWidthObserver()
  render(<TrashPanel deps={deps} />)
  act(() => {
    observer.pump(1200)
  })
}

/** 切到归档档并等到那一行上屏。 */
async function openArchive(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: '归档' }))
}

describe('归档档 · 用户场景', () => {
  it('单行「解除归档」：只发一次 unarchive，成功后那一行从归档清单消失', async () => {
    const deps = makeDeps({
      archiveList: vi
        .fn()
        .mockResolvedValueOnce(remoteOk(archivePage([archiveRow('s1', { title: '已归档的会话' })])))
        .mockResolvedValue(remoteOk(archivePage([]))),
    })
    renderWide(deps)
    await openArchive()

    const line = await screen.findByRole('row', { name: /已归档的会话/ })
    fireEvent.click(within(line).getByRole('button', { name: '解除归档' }))

    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith('unarchive', ['s1'])
    })
    expect(await screen.findByText('没有已归档的会话')).toBeInTheDocument()
    expect(screen.queryByRole('row', { name: /已归档的会话/ })).toBeNull()
  })

  it('多选批量「解除所选」：一次 unarchive 带上全部 id，成功后两行都消失', async () => {
    const rows = [archiveRow('s1', { title: '第一条' }), archiveRow('s2', { title: '第二条' })]
    const deps = makeDeps({
      archiveList: vi
        .fn()
        .mockResolvedValueOnce(remoteOk(archivePage(rows)))
        .mockResolvedValue(remoteOk(archivePage([]))),
    })
    renderWide(deps)
    await openArchive()
    // 宽档两栏同时在屏上：同一个标题会出现在清单行与详情头两处 ⇒ 就绪屏障只能写 findAll。
    await screen.findAllByText('第一条')

    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(screen.getByRole('row', { name: /第一条/ }))
    fireEvent.click(screen.getByRole('row', { name: /第二条/ }))
    expect(await screen.findByText('已选 2 / 2')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /解除所选/ }))
    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith('unarchive', ['s1', 's2'])
    })
    expect(await screen.findByText('没有已归档的会话')).toBeInTheDocument()
  })

  it('归档里的会话「移入回收站」：可恢复动作，不弹确认框，直接发一次 delete', async () => {
    const deps = makeDeps({
      archiveList: vi
        .fn()
        .mockResolvedValueOnce(remoteOk(archivePage([archiveRow('s1', { title: '要删的会话' })])))
        .mockResolvedValue(remoteOk(archivePage([]))),
    })
    renderWide(deps)
    await openArchive()

    const line = await screen.findByRole('row', { name: /要删的会话/ })
    fireEvent.click(within(line).getByRole('button', { name: '移入回收站' }))

    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith('delete', ['s1'])
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(await screen.findByText('没有已归档的会话')).toBeInTheDocument()
  })

  it('多选「移入回收站所选」：可恢复动作不弹确认框，一次 delete 带上全部 id', async () => {
    const rows = [archiveRow('s1', { title: '第一条' }), archiveRow('s2', { title: '第二条' })]
    const deps = makeDeps({
      archiveList: vi
        .fn()
        .mockResolvedValueOnce(remoteOk(archivePage(rows)))
        .mockResolvedValue(remoteOk(archivePage([]))),
    })
    renderWide(deps)
    await openArchive()
    await screen.findAllByText('第一条')

    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(screen.getByRole('row', { name: /第一条/ }))
    fireEvent.click(screen.getByRole('row', { name: /第二条/ }))

    fireEvent.click(screen.getByRole('button', { name: /移入回收站所选/ }))
    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith('delete', ['s1', 's2'])
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(await screen.findByText('没有已归档的会话')).toBeInTheDocument()
  })
})
