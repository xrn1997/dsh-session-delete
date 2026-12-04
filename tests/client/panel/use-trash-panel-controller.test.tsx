/**
 * 面板控制器（`use-trash-panel-controller.ts`）的状态机。
 *
 * 这一份直接测 hook，不经过面板：闸（`useBusyGate`，判据住 `busy-gate.test.tsx`）、选中/详情账本、清场/自动选中/
 * 失效重读、下钻与写动作派发这几组判据此前只能"整块渲染面板 + 造一个远程假件"才够得着，
 * 现在它们是这个 module 的 interface。替身只有三样：假的 query（`list` + `reload` 计数 + emptyTrash）、
 * 假的闸、可控落地的 deferred。
 * Esc 交还焦点那条判据住 `trash-nav.test.tsx`：控制器只管 `back()` 这一个入口，不查 DOM。
 *
 * 行为口径与 `trash-panel.tsx` 现有的函数体逐条对齐：命中账本不重读、失败不记账、清单换版时
 * 选中不见才让位、自动选中只认「尚未选中」、失效通告只戳一次重读、动作成功丢详情账本、
 * 失败原文按条目留。
 */
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { RemoteOutcome, TrashDetailLike, TrashEntryLike } from '../../../src/client/core/remote.js'
import type { ApplyOutcome } from '../../../src/shared/wire.js'
import type { TrashDetailBlockWire, TrashEntryWire } from '../../../src/shared/wire.js'
import { afterDelete, afterRestore, bindMainView } from '../../../src/client/state/main-view.js'
import {
  reloadFailed,
  readCachedTrashDetail,
  readTrashSnapshot,
  writeTrashDetail,
  reloadSucceeded,
  noteSelection,
} from '../../../src/client/state/trash-snapshot.js'
import { invalidateTrash } from '../../../src/client/state/trash-store.js'
import {
  publishUndoBatchNotice,
  publishUndoNotice,
  useUndoNotice,
} from '../../../src/client/state/undo-notices.js'
import { useBusyGate, type BusyGate, type GateRun } from '../../../src/client/write/busy-gate.js'
import {
  useTrashPanelController,
  type TrashPanelControllerInput,
} from '../../../src/client/panel/use-trash-panel-controller.js'
import type { TrashListState } from '../../../src/client/panel/use-trash-query.js'
import { createFakeRemote, remoteFail, remoteOk } from '../support/fake-remote.js'
import { outcomes, purgeOutcomes, restoreOutcomes } from '../support/outcomes.js'


const A: TrashEntryLike = {
  id: 'a',
  sessionId: 'session-a',
  projectDir: '--p--',
  workspaceId: 'ws',
  wasArchived: false,
  deletedAt: 1,
  sizeBytes: 10,
  releaseBytes: 10,
  title: 'A',
}

const B: TrashEntryLike = {
  ...A,
  id: 'b',
  sessionId: 'session-b',
  deletedAt: 2,
  title: 'B',
}

/** 父行已摘、自己露面的孩子（`visibleGroups` 允许的那种单独一行）。 */
const CHILD: TrashEntryLike = {
  ...A,
  id: 'child',
  sessionId: 'session-child',
  parentEntryId: 'missing-parent',
  deletedAt: 3,
  title: 'Child',
}

const userBlock = (text: string, id = text): TrashDetailBlockWire => ({
  kind: 'user', id, time: 0, text, truncated: false, attachments: [],
})

function detailOf(id: string): TrashDetailLike {
  return {
    entryId: id,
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
  }
}

/** A 的孩子（清册行形状，没有只读数——它不在清单里）。 */
const KID: TrashEntryWire = {
  id: 'kid', sessionId: 'session-kid', projectDir: '--p--', workspaceId: 'ws',
  wasArchived: false, deletedAt: 4, title: 'Kid', sizeBytes: 5, parentEntryId: 'a',
}

function detailWithKids(id: string): TrashDetailLike {
  return { ...detailOf(id), ...(id === 'a' ? { subagents: [KID] } : {}) }
}

/** 一段可以手动决定何时落地的 promise（测 loading 与到达顺序用）。 */
function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((inResolve) => { resolve = inResolve })
  return { promise, resolve }
}

/** 面板那枚闸的替身：放行、不占 busy（控制器用例不关心渲染期的禁用）。 */
const openGate: BusyGate = {
  busy: false,
  around: async <T,>(task: () => Promise<T>) => ({ kind: 'ran', value: await task() }),
}

interface Over {
  entries?: readonly TrashEntryLike[] | null
  /** 直接给清单状态（要表达 `unknown` 时用它；`entries` 只够表达 ready / loading）。 */
  list?: TrashListState
  ordered?: readonly TrashEntryLike[]
  canAutoSelect?: boolean
  /** 布局事实：宽档为 true（无 drill 的选中也读详情）；窄档 false（方向键只移选中）。缺省 true。 */
  readOnPick?: boolean
  /** 回收站档是否活动；缺省 true = 面板正看着回收站档。 */
  active?: boolean
  busy?: boolean
  /** 需要观察闸 / 真实 busy 时换一枚自己的闸（缺省放行）。 */
  gate?: BusyGate
}

function harness() {
  // 用例直接操纵它的 mock（`mockImplementationOnce` 等）；控制器只认这一面通道。
  const deps = createFakeRemote({
    detail: vi.fn(async (id: string) => remoteOk(detailOf(id))),
    applyOutcomes: vi.fn(async () => remoteOk([] as ApplyOutcome[])),
  })
  const reload = vi.fn(async (): Promise<void> => {})
  // `TrashQuery.emptyTrash` 交回 `GateRun<boolean>`：`kind:'blocked'` = 被闸挡回、没跑；
  // `kind:'ran'` 的 `value` 是清了（`true`）或没清成（`false`）。不是聚合回执（回执在 use-trash-query 里）。
  // 真实实现自己会套 `around` + 重读（`reload`），所以控制器对 `kind:'all'` 不再补第二层。
  const emptyTrash = vi.fn(async (): Promise<GateRun<boolean>> => ({ kind: 'ran', value: true }))
  // 附件读数上屏归 query（拼句子与清旧提示都在那一侧）；这里只钉"控制器把哪一份交过去"。
  const noteAttachmentCleanup = vi.fn<(value: unknown) => void>((): void => {})
  const input = (over: Over = {}): TrashPanelControllerInput => ({
    // 控制器只读这两条：`detail` 给读详情，`applyOutcomes` 给恢复/批量的那一段 `/apply`。
    deps,
    gate: over.gate ?? (over.busy === true ? { ...openGate, busy: true } : openGate),
    query: {
      list: over.list ?? (over.entries === null || over.entries === undefined
        ? { status: 'loading' as const }
        : { status: 'ready' as const, rows: over.entries }),
      reload,
      emptyTrash,
      noteAttachmentCleanup,
    },
    ordered: over.ordered ?? [],
    canAutoSelect: over.canAutoSelect ?? false,
    ...(over.readOnPick === undefined ? {} : { readOnPick: over.readOnPick }),
    active: over.active ?? true,
  })
  return { deps, reload, emptyTrash, noteAttachmentCleanup, input }
}

/** 挂载读经共用生命周期的调度（微任务合并）落地：凡以 reload 次数为基线的用例先等它一轮。 */
async function settleMount(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve()
  })
}

function mount(over: Over = {}) {
  const h = harness()
  const view = renderHook(
    (props: TrashPanelControllerInput) => useTrashPanelController(props),
    { initialProps: h.input(over) },
  )
  const update = (next: Over): void => {
    view.rerender(h.input(next))
  }
  return { ...h, ...view, update }
}

describe('面板控制器 · 选中与详情账本', () => {
  it('busy 跟着面板那枚闸走', () => {
    const m = mount({ entries: [A], busy: true })
    expect(m.result.current.busy).toBe(true)
  })

  it('清单还没读到（entries=null）时详情是 idle，不假装选中', () => {
    const m = mount({ entries: null })
    expect(m.result.current.detail).toEqual({ kind: 'idle' })
    expect(m.result.current.selected).toBeNull()
    expect(m.result.current.selectedId).toBeNull()
    expect(m.deps.detail).not.toHaveBeenCalled()
  })

  it('未命中账本：先 loading，读到后 ready，按条目 id 读一次', async () => {
    const detailA = detailOf('a')
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    const m = mount({ entries: [A, B] })
    m.deps.detail.mockImplementationOnce(() => pending.promise)

    act(() => {
      void m.result.current.select(A)
    })
    expect(m.deps.detail).toHaveBeenCalledWith('a')
    expect(m.result.current.selectedId).toBe('a')
    expect(m.result.current.selected).toEqual(A)
    expect(m.result.current.detail).toEqual({ kind: 'loading', subject: A })

    await act(async () => {
      pending.resolve(remoteOk(detailA))
    })
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: A, detail: detailA })
  })

  it('同一条在飞时不重复发 /detail（宽档双击不会打两条）', async () => {
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementationOnce(() => pending.promise)

    let first!: Promise<void>
    act(() => {
      first = m.result.current.select(A)
      void m.result.current.select(A)
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(1)

    await act(async () => {
      pending.resolve(remoteOk(detailOf('a')))
      await first
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(1)
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: A, detail: detailOf('a') })
  })

  it('在飞时切走再切回：回执落地后详情块是 ready（不会卡在 loading）', async () => {
    const pendingA = deferred<RemoteOutcome<TrashDetailLike>>()
    const pendingB = deferred<RemoteOutcome<TrashDetailLike>>()
    const m = mount({ entries: [A, B] })
    m.deps.detail
      .mockImplementationOnce(() => pendingA.promise)
      .mockImplementationOnce(() => pendingB.promise)

    // 选 A（在飞）→ 选 B → 再选 A：A 的回执落地时 loading 必须已经指着 A，
    // 否则那条回执带不动任何 state 变化，详情块永远停在 loading。
    act(() => {
      void m.result.current.select(A)
      void m.result.current.select(B)
      void m.result.current.select(A)
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(2)

    await act(async () => {
      pendingB.resolve(remoteOk(detailOf('b')))
    })
    expect(m.result.current.detail).toEqual({ kind: 'loading', subject: A })

    await act(async () => {
      pendingA.resolve(remoteOk(detailOf('a')))
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(2)
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: A, detail: detailOf('a') })
  })

  it('命中账本：切走再切回不重读，也不经过 loading', async () => {
    const m = mount({ entries: [A, B] })
    await act(async () => {
      await m.result.current.select(A)
    })
    await act(async () => {
      await m.result.current.select(B)
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(2)

    act(() => {
      void m.result.current.select(A)
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(2)
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: A, detail: detailOf('a') })
  })

  it('A 的读数晚到不盖掉 B（成功支也不抢）', async () => {
    const m = mount({ entries: [A, B] })
    const slowA = deferred<RemoteOutcome<TrashDetailLike>>()
    m.deps.detail.mockImplementationOnce(() => slowA.promise)
    let readA!: Promise<void>
    act(() => {
      readA = m.result.current.select(A)
    })
    await act(async () => {
      await m.result.current.select(B)
    })
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: B, detail: detailOf('b') })

    await act(async () => {
      slowA.resolve(remoteOk(detailOf('a')))
      await readA
    })
    expect(m.result.current.selectedId).toBe('b')
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: B, detail: detailOf('b') })
  })

  it('A 的读数晚到失败也不把 B 按成 failed', async () => {
    const m = mount({ entries: [A, B] })
    const slowA = deferred<RemoteOutcome<TrashDetailLike>>()
    m.deps.detail.mockImplementationOnce(() => slowA.promise)
    let readA!: Promise<void>
    act(() => {
      readA = m.result.current.select(A)
    })
    await act(async () => {
      await m.result.current.select(B)
    })

    await act(async () => {
      slowA.resolve(remoteFail({ code: 'client/unknown', message: 'A 的日志读失败' }))
      await readA
    })
    expect(m.result.current.selectedId).toBe('b')
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: B, detail: detailOf('b') })
  })

  it('命中账本再下钻：直接进 drilled，不重读也不经过 loading', async () => {
    const m = mount({ entries: [A] })
    await act(async () => {
      await m.result.current.select(A)
    })
    act(() => {
      void m.result.current.select(A, { drill: true })
    })
    expect(m.result.current.drilled).toBe(true)
    expect(m.deps.detail).toHaveBeenCalledTimes(1)
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: A, detail: detailOf('a') })
  })

  it('读失败：原文进 failed；失败不记账，切走再回来会重读', async () => {
    const m = mount({ entries: [A, B] })
    m.deps.detail.mockResolvedValueOnce(remoteFail({ code: 'client/unknown', message: '读会话日志失败：第 2 帧解压失败' }))

    await act(async () => {
      await m.result.current.select(A)
    })
    expect(m.result.current.detail).toEqual({
      kind: 'failed',
      subject: A,
      message: '读会话日志失败：第 2 帧解压失败',
    })

    await act(async () => {
      await m.result.current.select(B)
    })
    await act(async () => {
      await m.result.current.select(A)
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(3)
    expect(m.result.current.detail.kind).toBe('ready')
  })

  it('retry 只重读这一条：不动清单，失败态先回 loading', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockResolvedValueOnce(remoteFail({ code: 'client/unknown', message: '第 2 帧解压失败' }))
    await act(async () => {
      await m.result.current.select(A)
    })
    expect(m.result.current.detail.kind).toBe('failed')
    const refreshBefore = m.reload.mock.calls.length

    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    m.deps.detail.mockImplementationOnce(() => pending.promise)
    act(() => {
      m.result.current.retry()
    })
    expect(m.result.current.detail).toEqual({ kind: 'loading', subject: A })
    expect(m.deps.detail).toHaveBeenCalledTimes(2)
    expect(m.reload).toHaveBeenCalledTimes(refreshBefore)

    await act(async () => {
      pending.resolve(remoteOk(detailOf('a')))
    })
    expect(m.result.current.detail.kind).toBe('ready')
  })
})

describe('面板控制器 · 首帧快照与预取', () => {
  it('挂载时从快照恢复选中与详情：首帧就是 ready，不读第二次', () => {
    reloadSucceeded([A, B])
    noteSelection('b')
    writeTrashDetail('b', detailOf('b'))
    const m = mount({ entries: [A, B] })
    expect(m.result.current.selectedId).toBe('b')
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: { id: 'b' } })
    expect(m.deps.detail).not.toHaveBeenCalled()
  })

  it('选中与详情成功读数写回快照', async () => {
    reloadSucceeded([A, B])
    const m = mount({ entries: [A, B] })
    await act(async () => {
      await m.result.current.select(A)
    })
    expect(readTrashSnapshot()?.selectedId).toBe('a')
    expect(readTrashSnapshot()?.details.get('a')?.entryId).toBe('a')
  })

  it('检索期间暂停写跨挂载快照；解禁后把当前选中写回', async () => {
    reloadSucceeded([A, B])
    const m = mount({ entries: [A, B] })
    await act(async () => { await m.result.current.select(A) })
    expect(readTrashSnapshot()?.selectedId).toBe('a')
    act(() => { m.result.current.setSnapshotPaused(true) })
    await act(async () => { await m.result.current.select(B) })
    expect(readTrashSnapshot()?.selectedId).toBe('a')
    act(() => { m.result.current.setSnapshotPaused(false) })
    await waitFor(() => { expect(readTrashSnapshot()?.selectedId).toBe('b') })
  })

  it('prefetch 读详情但不改选中、不把当前详情打成 loading', async () => {
    const m = mount({ entries: [A, B] })
    await act(async () => {
      await m.result.current.select(A)
    })
    const before = m.deps.detail.mock.calls.length
    act(() => { m.result.current.prefetch(B) })
    expect(m.result.current.selectedId).toBe('a')
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: { id: 'a' } })
    await waitFor(() => { expect(m.deps.detail).toHaveBeenCalledWith('b') })
    expect(m.deps.detail.mock.calls.length).toBe(before + 1)
  })

  it('写动作成功从快照里丢掉那一条详情', async () => {
    reloadSucceeded([A, B])
    const m = mount({ entries: [A, B] })
    await act(async () => {
      await m.result.current.select(A)
    })
    expect(readTrashSnapshot()?.details.has('a')).toBe(true)
    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(purgeOutcomes(['a'])))
    await act(async () => {
      await m.result.current.confirmApply('purge', ['a'])
    })
    expect(readTrashSnapshot()?.details.has('a')).toBe(false)
  })

  it('detailNav 在顶层交出 onPrefetchChild，孩子视图里不交', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementationOnce(async () => remoteOk(detailWithKids('a')))
    await act(async () => {
      await m.result.current.select(A)
    })
    expect(m.result.current.detailNav.onPrefetchChild).toBeTypeOf('function')

    m.deps.detail.mockImplementationOnce(async () => remoteOk(detailOf('kid')))
    await act(async () => {
      await m.result.current.openChild(KID.id)
    })
    expect(m.result.current.detailNav.onPrefetchChild).toBeUndefined()
  })

  it('清单从 unknown 恢复后把当前选中写回快照（窄档下一次挂载仍接得住）', async () => {
    reloadSucceeded([A])
    const m = mount({ entries: [A] })
    await act(async () => {
      await m.result.current.select(A)
    })
    expect(readTrashSnapshot()?.selectedId).toBe('a')

    // 清单读失败：query 的失败支整份丢掉快照（控制器这一侧选中 id 还留着）。
    act(() => { reloadFailed() })
    m.update({ list: { status: 'unknown', failure: '清单坏了' } })
    expect(readTrashSnapshot()).toBeNull()

    // 恢复成功：query 先 `reloadSucceeded` 再交行；选中必须跟着写回去。
    act(() => { reloadSucceeded([A]) })
    m.update({ entries: [A] })
    await waitFor(() => { expect(readTrashSnapshot()?.selectedId).toBe('a') })
  })
})

describe('面板控制器 · 详情保持', () => {
  const C: TrashEntryLike = { ...A, id: 'c', sessionId: 'session-c', title: 'C' }

  it('换到没读过的条目：保持上一条顶层详情，新的到了整帧换掉', async () => {
    const m = mount({ entries: [A, B] })
    await act(async () => {
      await m.result.current.select(A)
    })
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    m.deps.detail.mockImplementationOnce(() => pending.promise)
    act(() => { void m.result.current.select(B) })
    expect(m.result.current.detail).toMatchObject({ kind: 'holding', subject: { id: 'a' } })

    await act(async () => {
      pending.resolve(remoteOk(detailOf('b')))
    })
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: { id: 'b' } })
  })

  it('预取别的条目不打断当前详情的保持', async () => {
    const readB = deferred<RemoteOutcome<TrashDetailLike>>()
    const readC = deferred<RemoteOutcome<TrashDetailLike>>()
    const m = mount({ entries: [A, B, C] })
    await act(async () => {
      await m.result.current.select(A)
    })

    m.deps.detail.mockImplementation((entryId: string) => (
      entryId === 'b' ? readB.promise : readC.promise
    ))
    act(() => { void m.result.current.select(B) })
    expect(m.result.current.detail).toMatchObject({ kind: 'holding', subject: { id: 'a' } })

    // 预取 C 只热身账本，不占用详情上屏槽：保持中的 A 一帧都不许塌。
    act(() => { m.result.current.prefetch(C) })
    expect(m.deps.detail).toHaveBeenCalledWith('c')
    expect(m.result.current.detail).toMatchObject({ kind: 'holding', subject: { id: 'a' } })

    await act(async () => { readC.resolve(remoteOk(detailOf('c'))) })
    expect(m.result.current.detail).toMatchObject({ kind: 'holding', subject: { id: 'a' } })
    expect(readCachedTrashDetail('c')?.entryId).toBe('c')

    await act(async () => { readB.resolve(remoteOk(detailOf('b'))) })
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: { id: 'b' } })
  })

  it('prefetch 失败不把当前详情打成 failed；该条仍未进账本', async () => {
    const m = mount({ entries: [A, B] })
    await act(async () => {
      await m.result.current.select(A)
    })

    m.deps.detail.mockResolvedValueOnce(remoteFail({ code: 'client/unknown', message: '第 2 帧解压失败' }))
    act(() => { m.result.current.prefetch(B) })
    await waitFor(() => { expect(readCachedTrashDetail('b')).toBeUndefined() })
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: { id: 'a' } })
  })

  it('一条读失败后换下一条：上一条已就绪详情仍可保持（骨架只给首次）', async () => {
    const m = mount({ entries: [A, B, C] })
    await act(async () => {
      await m.result.current.select(A)
    })
    m.deps.detail.mockResolvedValueOnce(remoteFail({ code: 'client/unknown', message: '第 2 帧解压失败' }))
    await act(async () => {
      await m.result.current.select(B)
    })
    expect(m.result.current.detail).toMatchObject({ kind: 'failed', subject: { id: 'b' } })

    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    m.deps.detail.mockImplementationOnce(() => pending.promise)
    act(() => { void m.result.current.select(C) })
    expect(m.result.current.detail).toMatchObject({ kind: 'holding', subject: { id: 'a' } })
    await act(async () => {
      pending.resolve(remoteOk(detailOf('c')))
    })
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: { id: 'c' } })
  })

  it('孩子视图不 hold：childView 开着时直接 loading', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementationOnce(async () => remoteOk(detailWithKids('a')))
    await act(async () => {
      await m.result.current.select(A)
    })
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    m.deps.detail.mockImplementationOnce(() => pending.promise)
    act(() => { void m.result.current.openChild(KID.id) })
    expect(m.result.current.detail).toEqual({ kind: 'loading', subject: KID })
    await act(async () => {
      pending.resolve(remoteOk(detailOf('kid')))
    })
  })

  it('保持期不接受导航：openChild 与 loadOlder 都不改上屏槽', async () => {
    const m = mount({ entries: [A, B] })
    m.deps.detail.mockImplementationOnce(async () => remoteOk(detailWithKids('a')))
    await act(async () => { await m.result.current.select(A) })

    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    m.deps.detail.mockImplementationOnce(() => pending.promise)
    act(() => { void m.result.current.select(B) })
    expect(m.result.current.detail).toMatchObject({ kind: 'holding', subject: { id: 'a' } })

    // `inert` 挡指针，挡不住键盘 / 合成事件：保持期这一层自己也不要接受导航。
    await act(async () => { await m.result.current.openChild(KID.id) })
    expect(m.result.current.childView).toBeNull()
    expect(m.result.current.detail).toMatchObject({ kind: 'holding', subject: { id: 'a' } })

    const reads = m.deps.detail.mock.calls.length
    await act(async () => { await m.result.current.loadOlder() })
    expect(m.deps.detail.mock.calls.length).toBe(reads)
    expect(m.result.current.detail).toMatchObject({ kind: 'holding', subject: { id: 'a' } })

    await act(async () => { pending.resolve(remoteOk(detailOf('b'))) })
  })
})

describe('面板控制器 · 详情分页', () => {
  it('loadOlder：按账本里的 olderCursor 读更早一页，拼到前面、更新游标并写回快照', async () => {
    reloadSucceeded([A])
    const m = mount({ entries: [A] })
    const tail = { ...detailOf('a'), blocks: [userBlock('尾', '10')], olderCursor: 10 }
    const older = { ...detailOf('a'), blocks: [userBlock('早', '0')], olderCursor: null }
    m.deps.detail.mockResolvedValueOnce(remoteOk(tail))
    await act(async () => {
      await m.result.current.select(A)
    })

    m.deps.detail.mockResolvedValueOnce(remoteOk(older))
    await act(async () => {
      await m.result.current.loadOlder()
    })

    expect(m.deps.detail).toHaveBeenLastCalledWith('a', 10)
    expect(m.result.current.detail).toEqual({
      kind: 'ready',
      subject: A,
      detail: { ...tail, blocks: [userBlock('早', '0'), userBlock('尾', '10')], olderCursor: null },
    })
    // 合并后的更早页也要写回首帧快照：面板重挂后不能丢页。
    expect(readTrashSnapshot()?.details.get('a')).toEqual({
      ...tail, blocks: [userBlock('早', '0'), userBlock('尾', '10')], olderCursor: null,
    })
  })

  it('loadOlder 在飞时 loadingOlder 为真，重复调用不重复读', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockResolvedValueOnce(remoteOk({ ...detailOf('a'), blocks: [userBlock('尾', '5')], olderCursor: 5 }))
    await act(async () => {
      await m.result.current.select(A)
    })

    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    m.deps.detail.mockImplementationOnce(() => pending.promise)
    act(() => {
      void m.result.current.loadOlder()
      void m.result.current.loadOlder()
    })
    expect(m.result.current.loadingOlder).toBe(true)
    expect(m.deps.detail).toHaveBeenCalledTimes(2)

    await act(async () => {
      pending.resolve(remoteOk({ ...detailOf('a'), blocks: [userBlock('早', '0')], olderCursor: null }))
    })
    expect(m.result.current.loadingOlder).toBe(false)
  })

  it('loadOlder 还在飞时切走再切回，还在飞的那条不发第二条（第二条注定落不了屏，白打往返）', async () => {
    const m = mount({ entries: [A, B] })
    const tailA = { ...detailOf('a'), blocks: [userBlock('A尾', '7')], olderCursor: 7 }
    m.deps.detail.mockResolvedValueOnce(remoteOk(tailA))
    const slow = deferred<RemoteOutcome<TrashDetailLike>>()
    m.deps.detail.mockImplementationOnce(() => slow.promise)
    m.deps.detail.mockResolvedValueOnce(remoteOk(detailOf('b')))
    await act(async () => {
      await m.result.current.select(A)
    })

    let loading!: Promise<void>
    act(() => {
      loading = m.result.current.loadOlder()
    })
    await act(async () => {
      await m.result.current.select(B)
    })
    await act(async () => {
      await m.result.current.select(A)
    })
    await act(async () => {
      void m.result.current.loadOlder()
    })
    // 调用只有三条：A 详情、A 的更早页（在飞）、B 详情；切回 A 再点不再发。
    expect(m.deps.detail).toHaveBeenCalledTimes(3)
    expect(m.result.current.loadingOlder).toBe(true)

    await act(async () => {
      slow.resolve(remoteOk({ ...detailOf('a'), blocks: [userBlock('A早', '0')], olderCursor: null }))
      await loading
    })
    expect(m.result.current.detail).toEqual({
      kind: 'ready',
      subject: A,
      detail: { ...tailA, blocks: [userBlock('A早', '0'), userBlock('A尾', '7')], olderCursor: null },
    })
    expect(m.result.current.loadingOlder).toBe(false)
  })

  // 渲染位只有一个槽：A 的分页在飞、B 又占过这个槽之后切回 A，A 点「加载更早」曾静默无动作
  // （当时 `begin` 判重放在 `show` 之前，界面看不出这一条其实已经在读）。点一下必须回到加载态，且仍不重发。
  it('两条各有更早页在飞时切回 A：点 A 的分页要回到加载态，不是静默 no-op', async () => {
    const m = mount({ entries: [A, B] })
    const tailA = { ...detailOf('a'), blocks: [userBlock('A尾', '7')], olderCursor: 7 }
    const tailB = { ...detailOf('b'), blocks: [userBlock('B尾', '9')], olderCursor: 9 }
    const slowA = deferred<RemoteOutcome<TrashDetailLike>>()
    const slowB = deferred<RemoteOutcome<TrashDetailLike>>()
    m.deps.detail
      .mockResolvedValueOnce(remoteOk(tailA)) // 选 A
      .mockImplementationOnce(() => slowA.promise) // A 的更早页（在飞）
      .mockResolvedValueOnce(remoteOk(tailB)) // 选 B
      .mockImplementationOnce(() => slowB.promise) // B 的更早页（在飞）
    await act(async () => { await m.result.current.select(A) })
    let loadA!: Promise<void>
    act(() => { loadA = m.result.current.loadOlder() })
    expect(m.result.current.loadingOlder).toBe(true)

    await act(async () => { await m.result.current.select(B) })
    let loadB!: Promise<void>
    act(() => { loadB = m.result.current.loadOlder() })
    expect(m.result.current.loadingOlder).toBe(true)

    await act(async () => { await m.result.current.select(A) })
    act(() => { void m.result.current.loadOlder() })
    // A 的请求还在飞：界面必须报「正在加载更早」，且不能再发第二条（第二条注定落不了屏）。
    expect(m.result.current.loadingOlder).toBe(true)
    expect(m.deps.detail).toHaveBeenCalledTimes(4)

    await act(async () => {
      slowA.resolve(remoteOk({ ...detailOf('a'), blocks: [userBlock('A早', '0')], olderCursor: null }))
      slowB.resolve(remoteOk({ ...detailOf('b'), blocks: [userBlock('B早', '0')], olderCursor: null }))
      await Promise.all([loadA, loadB])
    })
    expect(m.result.current.detail).toEqual({
      kind: 'ready',
      subject: A,
      detail: { ...tailA, blocks: [userBlock('A早', '0'), userBlock('A尾', '7')], olderCursor: null },
    })
    expect(m.result.current.loadingOlder).toBe(false)
  })

  it('loadOlder 失败：原文单独上屏，不把已读到的正文按成 failed；切走即清', async () => {
    const m = mount({ entries: [A, B] })
    const tail = { ...detailOf('a'), blocks: [userBlock('尾', '5')], olderCursor: 5 }
    m.deps.detail.mockResolvedValueOnce(remoteOk(tail))
    await act(async () => {
      await m.result.current.select(A)
    })

    m.deps.detail.mockResolvedValueOnce(remoteFail({ code: 'client/unknown', message: '更早的页读不出来' }))
    await act(async () => {
      await m.result.current.loadOlder()
    })
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: A, detail: tail })
    expect(m.result.current.olderFailure).toBe('更早的页读不出来')
    expect(m.result.current.loadingOlder).toBe(false)

    await act(async () => {
      await m.result.current.select(B)
    })
    expect(m.result.current.olderFailure).toBeNull()
  })

  it('olderCursor 为 null 时 loadOlder 什么都不做', async () => {
    const m = mount({ entries: [A] })
    await act(async () => {
      await m.result.current.select(A)
    })
    await act(async () => {
      await m.result.current.loadOlder()
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(1)
    expect(m.result.current.loadingOlder).toBe(false)
  })

  it('A 的更早页晚到不盖掉 B：选中切走后旧页结果不落屏', async () => {
    const m = mount({ entries: [A, B] })
    const tailA = { ...detailOf('a'), blocks: [userBlock('A尾', '7')], olderCursor: 7 }
    m.deps.detail.mockResolvedValueOnce(remoteOk(tailA))
    await act(async () => {
      await m.result.current.select(A)
    })

    const slow = deferred<RemoteOutcome<TrashDetailLike>>()
    m.deps.detail.mockImplementationOnce(() => slow.promise)
    let loading!: Promise<void>
    act(() => {
      loading = m.result.current.loadOlder()
    })
    await act(async () => {
      await m.result.current.select(B)
    })
    await act(async () => {
      slow.resolve(remoteOk({ ...detailOf('a'), blocks: [userBlock('A早', '0')], olderCursor: null }))
      await loading
    })

    expect(m.result.current.selectedId).toBe('b')
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: B, detail: detailOf('b') })
    expect(m.result.current.olderFailure).toBeNull()
    expect(m.result.current.loadingOlder).toBe(false)
  })
})

describe('面板控制器 · 清单换版后的清场', () => {
  it('选中那条从清单消失：丢掉账本里的详情、选中与下钻；再回来要重读', async () => {
    const m = mount({ entries: [A, B] })
    await act(async () => {
      await m.result.current.select(A, { drill: true })
    })
    expect(m.result.current.detail.kind).toBe('ready')

    act(() => {
      m.update({ entries: [B], ordered: [B] })
    })
    expect(m.result.current.selectedId).toBeNull()
    expect(m.result.current.selected).toBeNull()
    expect(m.result.current.drilled).toBe(false)
    expect(m.result.current.detail).toEqual({ kind: 'idle' })

    act(() => {
      m.update({ entries: [A, B], ordered: [A, B] })
    })
    await act(async () => {
      await m.result.current.select(A)
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(2)
  })

  it('清单换了一版但选中那条还在：选中、下钻与详情都不动', async () => {
    const m = mount({ entries: [A, B] })
    await act(async () => {
      await m.result.current.select(A, { drill: true })
    })
    const freshA = { ...A, title: 'A 改过' }

    act(() => {
      m.update({ entries: [freshA], ordered: [freshA] })
    })
    expect(m.result.current.selectedId).toBe('a')
    expect(m.result.current.drilled).toBe(true)
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: freshA, detail: detailOf('a') })
    expect(m.deps.detail).toHaveBeenCalledTimes(1)
  })

  it('清单读不到（entries=null）不算"选中没了"：选中 id 留着，详情回 idle', async () => {
    const m = mount({ entries: [A] })
    await act(async () => {
      await m.result.current.select(A)
    })
    act(() => {
      m.update({ entries: null })
    })
    expect(m.result.current.selectedId).toBe('a')
    expect(m.result.current.detail).toEqual({ kind: 'idle' })
  })

  it('清单读不到时快照被整份丢掉：回来仍为当前主体重读详情', async () => {
    const m = mount({ entries: [A] })
    await act(async () => {
      await m.result.current.select(A)
    })
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: { id: 'a' } })

    // 真实失败支会同时丢掉快照与详情账本（`reloadFailed`）；控制器只剩选中 id。
    reloadFailed()
    act(() => {
      m.update({ entries: null })
    })
    expect(m.result.current.detail).toEqual({ kind: 'idle' })

    act(() => {
      m.update({ entries: [A] })
    })
    await waitFor(() => {
      expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: { id: 'a' } })
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(2)
  })

  it('清单读不到再回来：已读详情还在，选中不重读', async () => {
    const m = mount({ entries: [A] })
    await act(async () => {
      await m.result.current.select(A)
    })
    act(() => {
      m.update({ entries: null })
    })
    act(() => {
      m.update({ entries: [A] })
    })
    act(() => {
      void m.result.current.select(A)
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(1)
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: A, detail: detailOf('a') })
  })
})

describe('面板控制器 · 自动选中', () => {
  it('canAutoSelect 且还没有选中：读 ordered 的第一条', async () => {
    const m = mount({ entries: [A, B], ordered: [A, B], canAutoSelect: true })
    await waitFor(() => expect(m.result.current.detail.kind).toBe('ready'))
    expect(m.deps.detail).toHaveBeenCalledWith('a')
    expect(m.result.current.selectedId).toBe('a')
  })

  it('canAutoSelect 为假（窄档）时一条都不自动读', async () => {
    const m = mount({ entries: [A, B], ordered: [A, B], canAutoSelect: false })
    await act(async () => {})
    expect(m.deps.detail).not.toHaveBeenCalled()
    expect(m.result.current.selectedId).toBeNull()
  })

  it('已经有选中：自动选中不抢走它', async () => {
    const m = mount({ entries: [A, B], ordered: [A, B] })
    await act(async () => {
      await m.result.current.select(B)
    })

    m.update({ entries: [A, B], ordered: [A, B], canAutoSelect: true })
    await act(async () => {})
    expect(m.result.current.selectedId).toBe('b')
    expect(m.deps.detail).toHaveBeenCalledTimes(1)
    expect(m.deps.detail).toHaveBeenCalledWith('b')
  })

  it('清单里没有可走的第一条（全部折叠）时不读', async () => {
    const m = mount({ entries: [A], ordered: [], canAutoSelect: true })
    await act(async () => {})
    expect(m.deps.detail).not.toHaveBeenCalled()
  })

  it('选中的那条被清掉后，下一拍自动接住新清单第一条（自动选中只认「尚未选中」）', async () => {
    const m = mount({ entries: [A, B], ordered: [A, B], canAutoSelect: true })
    await waitFor(() => expect(m.result.current.detail.kind).toBe('ready'))
    expect(m.result.current.selectedId).toBe('a')

    act(() => {
      m.update({ entries: [B], ordered: [B], canAutoSelect: true })
    })
    await waitFor(() => expect(m.result.current.selectedId).toBe('b'))
    expect(m.deps.detail).toHaveBeenCalledWith('b')
    expect(m.result.current.drilled).toBe(false)
  })
})

describe('面板控制器 · 窄档方向键不读详情', () => {
  // 窄档详情栏不在眼前：方向键只移选中。此前 `select` 无论 drill 都 pick→ensureDetail，
  // 每按一次 ↓ 就多一条立即的 `/detail`（十行清单划一遍 = 十条）。真机上焦点停留 ≥150ms 仍会
  // 按 ADR-0051 预取热身，那是另一条口径——这里钉的只是「选中这一条路不读」。
  it('readOnPick=false（窄档）：无 drill 的选中只移选中、不调 /detail；下钻才读', async () => {
    const m = mount({ entries: [A, B], ordered: [A, B], readOnPick: false })

    await act(async () => { await m.result.current.select(A) })
    expect(m.result.current.selectedId).toBe('a')
    expect(m.result.current.drilled).toBe(false)
    expect(m.deps.detail).not.toHaveBeenCalled()

    await act(async () => { await m.result.current.select(B) })
    expect(m.result.current.selectedId).toBe('b')
    expect(m.deps.detail).not.toHaveBeenCalled()

    // 下钻是显式读：Enter / 点行那一下照常读详情。
    await act(async () => { await m.result.current.select(B, { drill: true }) })
    expect(m.result.current.drilled).toBe(true)
    expect(m.deps.detail).toHaveBeenCalledTimes(1)
    expect(m.deps.detail).toHaveBeenCalledWith('b')
  })

  it('readOnPick=true（宽档）：右栏常驻，无 drill 的选中照旧读详情', async () => {
    const m = mount({ entries: [A], ordered: [A], readOnPick: true })
    await act(async () => { await m.result.current.select(A) })
    expect(m.deps.detail).toHaveBeenCalledWith('a')
  })

  it('缺省（不传 readOnPick）保持选中即读：这是详情栏常驻场合的旧契约', async () => {
    const m = mount({ entries: [A], ordered: [A] })
    await act(async () => { await m.result.current.select(A) })
    expect(m.deps.detail).toHaveBeenCalledWith('a')
  })

  it('窄档移选中后拖宽（readOnPick false→true）：兜底补读一次，不留永久 loading', async () => {
    const m = mount({ entries: [A], ordered: [A], readOnPick: false })
    await act(async () => { await m.result.current.select(A) })
    expect(m.deps.detail).not.toHaveBeenCalled()
    expect(m.result.current.detail.kind).toBe('loading')

    // 布局变宽：readOnPick / autoRead 翻真，兜底 effect 接管这一条（宽档详情栏就在眼前）。
    m.update({ entries: [A], ordered: [A], readOnPick: true })
    await waitFor(() => expect(m.deps.detail).toHaveBeenCalledWith('a'))
    await waitFor(() => expect(m.result.current.detail.kind).toBe('ready'))
  })

  it('窄档移动选中不读，但命中账本的详情仍可直接摆出（切换不经过网络）', async () => {
    const m = mount({ entries: [A, B], ordered: [A, B], readOnPick: false })
    // 先读一次 A（下钻），再回清单换到 B：B 不在账本，且窄档不自动补读。
    await act(async () => { await m.result.current.select(A, { drill: true }) })
    expect(m.deps.detail).toHaveBeenCalledTimes(1)
    act(() => { m.result.current.back() })
    await act(async () => { await m.result.current.select(B) })
    expect(m.deps.detail).toHaveBeenCalledTimes(1)
    expect(m.result.current.detail.kind).toBe('loading')
  })
})

describe('面板控制器 · 下钻', () => {
  // Esc 那条（下钻期间挂 document 监听、退回后把焦点交还那一行一次）已随 `trash-nav.ts` 一起搬走，
  // 用例住 `trash-nav.test.tsx`；控制器这一侧只剩「← 返回清单」这一个入口。
  it('back 退出下钻：选中与详情都留着', async () => {
    const m = mount({ entries: [A] })
    await act(async () => {
      await m.result.current.select(A, { drill: true })
    })
    expect(m.result.current.drilled).toBe(true)

    act(() => {
      m.result.current.back()
    })
    expect(m.result.current.drilled).toBe(false)
    expect(m.result.current.selectedId).toBe('a')
    expect(m.result.current.detail.kind).toBe('ready')
  })

  it('从窄档拖宽：残留的下钻状态收掉，选中与详情不动', async () => {
    const m = mount({ entries: [A] })
    await act(async () => {
      await m.result.current.select(A, { drill: true })
    })
    expect(m.result.current.drilled).toBe(true)

    m.update({ entries: [A], ordered: [A], canAutoSelect: true })

    expect(m.result.current.drilled).toBe(false)
    expect(m.result.current.selectedId).toBe('a')
    expect(m.result.current.detail.kind).toBe('ready')
  })
})

describe('面板控制器 · 孩子视图', () => {
  it('openChild：详情切到孩子，selectedId 与清单选中不动', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailWithKids(id)))
    await act(async () => { await m.result.current.select(A) })
    await act(async () => { await m.result.current.openChild(KID.id) })
    expect(m.result.current.selectedId).toBe('a')
    expect(m.result.current.childView).toEqual(KID)
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: KID })
    expect(m.deps.detail).toHaveBeenCalledWith('kid')
  })

  it('openChild 命中账本不重读；closeChild 回父详情（父详情还在账本）', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailWithKids(id)))
    await act(async () => { await m.result.current.select(A) })
    await act(async () => { await m.result.current.openChild(KID.id) })
    const calls = m.deps.detail.mock.calls.length
    act(() => { m.result.current.closeChild() })
    expect(m.result.current.childView).toBeNull()
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: A })
    await act(async () => { await m.result.current.openChild(KID.id) })
    expect(m.deps.detail.mock.calls.length).toBe(calls)
  })

  it('select 别的清单行会收掉孩子视图', async () => {
    const m = mount({ entries: [A, B] })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailWithKids(id)))
    await act(async () => { await m.result.current.select(A) })
    await act(async () => { await m.result.current.openChild(KID.id) })
    await act(async () => { await m.result.current.select(B) })
    expect(m.result.current.childView).toBeNull()
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: B })
  })

  // 「看不见≠没有」落到孩子视图这一侧：清场只跟着**选中父行真的没了**这一条判据。
  // 清单读不到那一拍控制器不动 childView 与选中（那一拍界面按「清单为空或失败时不分栏」整栏退场，
  // 主体是谁这件事得留到重读回来），否则一次读失败就把用户正在核对的那个孩子冲掉。
  it('清单读不到（unknown）不清孩子视图；重读回来主体仍是那个孩子', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailWithKids(id)))
    await act(async () => { await m.result.current.select(A) })
    await act(async () => { await m.result.current.openChild(KID.id) })

    m.update({ list: { status: 'unknown', failure: '清单读不出来' } })
    expect(m.result.current.childView).toEqual(KID)
    expect(m.result.current.selectedId).toBe('a')
    expect(m.result.current.selected).toBeNull()
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: KID })

    m.update({ list: { status: 'ready', rows: [A] } })
    expect(m.result.current.childView).toEqual(KID)
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: KID })
  })

  it('父从清单消失（写后重读）：孩子视图与选中一并清场', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailWithKids(id)))
    await act(async () => { await m.result.current.select(A) })
    await act(async () => { await m.result.current.openChild(KID.id) })
    m.update({ entries: [] })
    await waitFor(() => { expect(m.result.current.childView).toBeNull() })
    expect(m.result.current.detail).toEqual({ kind: 'idle' })
  })

  it('back() 先收孩子视图（仍下钻），再按一次才退出下钻', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailWithKids(id)))
    await act(async () => { await m.result.current.select(A, { drill: true }) })
    await act(async () => { await m.result.current.openChild(KID.id) })
    act(() => { m.result.current.back() })
    expect(m.result.current.childView).toBeNull()
    expect(m.result.current.drilled).toBe(true)
    act(() => { m.result.current.back() })
    expect(m.result.current.drilled).toBe(false)
  })

  it('孩子详情读失败：failed 落在孩子这一条，retry 重读的是孩子', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementation(async (id: string) => {
      if (id === 'kid') return remoteFail({ code: 'client/unknown', message: '回收站目录不在' })
      return remoteOk(detailWithKids(id))
    })
    await act(async () => { await m.result.current.select(A) })
    await act(async () => { await m.result.current.openChild(KID.id) })
    expect(m.result.current.detail).toMatchObject({ kind: 'failed', subject: KID })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailWithKids(id)))
    await act(async () => { m.result.current.retry() })
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: KID })
    expect(m.result.current.selectedId).toBe('a')
  })

  it('孩子视图开着时 loadOlder 按孩子的游标读，拼进孩子的账本', async () => {
    const m = mount({ entries: [A] })
    const kidPage1: TrashDetailLike = {
      ...detailOf('kid'), blocks: [userBlock('晚', '9')], olderCursor: 9,
    }
    const kidPage2: TrashDetailLike = {
      ...detailOf('kid'), blocks: [userBlock('早', '3')], olderCursor: null,
    }
    m.deps.detail.mockImplementation(async (id: string, before?: number) => {
      if (id !== 'kid') return remoteOk(detailWithKids(id))
      return remoteOk(before === undefined ? kidPage1 : kidPage2)
    })
    await act(async () => { await m.result.current.select(A) })
    await act(async () => { await m.result.current.openChild(KID.id) })
    await act(async () => { await m.result.current.loadOlder() })
    expect(m.deps.detail).toHaveBeenCalledWith('kid', 9)
    const state = m.result.current.detail
    expect(state.kind).toBe('ready')
    if (state.kind === 'ready') {
      expect(state.detail.blocks.map((b) => (b as { id: string }).id)).toEqual(['3', '9'])
      expect(state.detail.olderCursor).toBeNull()
    }
  })

  // 分页读面跟着详情主体走：孩子的 id 不等于清单选中，只认选中的话孩子这一页永远"不在加载"、
  // 失败原文也无处上屏（按钮看着可点，读失败却静默）。
  it('孩子的更早页在飞与失败都对孩子上屏；回父详情时那笔旧账收掉', async () => {
    const m = mount({ entries: [A] })
    const kidTail: TrashDetailLike = { ...detailOf('kid'), blocks: [userBlock('晚', '9')], olderCursor: 9 }
    m.deps.detail.mockImplementation(async (id: string) => (id === 'kid' ? remoteOk(kidTail) : remoteOk(detailWithKids(id))))
    await act(async () => { await m.result.current.select(A) })
    await act(async () => { await m.result.current.openChild(KID.id) })

    const slow = deferred<RemoteOutcome<TrashDetailLike>>()
    m.deps.detail.mockImplementationOnce(() => slow.promise)
    act(() => { void m.result.current.loadOlder() })
    expect(m.result.current.loadingOlder).toBe(true)

    await act(async () => { slow.resolve(remoteFail({ code: 'client/unknown', message: '更早的页读不出来' })) })
    expect(m.result.current.loadingOlder).toBe(false)
    expect(m.result.current.olderFailure).toBe('更早的页读不出来')
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: KID })

    act(() => { m.result.current.closeChild() })
    expect(m.result.current.olderFailure).toBeNull()
    expect(m.result.current.loadingOlder).toBe(false)
  })
})

// ADR-0055 单级判据（入口只在主体是清单选中那条时交出）的唯一实现住在控制器的 `detailNav`：
// 面板只转交，不再自己拼这两个派生块——判据有第二个家，视图与测试就得各自复述一遍语义。
describe('面板控制器 · detailNav（单级判据一个家）', () => {
  it('childView 为空：onOpenChild 是函数、真能开孩子；parentContext 缺席', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailWithKids(id)))
    await act(async () => { await m.result.current.select(A) })

    expect(typeof m.result.current.detailNav.onOpenChild).toBe('function')
    expect(m.result.current.detailNav.parentContext).toBeUndefined()

    await act(async () => { m.result.current.detailNav.onOpenChild?.(KID.id) })
    expect(m.result.current.childView).toEqual(KID)
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: KID })

    // id 是这一面的身份语言：不在父详情孩子表里的 id 不制造第二个主体（视图不必先查出清册行）。
    await act(async () => { m.result.current.closeChild() })
    await act(async () => { m.result.current.detailNav.onOpenChild?.('kid-不在这一条的孩子里') })
    expect(m.result.current.childView).toBeNull()
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: A })
  })

  it('openChild 之后：onOpenChild 缺席；parentContext.onBack 收孩子回父详情，title 是选中行标题原文', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailWithKids(id)))
    await act(async () => { await m.result.current.select(A) })
    await act(async () => { await m.result.current.openChild(KID.id) })

    expect(m.result.current.detailNav.onOpenChild).toBeUndefined()
    expect(m.result.current.detailNav.parentContext?.title).toBe('A')
    act(() => { m.result.current.detailNav.parentContext?.onBack() })
    expect(m.result.current.childView).toBeNull()
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: A })
  })

  // title 交**原文**（ADR-0055 判据住控制器，控制器不碰翻译）：未命名兜底由视图按 t 处理。
  it('选中行标题空串：parentContext.title 仍是原文空串，不替视图兜底', async () => {
    const untitled = { ...A, title: '' }
    const m = mount({ entries: [untitled] })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailWithKids(id)))
    await act(async () => { await m.result.current.select(untitled) })
    await act(async () => { await m.result.current.openChild(KID.id) })

    expect(m.result.current.detailNav.parentContext?.title).toBe('')
  })

  it('清单换版把父行收走：孩子视图清场，parentContext 随之缺席（onOpenChild 回场）', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailWithKids(id)))
    await act(async () => { await m.result.current.select(A) })
    await act(async () => { await m.result.current.openChild(KID.id) })
    m.update({ entries: [] })

    await waitFor(() => { expect(m.result.current.childView).toBeNull() })
    expect(m.result.current.detailNav.parentContext).toBeUndefined()
    expect(typeof m.result.current.detailNav.onOpenChild).toBe('function')
  })
})

describe('面板控制器 · 恢复与确认动作', () => {
  it('restore 失败：原文落在这条的行上，清单照样重读（回滚失败可能留下半套）', async () => {
    const m = mount({ entries: [A, B] })
    await settleMount()
    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(restoreOutcomes(['a'], ['a'], '恢复失败：项目目录不存在')))
    const refreshBefore = m.reload.mock.calls.length

    await act(async () => {
      await m.result.current.restore(A)
    })
    expect(m.deps.applyOutcomes).toHaveBeenCalledWith('restore', ['a'])
    expect(m.result.current.actionFailure).toEqual({ a: '恢复失败：项目目录不存在' })
    expect(m.reload).toHaveBeenCalledTimes(refreshBefore + 1)
  })

  // 与 `confirmApply 顶层失败` 同一条判据：失败只说"这一次调用没办成"，不说"盘上没动"——
  // 写可能已经成了、响应断在路上；逐条失败也可能是组回滚留下的半套，只有重读能定。
  it('restore 顶层失败：原文落在这条的行上，清单照样重读', async () => {
    const m = mount({ entries: [A, B] })
    await settleMount()
    m.deps.applyOutcomes.mockResolvedValueOnce(remoteFail({ code: 'client/unknown', message: '路由自检失败' }))
    const refreshBefore = m.reload.mock.calls.length

    await act(async () => {
      await m.result.current.restore(A)
    })
    expect(m.result.current.actionFailure).toEqual({ a: '路由自检失败' })
    expect(m.reload).toHaveBeenCalledTimes(refreshBefore + 1)
  })

  it('restore 再点一次先清旧失败：成功后就该没有那一行', async () => {
    const m = mount({ entries: [A] })
    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(restoreOutcomes(['a'], ['a'], '第一次失败')))
    await act(async () => {
      await m.result.current.restore(A)
    })
    expect(m.result.current.actionFailure).toEqual({ a: '第一次失败' })

    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(restoreOutcomes(['a'])))
    const refreshBefore = m.reload.mock.calls.length
    await act(async () => {
      await m.result.current.restore(A)
    })
    expect(m.result.current.actionFailure).toEqual({})
    expect(m.reload).toHaveBeenCalledTimes(refreshBefore + 1)
  })

  it('restore 成功丢账本：同一条再被删回来要重读，不摆旧详情', async () => {
    const m = mount({ entries: [A] })
    await act(async () => {
      await m.result.current.select(A)
    })
    expect(m.result.current.detail.kind).toBe('ready')

    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(restoreOutcomes(['a'])))
    await act(async () => {
      await m.result.current.restore(A)
    })

    const fresh = deferred<RemoteOutcome<TrashDetailLike>>()
    m.deps.detail.mockImplementationOnce(() => fresh.promise)
    act(() => {
      void m.result.current.select(A)
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(2)
    expect(m.result.current.detail).toEqual({ kind: 'loading', subject: A })

    await act(async () => {
      fresh.resolve(remoteOk({ ...detailOf('a'), turnCount: 7 }))
    })
    expect(m.result.current.detail).toEqual({
      kind: 'ready',
      subject: A,
      detail: { ...detailOf('a'), turnCount: 7 },
    })
  })

  it('单条恢复后清单重读一次：控制器只交"重读"这个动作，不再把 outcome 交给 query 判重扫', async () => {
    const child = mount({ entries: [CHILD] })
    await settleMount()
    child.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(restoreOutcomes(['child'])))
    const refreshBefore = child.reload.mock.calls.length
    await act(async () => {
      await child.result.current.restore(CHILD)
    })
    expect(child.reload).toHaveBeenCalledTimes(refreshBefore + 1)
    // 孤儿重扫判据（`needsOrphanRescan`）2026-10-27 移出面板：孤儿检查是设置页维护卡的手动动作。
    expect(child.reload.mock.calls.at(-1)).toEqual([])

    const root = mount({ entries: [A] })
    root.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(restoreOutcomes(['a'])))
    await act(async () => {
      await root.result.current.restore(A)
    })
    expect(root.reload.mock.calls.at(-1)).toEqual([])
  })

  it('批量恢复后清单重读一次，同样不把 outcome 交给 query', async () => {
    const withChild = mount({ entries: [A, CHILD] })
    await settleMount()
    withChild.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(restoreOutcomes(['a', 'child'])))
    const refreshBefore = withChild.reload.mock.calls.length
    await act(async () => {
      await withChild.result.current.confirmApply('restore', ['a', 'child'])
    })
    expect(withChild.reload).toHaveBeenCalledTimes(refreshBefore + 1)
    expect(withChild.reload.mock.calls.at(-1)).toEqual([])
  })

  it('面板恢复结算跨槽位：熄灭撤销横幅，并忘掉 main-view 的 closedByUs', async () => {
    const openSession = vi.fn()
    let selected: { sessionId?: string } = { sessionId: 'session-a' }
    bindMainView({
      slots: {} as never,
      get: (name: string) => name === 'uiWorkspace' ? {
        selection: { getSnapshot: () => selected },
        sessions: { list: { getSnapshot: () => ({ byId: { 'session-a': {} } }) } },
        clearMain: () => { selected = {} },
        openSession,
      } : undefined,
    })
    afterDelete(['session-a'])
    publishUndoNotice({ entryId: 'a', title: 'A' })
    const notice = renderHook(() => useUndoNotice())
    const m = mount({ entries: [A] })
    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(restoreOutcomes(['a'])))

    await act(async () => {
      await m.result.current.restore(A)
    })

    expect(notice.result.current).toBeNull()
    afterRestore(['session-a'])
    expect(openSession).not.toHaveBeenCalled()
  })

  it('restore 失败不结算跨槽位：撤销横幅留着，main-view 仍记得自己关过它', async () => {
    const openSession = vi.fn()
    let selected: { sessionId?: string } = { sessionId: 'session-a' }
    bindMainView({
      slots: {} as never,
      get: (name: string) => name === 'uiWorkspace' ? {
        selection: { getSnapshot: () => selected },
        sessions: { list: { getSnapshot: () => ({ byId: { 'session-a': {} } }) } },
        clearMain: () => { selected = {} },
        openSession,
      } : undefined,
    })
    afterDelete(['session-a'])
    publishUndoNotice({ entryId: 'a', title: 'A' })
    const notice = renderHook(() => useUndoNotice())
    const m = mount({ entries: [A] })
    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(restoreOutcomes(['a'], ['a'], '恢复失败')))

    await act(async () => {
      await m.result.current.restore(A)
    })

    expect(m.result.current.actionFailure).toEqual({ a: '恢复失败' })
    // 没落地就不许熄灭指向它的横幅，也不许把 main-view 的记录当成功结算掉。
    expect(notice.result.current).not.toBeNull()
    afterRestore(['session-a'])
    expect(openSession).toHaveBeenCalledWith('session-a')
  })

  it('批量恢复也结算跨槽位：ok 与 already-gone 都熄灭整批撤销横幅', async () => {
    const openSession = vi.fn()
    let selected: { sessionId?: string } = { sessionId: 'session-a' }
    bindMainView({
      slots: {} as never,
      get: (name: string) => name === 'uiWorkspace' ? {
        selection: { getSnapshot: () => selected },
        sessions: { list: { getSnapshot: () => ({ byId: { 'session-a': {}, 'session-b': {} } }) } },
        clearMain: () => { selected = {} },
        openSession,
      } : undefined,
    })
    afterDelete(['session-a'])
    publishUndoBatchNotice({ entryIds: ['a', 'b'], n: 2 })
    const notice = renderHook(() => useUndoNotice())
    const m = mount({ entries: [A, B] })
    // `b` 的 `null` = 已被同批前一条带走（批量幂等 no-op），它同样算落地、同样要熄灭横幅。
    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk([...restoreOutcomes(['a']), ...outcomes('restore', ['b'])]))

    await act(async () => {
      await m.result.current.confirmApply('restore', ['a', 'b'])
    })

    expect(notice.result.current).toBeNull()
    afterRestore(['session-a', 'session-b'])
    expect(openSession).not.toHaveBeenCalled()
  })

  it('purge 结算撤销横幅：永久删除后指向这些条目的横幅熄灭（settlement 的 purge 支）', async () => {
    publishUndoNotice({ entryId: 'a', title: 'A' })
    const notice = renderHook(() => useUndoNotice())
    const m = mount({ entries: [A] })
    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(purgeOutcomes(['a'])))

    await act(async () => {
      await m.result.current.confirmApply('purge', ['a'])
    })

    // 留着就是一条注定失败的「撤销」：这条以前被静默忽略（见 write-seats 的 purge 支）。
    expect(notice.result.current).toBeNull()
  })

  it('purge 结算把附件统计交给 query：成功交摘要那半，顶层失败交 undefined 清旧提示', async () => {
    const m = mount({ entries: [A] })
    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk([
      {
        id: 'a', action: 'purge', ok: true,
        value: { removed: 1, freedBytes: 1, attachments: { removed: 2, freedBytes: 20, failed: 1 } },
      },
    ]))

    await act(async () => {
      await m.result.current.confirmApply('purge', ['a'])
    })
    expect(m.noteAttachmentCleanup).toHaveBeenCalledWith({ removed: 2, freedBytes: 20, failed: 1 })

    // 顶层失败 = 没拿到信封，不能断言这一趟清过附件 ⇒ 交 undefined，旧提示一起收掉。
    m.deps.applyOutcomes.mockResolvedValueOnce(remoteFail({ code: 'client/unknown', message: '路由自检失败' }))
    await act(async () => {
      await m.result.current.confirmApply('purge', ['a'])
    })
    expect(m.noteAttachmentCleanup).toHaveBeenLastCalledWith(undefined)
  })

  it('restore 不碰附件提示：那一趟没有附件读数，旧提示归下一次 purge / 清空', async () => {
    const m = mount({ entries: [A] })
    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(restoreOutcomes(['a'])))

    await act(async () => {
      await m.result.current.confirmApply('restore', ['a'])
    })
    expect(m.noteAttachmentCleanup).not.toHaveBeenCalled()
  })

  it('pending 归控制器：request 构造待确认，setPending 不再出现在 interface', () => {
    const m = mount({ entries: [A, B] })
    act(() => { m.result.current.request({ kind: 'restore', ids: ['b', 'a'] }) })
    expect(m.result.current.pending).toEqual({ kind: 'restore', ids: ['b', 'a'] })
    expect(m.result.current.pendingEntries.map((entry) => entry.id)).toEqual(['b', 'a'])
    // 只有恢复框要摆条目：彻底删除框只念条数/单条自带的那一格。
    act(() => { m.result.current.request({ kind: 'entries', ids: ['a', 'b'] }) })
    expect(m.result.current.pendingEntries).toEqual([])
    expect('setPending' in m.result.current).toBe(false)
    act(() => { m.result.current.cancelPending() })
    expect(m.result.current.pending).toBeNull()
  })

  it('清单 unknown 时收起 pending：看不见的行不许继续确认', () => {
    const m = mount({ entries: [A] })
    act(() => { m.result.current.request({ kind: 'restore', ids: ['a'] }) })
    act(() => {
      m.update({ list: { status: 'unknown', failure: '清单坏了' }, entries: null })
    })
    expect(m.result.current.pending).toBeNull()
  })

  it('清单已经 unknown 时再请求确认也不会留下 pending（状态级判据，不靠迁移那一次）', () => {
    const m = mount({ list: { status: 'unknown', failure: '清单坏了' }, entries: null })
    act(() => { m.result.current.request({ kind: 'restore', ids: ['a'] }) })
    expect(m.result.current.pending).toBeNull()
  })

  it('清单 unknown 但写入在飞：pending 先留着，忙完再收', () => {
    const m = mount({ entries: [A] })
    act(() => { m.result.current.request({ kind: 'restore', ids: ['a'] }) })
    act(() => {
      m.update({ list: { status: 'unknown', failure: '清单坏了' }, entries: null, busy: true })
    })
    expect(m.result.current.pending).not.toBeNull()
    act(() => {
      m.update({ list: { status: 'unknown', failure: '清单坏了' }, entries: null, busy: false })
    })
    expect(m.result.current.pending).toBeNull()
  })

  it('confirmApply 成功：成功条目丢账本、失败留行、pending 收起、清单只重读一次', async () => {
    const m = mount({ entries: [A, B] })
    await act(async () => {
      await m.result.current.select(A)
    })
    act(() => {
      m.result.current.request({ kind: 'entries', ids: ['a', 'b'] })
    })
    expect(m.result.current.pending).toEqual({ kind: 'entries', ids: ['a', 'b'] })

    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(purgeOutcomes(['a', 'b'], ['b'], '第二条删不掉')))
    const refreshBefore = m.reload.mock.calls.length
    await act(async () => {
      await m.result.current.confirmApply('purge', ['a', 'b'])
    })
    expect(m.deps.applyOutcomes).toHaveBeenCalledWith('purge', ['a', 'b'])
    expect(m.result.current.pending).toBeNull()
    expect(m.result.current.actionFailure).toEqual({ b: '第二条删不掉' })
    expect(m.reload).toHaveBeenCalledTimes(refreshBefore + 1)

    // 成功的那条账本已丢：再选它必须重读，否则会摆着已经被删掉的那一世的详情。
    const fresh = deferred<RemoteOutcome<TrashDetailLike>>()
    m.deps.detail.mockImplementationOnce(() => fresh.promise)
    act(() => {
      void m.result.current.select(A)
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(2)
    expect(m.result.current.detail).toEqual({ kind: 'loading', subject: A })
  })

  it('confirmApply 请求里的 id 没回：那条落 missing 原文，不静默', async () => {
    const m = mount({ entries: [A, B] })
    await settleMount()
    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(purgeOutcomes(['a'])))
    const refreshBefore = m.reload.mock.calls.length
    await act(async () => {
      await m.result.current.confirmApply('purge', ['a', 'b'])
    })
    expect(m.result.current.actionFailure).toEqual({ b: '批量通道没回这一条的结果：purge b' })
    expect(m.reload).toHaveBeenCalledTimes(refreshBefore + 1)
  })

  it('confirmApply 顶层失败：每个 id 落同一句原文，pending 收起，清单照样重读', async () => {
    const m = mount({ entries: [A, B] })
    await settleMount()
    act(() => {
      m.result.current.request({ kind: 'entries', ids: ['a', 'b'] })
    })
    m.deps.applyOutcomes.mockResolvedValueOnce(remoteFail({ code: 'client/unknown', message: '路由自检失败' }))
    const refreshBefore = m.reload.mock.calls.length

    await act(async () => {
      await m.result.current.confirmApply('purge', ['a', 'b'])
    })
    expect(m.result.current.actionFailure).toEqual({ a: '路由自检失败', b: '路由自检失败' })
    expect(m.result.current.pending).toBeNull()
    expect(m.reload).toHaveBeenCalledTimes(refreshBefore + 1)
  })

  // 与单条 `restore` 同款：再点一次先清掉这一趟碰到的那几行旧失败，别让上一次原文挂着。
  it('confirmApply 再点一次先清这一趟的旧失败：重试成功就该没有那一行', async () => {
    const m = mount({ entries: [A, B] })
    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(purgeOutcomes(['a', 'b'], ['b'], '第二条删不掉')))
    await act(async () => {
      await m.result.current.confirmApply('purge', ['a', 'b'])
    })
    expect(m.result.current.actionFailure).toEqual({ b: '第二条删不掉' })

    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(purgeOutcomes(['a', 'b'])))
    await act(async () => {
      await m.result.current.confirmApply('purge', ['a', 'b'])
    })
    expect(m.result.current.actionFailure).toEqual({})
  })

  it('失败原文按条目留着：切走再回来还在，别条的成败不串台', async () => {
    const m = mount({ entries: [A, B] })
    m.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(purgeOutcomes(['a', 'b'], ['b'], '第二条删不掉')))
    await act(async () => {
      await m.result.current.confirmApply('purge', ['a', 'b'])
    })

    await act(async () => {
      await m.result.current.select(A)
    })
    expect(m.result.current.actionFailure).toEqual({ b: '第二条删不掉' })
    await act(async () => {
      await m.result.current.select(B)
    })
    expect(m.result.current.actionFailure).toEqual({ b: '第二条删不掉' })
    expect(m.result.current.detail.kind).toBe('ready')
  })

  it('confirmPurge 按条目标：单条 / 多选 / 批量恢复都委托 confirmApply', async () => {
    const m = mount({ entries: [A, B] })
    m.deps.applyOutcomes
      .mockResolvedValueOnce(remoteOk(purgeOutcomes(['a'])))
      .mockResolvedValueOnce(remoteOk(purgeOutcomes(['a', 'b'])))
      .mockResolvedValueOnce(remoteOk(restoreOutcomes(['b'])))

    act(() => {
      m.result.current.request({ kind: 'entry', entry: A })
    })
    await act(async () => {
      await m.result.current.confirmPurge()
    })
    expect(m.deps.applyOutcomes).toHaveBeenLastCalledWith('purge', ['a'])
    expect(m.result.current.pending).toBeNull()

    act(() => {
      m.result.current.request({ kind: 'entries', ids: ['a', 'b'] })
    })
    await act(async () => {
      await m.result.current.confirmPurge()
    })
    expect(m.deps.applyOutcomes).toHaveBeenLastCalledWith('purge', ['a', 'b'])
    expect(m.result.current.pending).toBeNull()

    act(() => {
      m.result.current.request({ kind: 'restore', ids: ['b'] })
    })
    await act(async () => {
      await m.result.current.confirmPurge()
    })
    expect(m.deps.applyOutcomes).toHaveBeenLastCalledWith('restore', ['b'])
    expect(m.result.current.pending).toBeNull()
    expect(m.emptyTrash).not.toHaveBeenCalled()
  })

  it('confirmPurge 清空：走 emptyTrash、不套第二层 around，成功只收框', async () => {
    /** 只数"套了几层闸"：清空自己已经包了同一枚闸，控制器不该再套第二层。 */
    const aroundCalls: Array<() => Promise<unknown>> = []
    const around = async <T,>(task: () => Promise<T>) => {
      aroundCalls.push(task)
      return { kind: 'ran' as const, value: await task() }
    }
    const m = mount({ entries: [A], gate: { busy: false, around } })
    await act(async () => {
      await m.result.current.select(A)
    })
    act(() => {
      m.result.current.request({ kind: 'all', ids: ['a'] })
    })
    const refreshBefore = m.reload.mock.calls.length

    await act(async () => {
      await m.result.current.confirmPurge()
    })
    expect(m.emptyTrash).toHaveBeenCalledTimes(1)
    expect(m.deps.applyOutcomes).not.toHaveBeenCalled()
    // 清空自己已经包了同一枚闸与重读，控制器再套一层会让外层 busy 提前落下。
    expect(aroundCalls).toHaveLength(0)
    expect(m.result.current.pending).toBeNull()
    expect(m.reload).toHaveBeenCalledTimes(refreshBefore)
    // 重读、撤销熄灭与详情账本作废都归 `emptyTrash` 那一趟（它拥有挂载归属）；
    // 控制器只收框——模拟的 emptyTrash 没真的清账本，选中仍命中账本、不重读。
    act(() => {
      void m.result.current.select(A)
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(1)
    expect(m.result.current.detail.kind).toBe('ready')
  })

  it('confirmPurge 清空前按最新清单刷新身份：开框后换版不冒用旧名单', async () => {
    const m = mount({ entries: [A] })
    const run = deferred<GateRun<boolean>>()
    m.emptyTrash.mockReturnValueOnce(run.promise)
    act(() => {
      m.result.current.request({ kind: 'all', ids: ['a'] })
    })
    m.update({ entries: [B] })

    let confirming!: Promise<void>
    act(() => {
      confirming = m.result.current.confirmPurge()
    })
    expect(m.result.current.pending).toEqual({ kind: 'all', ids: ['b'] })
    await act(async () => {
      run.resolve({ kind: 'ran', value: true })
      await confirming
    })
    expect(m.result.current.pending).toBeNull()
  })

  it('confirmPurge 清空失败：pending 照样收起，账本保留', async () => {
    const m = mount({ entries: [A] })
    await act(async () => {
      await m.result.current.select(A)
    })
    m.emptyTrash.mockResolvedValueOnce({ kind: 'ran', value: false })
    act(() => {
      m.result.current.request({ kind: 'all', ids: ['a'] })
    })

    await act(async () => {
      await m.result.current.confirmPurge()
    })
    expect(m.result.current.pending).toBeNull()
    expect(m.result.current.actionFailure).toEqual({})
    // 没清成 ⇒ 那条详情的“仍在盘上”这一事实没变，账本照用。
    act(() => {
      void m.result.current.select(A)
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(1)
    expect(m.result.current.detail.kind).toBe('ready')
  })

  it('confirmPurge 被闸挡回（`blocked` = 这一趟没跑）：框不收、详情账本不丢', async () => {
    const m = mount({ entries: [A] })
    await act(async () => {
      await m.result.current.select(A)
    })
    m.emptyTrash.mockResolvedValueOnce({ kind: 'blocked' })
    act(() => {
      m.result.current.request({ kind: 'all', ids: ['a'] })
    })

    await act(async () => {
      await m.result.current.confirmPurge()
    })
    // 挡回来的那一趟不许冒充"跑过"：收框＝宣布这次点击有结论，而结论要在飞那一趟手里。
    expect(m.result.current.pending).not.toBeNull()
    // 没清成 ⇒ "仍在盘上"这一事实没变，账本照用。
    act(() => {
      void m.result.current.select(A)
    })
    expect(m.deps.detail).toHaveBeenCalledTimes(1)
    expect(m.result.current.detail.kind).toBe('ready')
  })

  it('confirmApply / restore 被闸挡回（`blocked` = 这一趟没跑）：不发 /apply、框不收、行失败不动', async () => {
    // 座位交回 blocked 时，控制器不许把它折成「跑了、没有失败」：那会收框、丢在飞那一趟的结论。
    const blockedGate: BusyGate = { busy: true, around: async () => ({ kind: 'blocked' }) }
    const m = mount({ entries: [A], gate: blockedGate })
    act(() => {
      m.result.current.request({ kind: 'entry', entry: A })
    })

    await act(async () => {
      await m.result.current.confirmPurge()
    })
    expect(m.deps.applyOutcomes).not.toHaveBeenCalled()
    expect(m.result.current.pending).not.toBeNull()
    expect(m.result.current.actionFailure).toEqual({})

    await act(async () => {
      await m.result.current.restore(A)
    })
    expect(m.deps.applyOutcomes).not.toHaveBeenCalled()
    expect(m.result.current.actionFailure).toEqual({})
  })

  it('没有 pending 时 confirmPurge 什么都不做', async () => {
    const m = mount({ entries: [A] })
    await act(async () => {
      await m.result.current.confirmPurge()
    })
    expect(m.deps.applyOutcomes).not.toHaveBeenCalled()
    expect(m.emptyTrash).not.toHaveBeenCalled()
    expect(m.result.current.pending).toBeNull()
  })
})

describe('面板控制器 · 动作期间 busy', () => {
  it('busy 罩到清单重读落地：恢复的闸在 reload 完成前不落', async () => {
    const h = harness()
    const view = renderHook(() => {
      const gate = useBusyGate()
      return useTrashPanelController({ ...h.input({ entries: [A] }), gate })
    })
    await act(async () => {})

    h.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(restoreOutcomes(['a'])))
    const refreshSettles = deferred()
    // 挂载那一拍已经发过一次 reload；这次 `Once` 只罩写后那一趟。
    const reloadBefore = h.reload.mock.calls.length
    h.reload.mockImplementationOnce(() => refreshSettles.promise)

    let task!: Promise<void>
    act(() => {
      task = view.result.current.restore(A)
    })
    await waitFor(() => expect(h.reload).toHaveBeenCalledTimes(reloadBefore + 1))
    expect(view.result.current.busy).toBe(true)

    await act(async () => {
      refreshSettles.resolve()
      await task
    })
    expect(view.result.current.busy).toBe(false)
  })

  it('busy 罩到清单重读落地：批量的闸在 reload 完成前不落', async () => {
    const h = harness()
    const view = renderHook(() => {
      const gate = useBusyGate()
      return useTrashPanelController({ ...h.input({ entries: [A, B] }), gate })
    })
    await act(async () => {})

    h.deps.applyOutcomes.mockResolvedValueOnce(remoteOk(purgeOutcomes(['a', 'b'])))
    const refreshSettles = deferred()
    // 挂载那一拍已经发过一次 reload；这次 `Once` 只罩写后那一趟。
    const reloadBefore = h.reload.mock.calls.length
    h.reload.mockImplementationOnce(() => refreshSettles.promise)

    act(() => {
      view.result.current.request({ kind: 'entries', ids: ['a', 'b'] })
    })
    let task!: Promise<void>
    act(() => {
      task = view.result.current.confirmApply('purge', ['a', 'b'])
    })
    await waitFor(() => expect(h.reload).toHaveBeenCalledTimes(reloadBefore + 1))
    expect(view.result.current.busy).toBe(true)
    expect(view.result.current.pending).toBeNull()

    await act(async () => {
      refreshSettles.resolve()
      await task
    })
    expect(view.result.current.busy).toBe(false)
  })
})

describe('面板控制器 · 失效通告', () => {
  it('挂载与失效通告各戳一次清单重读：单一方法名 reload（首拍与后续是同一个动作）', async () => {
    const m = mount({ entries: [A] })
    await act(async () => {
      await m.result.current.select(A)
    })
    expect(m.reload).toHaveBeenCalledTimes(1)

    act(() => {
      invalidateTrash()
    })
    await waitFor(() => expect(m.reload).toHaveBeenCalledTimes(2))
    expect(m.result.current.selectedId).toBe('a')
    expect(m.result.current.detail.kind).toBe('ready')
    expect(m.deps.detail).toHaveBeenCalledTimes(1)
  })


  it('回收站档不活动时失效通告不重读；切回活动恰好一次', async () => {
    const m = mount({ entries: [A] })
    await act(async () => { await m.result.current.select(A) })
    expect(m.reload).toHaveBeenCalledTimes(1)

    m.update({ entries: [A], active: false })
    act(() => { invalidateTrash() })
    await act(async () => { await Promise.resolve() })
    expect(m.reload).toHaveBeenCalledTimes(1)

    m.update({ entries: [A], active: true })
    await waitFor(() => { expect(m.reload).toHaveBeenCalledTimes(2) })
  })

  it('query 回调每渲染换新身份也不重发取数，且失效时读最新那一份', async () => {
    // 模拟调用方逐渲染传新字面量（issue #8 第 3 条的环）：回调身份与闭包都按代次换新。
    // 只断言"没重发"不够——若 ref 冻在初代，失效时仍会调用旧闭包；按代次记录才钉得住 freshness。
    const calls = vi.fn<(generation: number) => void>((): void => {})
    const deps = createFakeRemote({
      detail: vi.fn(async (id: string) => remoteOk(detailOf(id))),
      applyOutcomes: vi.fn(async () => remoteOk([] as ApplyOutcome[])),
    })
    let generation = 0
    const input = (): TrashPanelControllerInput => {
      const current = generation++
      return {
        deps,
        gate: openGate,
        query: {
          list: { status: 'ready', rows: [A] },
          reload: async () => { calls(current) },
          emptyTrash: async () => ({ kind: 'ran', value: true }),
          noteAttachmentCleanup: () => {},
        },
        ordered: [A],
        canAutoSelect: false,
        active: true,
      }
    }
    const view = renderHook((p: TrashPanelControllerInput) => useTrashPanelController(p), { initialProps: input() })
    view.rerender(input())
    view.rerender(input())
    view.rerender(input())
    await act(async () => {
      for (let i = 0; i < 4; i++) await Promise.resolve()
    })
    // 挂载读经生命周期排到微任务：落地时取的是**最新**那份回调（第 4 次渲染的 3），不是首渲染的 0。
    expect(calls.mock.calls).toEqual([[3]])

    act(() => {
      invalidateTrash()
    })
    await waitFor(() => expect(calls).toHaveBeenLastCalledWith(3))
    expect(calls.mock.calls).toEqual([[3], [3]])
  })
})
