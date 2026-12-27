/**
 * 会话菜单「移入回收站」的**用户场景层**：从「点菜单那一行」写到「屏幕上剩什么、请求发了什么、主视图怎么了」。
 *
 * 这一条链横跨三个座位：会话菜单动作（支持层 `SessionMenu`，走生产的 `createSessionMenuContribution`）只写移入现场
 * → `DeleteActionHost` 在 overlay 上认领并跑写链
 * → `UndoToast` 读通知台出横幅 → 「撤销」走外部恢复座位 → 恢复成功后**主视图重开**（`main-view.ts`）。
 * 判据只有 ARIA 角色、可见文本、越过 seam 的 `apply` 入参与主视图两个动作（`clearMain` / `openSession`），
 * 不钉 controller / hook / 行上 `data-*`。
 *
 * 主视图是宿主服务：这里只给一个窄替身，并把「打开它的元素」「清单里有没有这条会话」摆成真宿主那两格。
 */
import { undoGuard } from '../../../client/support/fixtures.js'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DeleteActionHost, UndoToast } from '../../../../src/client/features/write/index.js'
import { bindMainView } from '../../../../src/client/state/main-view.js'
import type { RemoteOutcome } from '../../../../src/client/api/remote.js'
import type { ApplyAction } from '../../../../src/shared/routes.js'
import type { ApplyOutcome } from '../../../../src/shared/wire.js'
import { createFakeRemote, remoteFail, remoteOk, type FakeRemote } from '../../../client/support/fake-remote.js'
import { failed, ok, trashRow } from '../../../client/support/outcomes.js'
import { SessionMenu } from '../../../client/support/session-menu.js'

/** 主视图窄替身：只有「当前选中 / 我记得的会话清单 / 关主视图 / 开会话」四格，与 `main-view.ts` 读的成员同名。 */
interface MainViewBench {
  readonly clearMain: ReturnType<typeof vi.fn>
  readonly openSession: ReturnType<typeof vi.fn>
  /** 会话恢复后宿主摘要表里有没有它（`openSession` 只对已在册的目标生效）。 */
  listSession(sessionId: string): void
  /** 当前主视图指着哪个会话（`null` = 没有主视图）。 */
  current(): string | null
  /** 把主视图摆到某个会话上（模拟用户正在看它）。 */
  view(sessionId: string): void
}

function bindMainViewBench(): MainViewBench {
  let selected: string | null = null
  const listed = new Set<string>()
  const bench: MainViewBench = {
    clearMain: vi.fn(() => {
      selected = null
    }),
    openSession: vi.fn((sessionId: string) => {
      selected = sessionId
    }),
    listSession: (sessionId) => {
      listed.add(sessionId)
    },
    current: () => selected,
    view: (sessionId) => {
      selected = sessionId
    },
  }
  bindMainView({
    slots: { inject: () => undefined, register: () => undefined },
    get: (name) =>
      name === 'uiWorkspace'
        ? {
            selection: { getSnapshot: () => (selected === null ? {} : { sessionId: selected }) },
            sessions: {
              list: {
                getSnapshot: () => ({ byId: Object.fromEntries([...listed].map((id) => [id, {}])) }),
                subscribe: () => () => undefined,
              },
            },
            clearMain: bench.clearMain,
            openSession: bench.openSession,
          }
        : undefined,
  })
  return bench
}

/** 一条删除回执：成功支必须是一行真数据（单条 `null` 是协议错）。 */
function deleted(entryId: string, sessionId: string): ApplyOutcome {
  return ok('delete', sessionId, trashRow(entryId, sessionId))
}

/** 一条恢复回执：成功支是一行回到清册的条目（`sessionId` 决定主视图重开哪一条）。 */
function restored(entryId: string, sessionId: string): ApplyOutcome {
  return ok('restore', entryId, trashRow(entryId, sessionId))
}

/** 面板依赖面：本文件只翻 `apply` 那一格，其余走假远端缺省。 */
function makeDeps(over: Partial<FakeRemote> = {}): FakeRemote {
  return createFakeRemote({ ...over })
}

/** 装配：菜单行 + overlay 上的动作宿主与撤销横幅（与生产同一份接线）。 */
function renderFlow(deps: FakeRemote, sessionId = 'session-a', title = '会话甲'): void {
  render(
    <>
      <SessionMenu sessionId={sessionId} title={title} />
      <DeleteActionHost deps={deps} />
      <UndoToast deps={deps} />
    </>,
  )
}

/** 点会话菜单那一行「移入回收站」。 */
function clickMenuDelete(): void {
  fireEvent.click(screen.getByRole('menuitem', { name: '移入回收站' }))
}

describe('移入回收站 → 撤销横幅 → 恢复 → 重新打开', () => {
  it('删除当前打开的会话：主视图被关掉；撤销后会话被重新打开、横幅收起', async () => {
    const ui = bindMainViewBench()
    ui.view('session-a')
    const applyOutcomes = vi.fn(async (action: ApplyAction, ids: readonly string[]) =>
      remoteOk(
        action === 'delete' ? [deleted('entry-session-a', 'session-a')] : ids.map((id) => restored(id, 'session-a')),
      ),
    )
    const deps = makeDeps({ applyOutcomes })
    renderFlow(deps)

    clickMenuDelete()
    await waitFor(() => {
      expect(applyOutcomes).toHaveBeenCalledWith('delete', ['session-a'])
    })
    expect(ui.clearMain).toHaveBeenCalledTimes(1)
    expect(ui.current()).toBeNull()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('会话甲 已移入回收站')

    // 会话回到宿主摘要表：撤销的重开要等这一条在册。
    ui.listSession('session-a')
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))

    await waitFor(() => {
      expect(applyOutcomes).toHaveBeenCalledWith('restore', ['entry-session-a'], undoGuard('entry-session-a'))
    })
    await waitFor(() => {
      expect(ui.openSession).toHaveBeenCalledWith('session-a')
    })
    expect(ui.current()).toBe('session-a')
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull()
      // 最后一条横幅退场后，通知地标容器也一并移出 DOM，不留空 region。
      expect(screen.queryByRole('region', { name: '通知' })).toBeNull()
    })
  })

  it('删的不是当前会话：主视图不动，撤销也不抢焦点去开会话', async () => {
    const ui = bindMainViewBench()
    ui.view('session-other')
    const applyOutcomes = vi.fn(async (action: ApplyAction, ids: readonly string[]) =>
      remoteOk(
        action === 'delete' ? [deleted('entry-session-a', 'session-a')] : ids.map((id) => restored(id, 'session-a')),
      ),
    )
    const deps = makeDeps({ applyOutcomes })
    renderFlow(deps)

    clickMenuDelete()
    await screen.findByRole('alert')
    expect(ui.clearMain).not.toHaveBeenCalled()
    expect(ui.current()).toBe('session-other')

    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await waitFor(() => {
      expect(applyOutcomes).toHaveBeenCalledWith('restore', ['entry-session-a'], undoGuard('entry-session-a'))
    })
    expect(ui.openSession).not.toHaveBeenCalled()
    expect(ui.current()).toBe('session-other')
  })

  it('删除失败：横幅只给失败原文，没有撤销可点，主视图不动', async () => {
    const ui = bindMainViewBench()
    ui.view('session-a')
    const applyOutcomes = vi.fn(async () => remoteOk([failed('delete', 'session-a', '会话目录不在盘上')]))
    const deps = makeDeps({ applyOutcomes })
    renderFlow(deps)

    clickMenuDelete()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('会话目录不在盘上')
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
    expect(ui.clearMain).not.toHaveBeenCalled()
  })

  it('撤销失败：横幅换成失败原文、撤销按钮消失，主视图不重开', async () => {
    const ui = bindMainViewBench()
    ui.view('session-a')
    const applyOutcomes = vi.fn(async (action: ApplyAction, ids: readonly string[]) =>
      remoteOk(
        action === 'delete'
          ? [deleted('entry-session-a', 'session-a')]
          : ids.map((id) => failed('restore', id, '原项目目录已不存在')),
      ),
    )
    const deps = makeDeps({ applyOutcomes })
    renderFlow(deps)

    clickMenuDelete()
    await screen.findByRole('alert')
    ui.listSession('session-a')
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))

    // 失败横幅是**换了 seq 的另一条**（旧节点会卸载），所以每次重新查，不拿点击前那枚节点。
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('原项目目录已不存在')
    })
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
    expect(ui.openSession).not.toHaveBeenCalled()
  })

  it('撤销在飞时按钮置灰、连点只发一次 restore；落定后横幅收起', async () => {
    const ui = bindMainViewBench()
    ui.view('session-a')
    let releaseRestore!: (value: RemoteOutcome<ApplyOutcome[]>) => void
    const applyOutcomes = vi.fn((action: ApplyAction, _ids: readonly string[]) => {
      if (action === 'delete') return Promise.resolve(remoteOk([deleted('entry-session-a', 'session-a')]))
      return new Promise<RemoteOutcome<ApplyOutcome[]>>((resolve) => {
        releaseRestore = resolve
      })
    })
    const deps = makeDeps({ applyOutcomes })
    renderFlow(deps)

    clickMenuDelete()
    await screen.findByRole('alert')
    ui.listSession('session-a')
    const undo = screen.getByRole('button', { name: '撤销' })
    act(() => {
      fireEvent.click(undo)
      fireEvent.click(undo)
    })

    await waitFor(() => {
      expect(undo).toBeDisabled()
    })
    const restores = applyOutcomes.mock.calls.filter(([action]) => action === 'restore')
    expect(restores).toHaveLength(1)

    await act(async () => {
      releaseRestore(remoteOk([restored('entry-session-a', 'session-a')]))
    })
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull()
      // 最后一条横幅退场后，通知地标容器也一并移出 DOM，不留空 region。
      expect(screen.queryByRole('region', { name: '通知' })).toBeNull()
    })
    expect(ui.openSession).toHaveBeenCalledTimes(1)
  })

  it('写通道整体失败：横幅显示失败原文（不假装已移入回收站）', async () => {
    const deps = makeDeps({
      applyOutcomes: vi.fn(async () => remoteFail({ code: 'sessiondelete/io', message: '宿主连接已断开' })),
    })
    renderFlow(deps)

    clickMenuDelete()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('宿主连接已断开')
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
  })
})
