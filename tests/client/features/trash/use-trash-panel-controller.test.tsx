// 控制选中、下钻和详情请求的到达次序。写入行为由完整面板场景覆盖。
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { RemoteOutcome, TrashDetailLike, TrashEntryLike } from '../../../../src/client/api/remote.js'
import type { TrashDetailBlockWire, TrashEntryWire } from '../../../../src/shared/wire.js'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import { invalidateTrash } from '../../../../src/client/state/trash-store.js'
import type { BusyGate } from '../../../../src/client/features/write/busy-gate.js'
import {
  useTrashPanelController,
  type TrashPanelControllerInput,
} from '../../../../src/client/features/trash/use-trash-panel-controller.js'
import type { TrashListState } from '../../../../src/client/features/trash/use-trash-query.js'
import { createFakeRemote, remoteFail, remoteOk } from '../../support/fake-remote.js'
import { trashRow } from '../../support/fixtures.js'

const A: TrashEntryLike = trashRow()

const B: TrashEntryLike = {
  ...A,
  id: 'b',
  sessionId: 'session-b',
  deletedAt: 2,
  title: 'B',
}

const userBlock = (text: string, id = text): TrashDetailBlockWire => ({
  kind: 'user',
  id,
  time: 0,
  text,
  truncated: false,
  attachments: [],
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
  id: 'kid',
  sessionId: 'session-kid',
  projectDir: '--p--',
  workspaceId: 'ws',
  wasArchived: false,
  deletedAt: 4,
  title: 'Kid',
  sizeBytes: 5,
  parentEntryId: 'a',
}

function detailWithKids(id: string): TrashDetailLike {
  return { ...detailOf(id), ...(id === 'a' ? { subagents: [KID] } : {}) }
}

/** 一段可以手动决定何时落地的 promise（测 loading 与到达顺序用）。 */
function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((inResolve) => {
    resolve = inResolve
  })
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
}

function harness() {
  // 用例直接操纵它的 mock（`mockImplementationOnce` 等）；控制器只认这一面通道。
  const deps = createFakeRemote({
    detail: vi.fn(async (id: string) => remoteOk(detailOf(id))),
  })
  const reload = vi.fn(async (): Promise<void> => {})
  const input = (over: Over = {}): TrashPanelControllerInput => ({
    deps,
    gate: openGate,
    query: {
      list:
        over.list ??
        (over.entries === null || over.entries === undefined
          ? { status: 'loading' as const }
          : { status: 'ready' as const, rows: over.entries, revision: 'r'.repeat(43) }),
      reload,
      emptyTrash: async () => ({ kind: 'ran', value: true }),
      refreshAfterWrite: reload,
    },
    ordered: over.ordered ?? [],
    canAutoSelect: over.canAutoSelect ?? false,
    ...(over.readOnPick === undefined ? {} : { readOnPick: over.readOnPick }),
    active: over.active ?? true,
  })
  return { deps, reload, input }
}

function mount(over: Over = {}) {
  const h = harness()
  const view = renderHook((props: TrashPanelControllerInput) => useTrashPanelController(props), {
    initialProps: h.input(over),
  })
  const update = (next: Over): void => {
    view.rerender(h.input(next))
  }
  return { ...h, ...view, update }
}

describe('面板控制器 · 选中与详情账本', () => {
  it('未命中账本：先 loading，读到后 ready，按条目 id 读一次', async () => {
    const detailA = detailOf('a')
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    const m = mount({ entries: [A, B] })
    m.deps.detail.mockImplementationOnce(() => pending.promise)

    act(() => {
      void m.result.current.select(A)
    })
    expect(m.deps.detail).toHaveBeenCalledWith('a', undefined, expect.anything())
    expect(m.result.current.selectedId).toBe('a')
    expect(m.result.current.selected).toEqual(A)
    expect(m.result.current.detail).toEqual({ kind: 'loading', subject: A })

    await act(async () => {
      pending.resolve(remoteOk(detailA))
    })
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: A, detail: detailA })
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

  it('读失败：原文进 failed；失败不记账，切走再回来会重读', async () => {
    const m = mount({ entries: [A, B] })
    m.deps.detail.mockResolvedValueOnce(
      remoteFail({ code: 'client/unknown', message: '读会话日志失败：第 2 帧解压失败' }),
    )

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
})

describe('面板控制器 · 首帧快照与预取', () => {
  it('挂载时从快照恢复选中与详情：首帧就是 ready，不读第二次', () => {
    getDefaultClientScene().snapshot.reloadSucceeded([A, B])
    getDefaultClientScene().snapshot.noteSelection('b')
    getDefaultClientScene().snapshot.writeDetail('b', detailOf('b'))
    const m = mount({ entries: [A, B] })
    expect(m.result.current.selectedId).toBe('b')
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: { id: 'b' } })
    expect(m.deps.detail).not.toHaveBeenCalled()
  })
})

describe('面板控制器 · 详情保持', () => {
  it('换到没读过的条目：保持上一条顶层详情，新的到了整帧换掉', async () => {
    const m = mount({ entries: [A, B] })
    await act(async () => {
      await m.result.current.select(A)
    })
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    m.deps.detail.mockImplementationOnce(() => pending.promise)
    act(() => {
      void m.result.current.select(B)
    })
    expect(m.result.current.detail).toMatchObject({ kind: 'holding', subject: { id: 'a' } })

    await act(async () => {
      pending.resolve(remoteOk(detailOf('b')))
    })
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: { id: 'b' } })
  })
})

describe('面板控制器 · 详情分页', () => {
  it('loadOlder：按账本里的 olderCursor 读更早一页，拼到前面、更新游标并写回快照', async () => {
    getDefaultClientScene().snapshot.reloadSucceeded([A])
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

    expect(m.deps.detail).toHaveBeenLastCalledWith('a', 10, expect.anything())
    expect(m.result.current.detail).toEqual({
      kind: 'ready',
      subject: A,
      detail: { ...tail, blocks: [userBlock('早', '0'), userBlock('尾', '10')], olderCursor: null },
    })
    // 合并后的更早页也要写回首帧快照：面板重挂后不能丢页。
    expect(getDefaultClientScene().snapshot.read()?.details.get('a')).toEqual({
      ...tail,
      blocks: [userBlock('早', '0'), userBlock('尾', '10')],
      olderCursor: null,
    })
  })

  // 渲染位只有一个槽：A 的分页在飞、B 又占过这个槽之后切回 A，A 点「加载更早」曾静默无动作
  // （当时 `begin` 判重放在 `show` 之前，界面看不出这一条其实已经在读）。点一下必须回到加载态，且仍不重发。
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
})

describe('面板控制器 · 自动选中', () => {
  it('canAutoSelect 且还没有选中：读 ordered 的第一条', async () => {
    const m = mount({ entries: [A, B], ordered: [A, B], canAutoSelect: true })
    await waitFor(() => expect(m.result.current.detail.kind).toBe('ready'))
    expect(m.deps.detail).toHaveBeenCalledWith('a', undefined, expect.anything())
    expect(m.result.current.selectedId).toBe('a')
  })
})

describe('面板控制器 · 窄档方向键不读详情', () => {
  // 窄档详情栏不在眼前：方向键只移选中。此前 `select` 无论 drill 都 pick→ensureDetail，
  // 每按一次 ↓ 就多一条立即的 `/detail`（十行清单划一遍 = 十条）。真机上焦点停留 ≥150ms 仍会
  // 预取热身是另一条口径——这里钉的只是「选中这一条路不读」。
  it('readOnPick=false（窄档）：无 drill 的选中只移选中、不调 /detail；下钻才读', async () => {
    const m = mount({ entries: [A, B], ordered: [A, B], readOnPick: false })

    await act(async () => {
      await m.result.current.select(A)
    })
    expect(m.result.current.selectedId).toBe('a')
    expect(m.result.current.drilled).toBe(false)
    expect(m.deps.detail).not.toHaveBeenCalled()

    await act(async () => {
      await m.result.current.select(B)
    })
    expect(m.result.current.selectedId).toBe('b')
    expect(m.deps.detail).not.toHaveBeenCalled()

    // 下钻是显式读：Enter / 点行那一下照常读详情。
    await act(async () => {
      await m.result.current.select(B, { drill: true })
    })
    expect(m.result.current.drilled).toBe(true)
    expect(m.deps.detail).toHaveBeenCalledTimes(1)
    expect(m.deps.detail).toHaveBeenCalledWith('b', undefined, expect.anything())
  })
})

describe('面板控制器 · 孩子视图', () => {
  it('openChild：详情切到孩子，selectedId 与清单选中不动', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailWithKids(id)))
    await act(async () => {
      await m.result.current.select(A)
    })
    await act(async () => {
      await m.result.current.openChild(KID.id)
    })
    expect(m.result.current.selectedId).toBe('a')
    expect(m.result.current.childView).toEqual(KID)
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: KID })
    expect(m.deps.detail).toHaveBeenCalledWith('kid', undefined, expect.anything())
  })

  it('搜索打开摘要外的子会话，父组换代后同名子会话读到新正文', async () => {
    const { snapshot } = getDefaultClientScene()
    snapshot.reloadSucceeded([A])
    const m = mount({ entries: [A] })
    m.deps.entry.mockResolvedValue(remoteOk(KID))
    let text = '旧正文'
    m.deps.detail.mockImplementation(async (id) => remoteOk({ ...detailOf(id), blocks: [userBlock(text)] }))
    await act(async () => {
      await m.result.current.select(A)
    })
    await act(async () => {
      await m.result.current.openChild(KID.id)
    })
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: KID, detail: { blocks: [{ text }] } })
    const fresh = { ...A, purgeRevision: 'n'.repeat(43) }
    text = '新正文'
    act(() => {
      snapshot.reloadSucceeded([fresh])
      m.update({ entries: [fresh] })
    })
    await waitFor(() => expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: fresh }))
    await act(async () => {
      await m.result.current.openChild(KID.id)
    })
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: KID, detail: { blocks: [{ text }] } })
  })

  it('openChild：清册回包晚到但选中已换行 ⇒ blocked，不切孩子视图', async () => {
    const m = mount({ entries: [A, B] })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailOf(id)))
    const pending = deferred<RemoteOutcome<TrashEntryWire>>()
    m.deps.entry.mockReturnValueOnce(pending.promise)
    await act(async () => {
      await m.result.current.select(A)
    })
    let running: Promise<unknown> | undefined
    act(() => {
      running = m.result.current.openChild(KID.id)
    })
    await waitFor(() => {
      expect(m.deps.entry).toHaveBeenCalledWith(KID.id)
    })
    await act(async () => {
      await m.result.current.select(B)
    })
    pending.resolve(remoteOk(KID))
    await act(async () => {
      await expect(running).resolves.toEqual({ kind: 'blocked' })
    })
    expect(m.result.current.childView).toBeNull()
  })

  it('openChild：清册里没有这一条回 missing，读清册失败回 failed（不冒充「不存在」）', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailOf(id)))
    await act(async () => {
      await m.result.current.select(A)
    })
    await expect(m.result.current.openChild(KID.id)).resolves.toEqual({ kind: 'missing' })
    expect(m.result.current.childView).toBeNull()

    m.deps.entry.mockResolvedValueOnce(remoteFail({ code: 'sessiondelete/io', message: '清册暂时读不出' }))
    await expect(m.result.current.openChild(KID.id)).resolves.toEqual({
      kind: 'failed',
      message: '清册暂时读不出',
    })
    expect(m.result.current.childView).toBeNull()
  })

  // 「看不见≠没有」落到孩子视图这一侧：清场只跟着**选中父行真的没了**这一条判据。
  // 清单读不到那一拍控制器不动 childView 与选中（那一拍界面按「清单为空或失败时不分栏」整栏退场，
  // 主体是谁这件事得留到重读回来），否则一次读失败就把用户正在核对的那个孩子冲掉。

  it('back() 先收孩子视图（仍下钻），再按一次才退出下钻', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailWithKids(id)))
    await act(async () => {
      await m.result.current.select(A, { drill: true })
    })
    await act(async () => {
      await m.result.current.openChild(KID.id)
    })
    act(() => {
      m.result.current.back()
    })
    expect(m.result.current.childView).toBeNull()
    expect(m.result.current.drilled).toBe(true)
    act(() => {
      m.result.current.back()
    })
    expect(m.result.current.drilled).toBe(false)
  })
})

// 单级判据（入口只在主体是清单选中那条时交出）的唯一实现住在控制器的 `detailNav`：
// 面板只转交，不再自己拼这两个派生块——判据有第二个家，视图与测试就得各自复述一遍语义。
describe('面板控制器 · detailNav（单级判据一个家）', () => {
  it('openChild 之后：onOpenChild 缺席；parentContext.onBack 收孩子回父详情，title 是选中行标题原文', async () => {
    const m = mount({ entries: [A] })
    m.deps.detail.mockImplementation(async (id: string) => remoteOk(detailWithKids(id)))
    await act(async () => {
      await m.result.current.select(A)
    })
    await act(async () => {
      await m.result.current.openChild(KID.id)
    })

    expect(m.result.current.detailNav.onOpenChild).toBeUndefined()
    expect(m.result.current.detailNav.parentContext?.title).toBe('A')
    act(() => {
      m.result.current.detailNav.parentContext?.onBack()
    })
    expect(m.result.current.childView).toBeNull()
    expect(m.result.current.detail).toMatchObject({ kind: 'ready', subject: A })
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
})
