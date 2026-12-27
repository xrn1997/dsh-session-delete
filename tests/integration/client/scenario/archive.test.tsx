/**
 * 归档档「移入回收站 → 撤销回归档」的**用户场景层**：归档里的会话被移入回收站是可恢复动作（不弹确认框），
 * 撤销后它们回到「归档」而不是会话列表；解除归档则是显式动作、没有撤销座位。
 *
 * 判据只有 ARIA 角色、可见文本与越过 seam 的那一次 `apply`；归档清单的重读是真实失效链（移入回收站戳
 * 回收站修订台、撤销也戳它），用假远端的返回序列把「服务端状态」摆出来即可，不钉修订台内部。
 */
import { undoGuard } from '../../../client/support/fixtures.js'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import { UndoToast } from '../../../../src/client/features/write/index.js'
import type { ArchiveListWire, ArchiveRowWire } from '../../../../src/shared/wire.js'
import type { ApplyAction } from '../../../../src/shared/routes.js'
import type { ApplyOutcome } from '../../../../src/shared/wire.js'
import { installWidthObserver } from '../../../client/support/observe-width.js'
import { listOk, createFakeRemote, remoteOk, type FakeRemote } from '../../../client/support/fake-remote.js'
import { failed, ok, outcomes, trashRow } from '../../../client/support/outcomes.js'
import { archiveRow } from '../../../client/support/fixtures.js'

/** 归档清单的一页（`available:true` 那支）。 */
function archivePage(rows: readonly ArchiveRowWire[]): ArchiveListWire {
  return { available: true, rows: [...rows], totalBytes: 0, missingSizeCount: 0 }
}

/** 宽档：左清单右详情（jsdom 量不到宽度，这趟替身是必需的）。 */
function renderWide(deps: FakeRemote): void {
  const observer = installWidthObserver()
  render(
    <>
      <TrashPanel deps={deps} />
      <UndoToast deps={deps} />
    </>,
  )
  act(() => {
    observer.pump(1200)
  })
}

/** 切到归档档。 */
function openArchive(): void {
  fireEvent.click(screen.getByRole('button', { name: '归档' }))
}

/** 归档里的会话移入回收站：落地条目带 `wasArchived`，撤销句才是「回到『归档』」。 */
function landedArchiveEntry(sessionId: string): ApplyOutcome {
  return ok('delete', sessionId, { ...trashRow(`entry-${sessionId}`, sessionId), wasArchived: true })
}

/** 撤销回盘：条目 id 回到它自己的会话。 */
function restored(entryId: string): ApplyOutcome {
  return ok('restore', entryId, trashRow(entryId, entryId.replace(/^entry-/, '')))
}

/** 归档两读合用的依赖面：`list` 恒空，`archiveList` 由用例给返回序列。 */
function makeDeps(over: Partial<FakeRemote> = {}): FakeRemote {
  return createFakeRemote({
    list: vi.fn(async () => listOk([])),
    applyOutcomes: vi.fn(async (action: ApplyAction, ids: readonly string[]) =>
      remoteOk(action === 'delete' ? ids.map((id) => landedArchiveEntry(id)) : ids.map((id) => restored(id))),
    ),
    ...over,
  })
}

describe('归档 → 移入回收站 → 撤销回归档', () => {
  it('未命名会话的短名跳过共同前缀，移入仍发送完整会话 id', async () => {
    const id = 'session-1234abcd-7890'
    const rows = [archiveRow(id, { title: '' }), archiveRow('f96bba07-9988', { title: '' })]
    const deps = makeDeps({
      archiveList: vi
        .fn()
        .mockResolvedValueOnce(remoteOk(archivePage(rows)))
        .mockResolvedValue(remoteOk(archivePage([]))),
    })
    renderWide(deps)
    openArchive()
    const line = await screen.findByRole('row', { name: /未命名 · 1234abcd/ })
    expect(screen.getByRole('row', { name: /未命名 · f96bba07/ })).toBeInTheDocument()
    fireEvent.click(within(line).getByRole('button', { name: '移入回收站' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('未命名 · 1234abcd')
    expect(deps.applyOutcomes).toHaveBeenCalledWith('delete', [id])
  })

  it('单行移入：横幅说撤销回「归档」；撤销后会话回到归档清单', async () => {
    const deps = makeDeps({
      archiveList: vi
        .fn()
        .mockResolvedValueOnce(remoteOk(archivePage([archiveRow('s1', { title: '已归档的会话' })])))
        .mockResolvedValueOnce(remoteOk(archivePage([])))
        .mockResolvedValue(remoteOk(archivePage([archiveRow('s1', { title: '已归档的会话' })]))),
    })
    renderWide(deps)
    openArchive()

    const line = await screen.findByRole('row', { name: /已归档的会话/ })
    fireEvent.click(within(line).getByRole('button', { name: '移入回收站' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('已归档的会话 已移入回收站；撤销后回到「归档」')
    expect(deps.applyOutcomes).toHaveBeenCalledWith('delete', ['s1'])
    expect(await screen.findByText('没有已归档的会话')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith('restore', ['entry-s1'], undoGuard('entry-s1'))
    })
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull()
    })
    expect(await screen.findByRole('row', { name: /已归档的会话/ })).toBeInTheDocument()
  })

  it('多选整批移入：横幅说「其中已归档的」，撤销只发一次批量 restore', async () => {
    const rows = [archiveRow('s1', { title: '第一条' }), archiveRow('s2', { title: '第二条' })]
    const deps = makeDeps({
      archiveList: vi
        .fn()
        .mockResolvedValueOnce(remoteOk(archivePage(rows)))
        .mockResolvedValueOnce(remoteOk(archivePage([])))
        .mockResolvedValue(remoteOk(archivePage(rows))),
    })
    renderWide(deps)
    openArchive()
    await screen.findAllByText('第一条')

    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(screen.getByRole('row', { name: /第一条/ }))
    fireEvent.click(screen.getByRole('row', { name: /第二条/ }))
    fireEvent.click(await screen.findByRole('button', { name: /移入回收站所选/ }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('2 条会话已移入回收站；其中已归档的，撤销后回到「归档」')
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith(
        'restore',
        ['entry-s1', 'entry-s2'],
        undoGuard('entry-s1', 'entry-s2'),
      )
    })
  })

  it('移入失败：失败原因留在那一行上，不出撤销横幅', async () => {
    const deps = makeDeps({
      archiveList: vi.fn(async () => remoteOk(archivePage([archiveRow('s1', { title: '搬不动的会话' })]))),
      applyOutcomes: vi.fn(async (_action: ApplyAction, ids: readonly string[]) =>
        remoteOk(ids.map((id) => failed('delete', id, '会话目录不在盘上'))),
      ),
    })
    renderWide(deps)
    openArchive()

    const line = await screen.findByRole('row', { name: /搬不动的会话/ })
    fireEvent.click(within(line).getByRole('button', { name: '移入回收站' }))

    await waitFor(() => {
      expect(screen.getByText('会话目录不在盘上')).toBeInTheDocument()
    })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('row', { name: /搬不动的会话/ })).toBeInTheDocument()
  })

  it('解除归档：显式动作、不发撤销横幅，清单随之重读', async () => {
    const deps = makeDeps({
      archiveList: vi
        .fn()
        .mockResolvedValueOnce(remoteOk(archivePage([archiveRow('s1', { title: '要解除的会话' })])))
        .mockResolvedValue(remoteOk(archivePage([]))),
      applyOutcomes: vi.fn(async (action: ApplyAction, ids: readonly string[]) =>
        remoteOk(action === 'unarchive' ? outcomes('unarchive', ids) : ids.map((id) => restored(id))),
      ),
    })
    renderWide(deps)
    openArchive()

    const line = await screen.findByRole('row', { name: /要解除的会话/ })
    fireEvent.click(within(line).getByRole('button', { name: '解除归档' }))

    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith('unarchive', ['s1'])
    })
    expect(await screen.findByText('没有已归档的会话')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('撤销失败：横幅换失败原文、撤销按钮消失，会话也没回到归档清单', async () => {
    const deps = makeDeps({
      archiveList: vi
        .fn()
        .mockResolvedValueOnce(remoteOk(archivePage([archiveRow('s1', { title: '撤不回来的会话' })])))
        .mockResolvedValue(remoteOk(archivePage([]))),
      applyOutcomes: vi.fn(async (action: ApplyAction, ids: readonly string[]) =>
        remoteOk(
          action === 'delete'
            ? ids.map((id) => landedArchiveEntry(id))
            : ids.map((id) => failed('restore', id, '原项目目录已不存在')),
        ),
      ),
    })
    renderWide(deps)
    openArchive()

    const line = await screen.findByRole('row', { name: /撤不回来的会话/ })
    fireEvent.click(within(line).getByRole('button', { name: '移入回收站' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('撤销后回到「归档」')

    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('原项目目录已不存在')
    })
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
    expect(screen.queryByRole('row', { name: /撤不回来的会话/ })).toBeNull()
  })
})
