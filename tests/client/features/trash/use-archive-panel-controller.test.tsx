/**
 * 归档档面板控制器（`use-archive-panel-controller.ts`）：选中/详情、解除归档、删除座位、
 * 清单换版清场，以及从面板搬回来的接线（活动行 / 下钻包装 / 孩子分派 / `detailNav`）与
 * 保持期的两支守卫。失效链的另一半（删除/撤销座位只戳 trash 修订，归档查询订阅它）归
 * `write-seats.test.ts` 与 `use-archive-query.test.tsx` 的用例。
 */
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useArchivePanelController } from '../../../../src/client/features/trash/use-archive-panel-controller.js'
import { useArchiveRevision } from '../../../../src/client/state/archive-store.js'

import { useUndoNotice } from '../../../../src/client/state/undo-notices.js'
import { useListSelection } from '../../../../src/client/features/trash/use-list-selection.js'
import { groupByProject } from '../../../../src/client/ui/trash-view.js'
import { zhTranslate } from '../../../../src/client/lib/copy.js'
import type { BusyGate } from '../../../../src/client/features/write/busy-gate.js'
import { type ArchiveQuery } from '../../../../src/client/features/trash/use-archive-query.js'
import type { ApplyOutcome, WriteProgressWire } from '../../../../src/shared/wire.js'
import type { ApplyAction } from '../../../../src/shared/routes.js'
import type { ArchiveDetailLike, RemoteOutcome, SessionDeleteRemote } from '../../../../src/client/api/remote.js'
import type { ArchiveRowWire } from '../../../../src/shared/wire.js'
import { remoteOk } from '../../support/fake-remote.js'
import { deleteOutcomes, failed, ok } from '../../support/outcomes.js'

const row = (sessionId: string, over: Partial<ArchiveRowWire> = {}): ArchiveRowWire => ({
  sessionId,
  projectDir: '--p--',
  title: `${sessionId}-标题`,
  updatedAt: 1,
  updatedAtSource: 'prompt',
  subagent: false,
  ...over,
})

const detailOf = (sessionId: string, over: Partial<ArchiveDetailLike> = {}): ArchiveDetailLike => ({
  sessionId,
  archived: true,
  cwd: '',
  createdAt: 0,
  lastActivity: 0,
  logTitle: '',
  models: [],
  turnCount: 0,
  userMessageCount: 0,
  assistantMessageCount: 0,
  toolCallCount: 0,
  injectedCount: 0,
  blocks: [],
  olderCursor: null,
  ...over,
})

const gate = (): BusyGate => {
  const around = vi.fn(async <T,>(task: () => Promise<T>) => ({
    kind: 'ran' as const,
    value: await task(),
  })) as unknown as BusyGate['around']
  return { busy: false, around }
}

function mountController(
  initialRows: readonly ArchiveRowWire[],
  over: {
    detailFails?: string
    /** 档位是否活动（读生命周期的门）；缺省 true = 面板正看着归档档。 */
    active?: boolean
    /** 分栏态（原住在面板的 `archiveSplit`）：`selectRow` 的「drill 或分栏才 select」要它。 */
    split?: boolean
    detailFor?: (sessionId: string) => ArchiveDetailLike | undefined
    /** 整段接管详情读（用来造「在飞」与风暴计数）。 */
    detailImpl?: (sessionId: string) => Promise<RemoteOutcome<ArchiveDetailLike>>
    /** 点名的主体把这一趟读数挂住（不落地），用来造保持期。 */
    detailDelay?: (sessionId: string) => Promise<RemoteOutcome<ArchiveDetailLike>> | undefined
    applyFailIds?: readonly string[]
    reload?: () => Promise<void>
    /** 整段接管写闸（用来造「被挡回」那一趟）。缺省 = 直跑的闸。 */
    gate?: BusyGate
  } = {},
) {
  const archiveDetail = vi.fn(
    async (sessionId: string, _before?: number, _rootSessionId?: string): Promise<RemoteOutcome<ArchiveDetailLike>> => {
      if (sessionId === over.detailFails) {
        return { ok: false, failure: { code: 'sessiondelete/io', message: '读归档日志失败：帧坏了' } }
      }
      if (over.detailImpl !== undefined) return over.detailImpl(sessionId)
      const delayed = over.detailDelay?.(sessionId)
      if (delayed !== undefined) return delayed
      return { ok: true, value: over.detailFor?.(sessionId) ?? detailOf(sessionId) }
    },
  )
  const applyOutcomes = vi.fn(
    async (action: ApplyAction, ids: readonly string[]): Promise<RemoteOutcome<ApplyOutcome[]>> =>
      action === 'delete'
        ? remoteOk(deleteOutcomes(ids, over.applyFailIds ?? [], '移入回收站失败'))
        : remoteOk(
            ids.map((id) =>
              over.applyFailIds?.includes(id) === true ? failed(action, id, '解除归档失败') : ok('unarchive', id, 1),
            ),
          ),
  )
  const deps: Pick<SessionDeleteRemote, 'archiveDetail' | 'applyOutcomes' | 'progress'> = {
    archiveDetail,
    applyOutcomes,
    progress: async () => remoteOk<WriteProgressWire>({ status: 'idle' }),
  }
  const view = renderHook(
    ({ rows, active }: { rows: readonly ArchiveRowWire[]; active?: boolean }) => {
      const groups = groupByProject(rows, zhTranslate, {
        timeOf: (r) => r.updatedAt ?? 0,
        projectDirOf: (r) => r.projectDir,
      })
      const selection = useListSelection({ rows, groups, idOf: (r) => r.sessionId })
      const query: ArchiveQuery = {
        list: { status: 'ready', rows, totalBytes: 0, missingSizeCount: 0 },
        rows,
        refreshing: false,
        count: rows.length,
        reload: over.reload ?? (async () => {}),
        titles: new Map(),
        setTitles: () => {},
      }
      return useArchivePanelController({
        deps,
        gate: over.gate ?? gate(),
        query,
        ordered: selection.ordered,
        active: active ?? over.active ?? true,
        split: over.split ?? false,
        t: zhTranslate,
      })
    },
    { initialProps: { rows: initialRows, active: over.active ?? true } },
  )
  const rerender = (next: { rows: readonly ArchiveRowWire[]; active?: boolean }): void => {
    view.rerender({ rows: next.rows, active: next.active ?? over.active ?? true })
  }
  return { ...view, rerender, archiveDetail, applyOutcomes }
}

describe('归档档控制器', () => {
  it('宽档自动选中：清单就绪后选第一条并读详情（与回收站同一条）', async () => {
    const m = mountController([row('session-a'), row('session-b')], { split: true })
    await waitFor(() => {
      expect(m.result.current.selected?.sessionId).toBe('session-a')
    })
    expect(m.archiveDetail).toHaveBeenCalledWith('session-a', undefined, undefined, expect.anything())
  })

  it('unarchive：逐 id 走 /apply，成功后 invalidateArchive（不发布撤销横幅）', async () => {
    const revision = renderHook(() => useArchiveRevision())
    const m = mountController([row('session-a')])
    await act(async () => {
      await m.result.current.unarchive(['session-a'])
    })
    expect(m.applyOutcomes).toHaveBeenCalledWith('unarchive', ['session-a'])
    expect(revision.result.current).toBe(1)
    // 解除归档没有撤销/回盘座位（landed: none）：横幅不出现。
    const notice = renderHook(() => useUndoNotice())
    expect(notice.result.current).toBeNull()
  })

  it('清单重取后选中行消失 ⇒ 丢详情账本、清选中（再选要重新读）', async () => {
    const m = mountController([row('session-a')])
    await act(async () => {
      await m.result.current.select(row('session-a'))
    })
    expect(m.archiveDetail).toHaveBeenCalledTimes(1)
    expect(m.result.current.detail.kind).toBe('ready')

    // 清单换版把这行收走：清选中。
    m.rerender({ rows: [] })
    await act(async () => {})
    expect(m.result.current.selected).toBeNull()
    expect(m.result.current.detail.kind).toBe('idle')

    // 行回来了再选：账本已被丢弃 ⇒ 必须重新读（第 2 次）。
    m.rerender({ rows: [row('session-a')] })
    await act(async () => {})
    await act(async () => {
      await m.result.current.select(row('session-a'))
    })
    expect(m.archiveDetail).toHaveBeenCalledTimes(2)
  })

  it('openChild：父详情读失败回 failed，不冒充孩子不存在', async () => {
    const m = mountController([row('session-a')], { detailFails: 'session-a' })
    await act(async () => {
      await m.result.current.select(row('session-a'))
    })
    await waitFor(() => {
      expect(m.result.current.detail.kind).toBe('failed')
    })
    let outcome: Awaited<ReturnType<typeof m.result.current.openChild>> | undefined
    await act(async () => {
      outcome = await m.result.current.openChild('kid-1')
    })
    expect(outcome).toEqual({ kind: 'failed', message: '读归档日志失败：帧坏了' })
  })

  it('未归档孩子：openChild 带父 id 做只读根；back 两程；父行消失即关', async () => {
    const m = mountController([row('session-a')], {
      detailFor: (sessionId) =>
        sessionId === 'session-a'
          ? detailOf('session-a', {
              subagents: [{ sessionId: 'kid-1', archived: false, projectDir: '--p--', title: '孩子一' }],
            })
          : sessionId === 'kid-1'
            ? detailOf('kid-1', { archived: false })
            : undefined,
    })
    await act(async () => {
      await m.result.current.select(row('session-a'))
    })
    await waitFor(() => {
      expect(m.result.current.detail.kind).toBe('ready')
    })

    await act(async () => {
      await m.result.current.openChild('kid-1')
    })
    expect(m.result.current.childView?.child.sessionId).toBe('kid-1')
    await waitFor(() => {
      expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: { sessionId: 'kid-1' } })
    })
    expect(m.archiveDetail).toHaveBeenLastCalledWith('kid-1', undefined, 'session-a', expect.anything())

    // 第一程返回父详情：选中不动；第二程才交还清单。
    act(() => {
      m.result.current.back()
    })
    expect(m.result.current.childView).toBeNull()
    expect(m.result.current.selected?.sessionId).toBe('session-a')
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: { sessionId: 'session-a' } })
    act(() => {
      m.result.current.back()
    })
    expect(m.result.current.selected).toBeNull()

    // 父行被清单收走（解除归档 / 删除）：孩子视图与账本一起清。
    await act(async () => {
      await m.result.current.select(row('session-a'))
    })
    await waitFor(() => {
      expect(m.result.current.detail.kind).toBe('ready')
    })
    await act(async () => {
      await m.result.current.openChild('kid-1')
    })
    m.rerender({ rows: [] })
    await act(async () => {})
    expect(m.result.current.childView).toBeNull()
    expect(m.result.current.selected).toBeNull()
  })
})

// 下面这一组钉的是**从面板搬回控制器的接线**（原住 `trash-panel.tsx` 的光标 / 下钻包装 /
// 活动行 / 孩子分派 / `detailNav` 装配）与「保持期拒绝导航/跳转」的两支守卫（Review Focus 3）。
describe('归档档控制器 · 接线与保持守卫', () => {
  it('detailNav 装配：父视图交开孩子/预取，孩子视图只交返回父（title 走显示名）', async () => {
    const m = mountController([row('session-a', { label: '子任务名' })], {
      detailFor: (sessionId) =>
        sessionId === 'session-a'
          ? detailOf('session-a', {
              subagents: [{ sessionId: 'kid-1', archived: false, projectDir: '--p--', title: '孩子一' }],
            })
          : detailOf('kid-1', { archived: false }),
    })
    // 父视图：入口在场、parentContext 缺席（孩子视图里不再多一条读路）。
    expect(m.result.current.detailNav.onOpenChild).toBeDefined()
    expect(m.result.current.detailNav.onPrefetchChild).toBeDefined()
    expect(m.result.current.detailNav.parentContext).toBeUndefined()

    await act(async () => {
      await m.result.current.select(row('session-a', { label: '子任务名' }))
    })
    await waitFor(() => {
      expect(m.result.current.detail.kind).toBe('ready')
    })
    await act(async () => {
      await m.result.current.openChild('kid-1')
    })
    expect(m.result.current.childView?.child.sessionId).toBe('kid-1')

    // 孩子视图：只交返回父；title 是显示名原文（label 优先），返回收孩子视图。
    expect(m.result.current.detailNav.onOpenChild).toBeUndefined()
    expect(m.result.current.detailNav.onPrefetchChild).toBeUndefined()
    expect(m.result.current.detailNav.parentContext).toMatchObject({ title: '子任务名' })
    act(() => {
      m.result.current.detailNav.parentContext?.onBack()
    })
    expect(m.result.current.childView).toBeNull()
    expect(m.result.current.selected?.sessionId).toBe('session-a')
  })
})
