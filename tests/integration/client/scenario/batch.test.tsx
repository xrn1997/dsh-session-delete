/**
 * 侧栏批量移入回收站的**用户场景层**：「会话菜单 → 多选 → 点行勾选 → 浮条执行 → 撤销横幅 → 撤销整批」。
 *
 * 现场是生产件加一枚支持层入口：会话菜单里的多选入口（支持层 `SessionMenu`，直接走生产的
 * `createSessionMenuContribution`）、宿主行上的勾选控件（`BatchPickButton` +
 * 真宿主行替身 `data-row-key`）、浮条与撤销横幅（`BatchBar` / `UndoToast`）。判据只有 ARIA 角色、可见文本、
 * 越过 seam 的那一次 `apply`（delete / restore 的入参与顺序）；不钉 store 内部、不钉计数问句的节奏。
 */
import { undoGuard } from '../../../client/support/fixtures.js'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BatchPickButton, BatchBar } from '../../../../src/client/features/batch/index.js'
import { UndoToast } from '../../../../src/client/features/write/index.js'
import type { RemoteOutcome } from '../../../../src/client/api/remote.js'
import type { ApplyAction } from '../../../../src/shared/routes.js'
import type { ApplyOutcome } from '../../../../src/shared/wire.js'
import { createFakeRemote, remoteFail, remoteOk, type FakeRemote } from '../../../client/support/fake-remote.js'
import { countOutcomes, failed, ok, trashRow } from '../../../client/support/outcomes.js'
import { fakeHostRow, type FakeHostRow } from '../../../client/support/dom-rows.js'
import { SessionMenu } from '../../../client/support/session-menu.js'

const rows: HTMLElement[] = []

afterEach(() => {
  for (const row of rows.splice(0)) row.remove()
})

/** 真宿主会话行替身：行键 `session:<id>` 是勾选守卫认行的唯一凭据。 */
function hostRow(sessionId: string, title: string): FakeHostRow {
  const made = fakeHostRow(sessionId, title)
  rows.push(made.row)
  return made
}

/** 装配：多选入口 + 浮条 + 撤销横幅 + 两行宿主行上的勾选控件。 */
function renderFlow(deps: FakeRemote): void {
  render(
    <>
      <SessionMenu sessionId="s1" title="会话一" />
      <BatchBar deps={deps} />
      <UndoToast deps={deps} />
      <BatchPickButton sessionId="s1" title="会话一" />
      <BatchPickButton sessionId="s2" title="会话二" />
    </>,
  )
}

/** 进多选态并勾上两行（从 s1 菜单进入会自动勾上 s1，再点 s2 凑齐两行）。 */
function pickBothRows(): void {
  fireEvent.click(screen.getByRole('menuitem', { name: '多选' }))
  hostRow('s1', '会话一')
  const second = hostRow('s2', '会话二')
  fireEvent.click(second.title)
}

/** 删除成功行的回执：一行已进回收站的条目（条目 id 是 `entry-<会话 id>`）。 */
function landed(sessionId: string): ApplyOutcome {
  return ok('delete', sessionId, trashRow(`entry-${sessionId}`, sessionId))
}

/** 恢复成功的回执：条目 id 回到它自己的会话（撤销拿的是条目 id）。 */
function undone(entryId: string): ApplyOutcome {
  return ok('restore', entryId, trashRow(entryId, entryId.replace(/^entry-/, '')))
}

/** 远端依赖面：`count` 恒安静 0；delete / restore 按用例给。 */
function makeDeps(over: Partial<FakeRemote> = {}): FakeRemote {
  return createFakeRemote({
    applyOutcomes: vi.fn(async (action: ApplyAction, ids: readonly string[]) =>
      remoteOk(action === 'count' ? countOutcomes(ids) : ids.map((id) => landed(id))),
    ),
    ...over,
  })
}

describe('批量移入回收站 · 用户场景', () => {
  it('部分失败：横幅同屏说清成功几条 / 失败原文，勾选只留失败项；撤销只恢复真落地的那条', async () => {
    const applyOutcomes = vi.fn(async (action: ApplyAction, ids: readonly string[]) => {
      if (action === 'count') return remoteOk(countOutcomes(ids))
      if (action === 'delete') {
        return remoteOk(ids.map((id) => (id === 's2' ? failed('delete', id, '会话目录不在盘上') : landed(id))))
      }
      return remoteOk(ids.map((id) => undone(id)))
    })
    const deps = makeDeps({ applyOutcomes })
    renderFlow(deps)

    pickBothRows()
    fireEvent.click(await screen.findByRole('button', { name: '移入回收站 2 条' }))
    await waitFor(() => {
      expect(applyOutcomes).toHaveBeenCalledWith('delete', ['s1', 's2'])
    })

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('1 条会话已移入回收站')
    expect(alert).toHaveTextContent('1 条未能移入回收站：会话目录不在盘上')
    // 失败那行留在勾选里，用户可以直接补一次；成功那条不再占名单。
    expect(await screen.findByRole('button', { name: '移入回收站 1 条' })).toBeInTheDocument()

    // 按住删除键不放，不能在部分失败落定后擅自重试剩下的一条。
    await act(async () => {
      fireEvent.keyDown(document, { key: 'Delete', repeat: true })
    })
    expect(applyOutcomes).not.toHaveBeenCalledWith('delete', ['s2'])

    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await waitFor(() => {
      expect(applyOutcomes).toHaveBeenCalledWith('restore', ['entry-s1'], undoGuard('entry-s1'))
    })
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  it('全选后整批成功：横幅报两条，撤销只发一次批量 restore', async () => {
    const applyOutcomes = vi.fn(async (action: ApplyAction, ids: readonly string[]) => {
      if (action === 'count') return remoteOk(countOutcomes(ids))
      return remoteOk(action === 'delete' ? ids.map((id) => landed(id)) : ids.map((id) => undone(id)))
    })
    const deps = makeDeps({ applyOutcomes })
    renderFlow(deps)

    fireEvent.click(screen.getByRole('menuitem', { name: '多选' }))
    hostRow('s1', '会话一')
    hostRow('s2', '会话二')
    fireEvent.click(screen.getByRole('button', { name: '全选可见 (2)' }))
    fireEvent.click(await screen.findByRole('button', { name: '移入回收站 2 条' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('2 条会话已移入回收站')
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await waitFor(() => {
      expect(applyOutcomes).toHaveBeenCalledWith('restore', ['entry-s1', 'entry-s2'], undoGuard('entry-s1', 'entry-s2'))
    })
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  it('写通道整体失败：横幅只给失败原文，勾选保持不动以便重试', async () => {
    const applyOutcomes = vi.fn(async (action: ApplyAction, ids: readonly string[]) =>
      action === 'count'
        ? remoteOk(countOutcomes(ids))
        : remoteFail({ code: 'sessiondelete/io', message: '宿主连接已断开' }),
    )
    const deps = makeDeps({ applyOutcomes })
    renderFlow(deps)

    pickBothRows()
    fireEvent.click(await screen.findByRole('button', { name: '移入回收站 2 条' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('宿主连接已断开')
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
    expect(await screen.findByRole('button', { name: '移入回收站 2 条' })).toBeInTheDocument()
  })

  it('撤销整批失败：横幅换失败原文、撤销按钮消失，勾选不再被改动', async () => {
    const applyOutcomes = vi.fn(async (action: ApplyAction, ids: readonly string[]) => {
      if (action === 'count') return remoteOk(countOutcomes(ids))
      if (action === 'delete') return remoteOk(ids.map((id) => landed(id)))
      return remoteOk(ids.map((id) => failed('restore', id, '原项目目录已不存在')))
    })
    const deps = makeDeps({ applyOutcomes })
    renderFlow(deps)

    pickBothRows()
    fireEvent.click(await screen.findByRole('button', { name: '移入回收站 2 条' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('2 条会话已移入回收站')

    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('原项目目录已不存在')
    })
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('在飞时按钮置灰、连点只发一次 delete；落定后横幅给出结果', async () => {
    let releaseDelete!: (value: RemoteOutcome<ApplyOutcome[]>) => void
    const applyOutcomes = vi.fn((action: ApplyAction, ids: readonly string[]) => {
      if (action === 'count') return Promise.resolve(remoteOk(countOutcomes(ids)))
      return new Promise<RemoteOutcome<ApplyOutcome[]>>((resolve) => {
        releaseDelete = resolve
      })
    })
    const deps = makeDeps({ applyOutcomes })
    renderFlow(deps)

    pickBothRows()
    const run = await screen.findByRole('button', { name: '移入回收站 2 条' })
    act(() => {
      fireEvent.click(run)
      fireEvent.click(run)
    })

    await waitFor(() => {
      expect(run).toBeDisabled()
    })
    expect(run).toHaveTextContent('正在移入回收站')
    expect(applyOutcomes.mock.calls.filter(([action]) => action === 'delete')).toHaveLength(1)

    await act(async () => {
      releaseDelete(remoteOk([landed('s1'), landed('s2')]))
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('2 条会话已移入回收站')
  })

  it('快捷键：Esc 退出多选；Ctrl+A 全选可见（输入框内不劫持）；Delete 执行批量移入', async () => {
    const applyOutcomes = vi.fn(async (action: ApplyAction, ids: readonly string[]) => {
      if (action === 'count') return remoteOk(countOutcomes(ids))
      return remoteOk(action === 'delete' ? ids.map((id) => landed(id)) : ids.map((id) => undone(id)))
    })
    const deps = makeDeps({ applyOutcomes })
    renderFlow(deps)

    fireEvent.click(screen.getByRole('menuitem', { name: '多选' }))
    hostRow('s1', '会话一')
    hostRow('s2', '会话二')
    // 菜单进入已勾 s1；放一个输入框验证 Ctrl+A 在可编辑控件里不劫持。
    const input = document.createElement('input')
    document.body.append(input)
    input.focus()
    fireEvent.keyDown(input, { key: 'a', ctrlKey: true })
    expect(screen.getByRole('button', { name: '移入回收站 1 条' })).toBeInTheDocument()
    input.remove()

    fireEvent.keyDown(document, { key: 'a', ctrlKey: true })
    expect(screen.getByRole('button', { name: '移入回收站 2 条' })).toBeInTheDocument()

    fireEvent.keyDown(document, { key: 'Delete' })
    await waitFor(() => {
      expect(applyOutcomes).toHaveBeenCalledWith('delete', ['s1', 's2'])
    })

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('button', { name: '退出多选' })).toBeNull()
  })
})
