/**
 * `useTrashDetailReader` —— 详情读路 module 自己的 interface。
 *
 * 这一份直接打 module（不经过控制器），钉的是它从控制器收过来的承重判据：
 * 账本命中不重读、失败不记账且重试会重读、保持（holding）只在顶层且上一条仍可见时成立（两个反例）、
 * 更早一页的合并/晚到丢弃/失败只坏分页。机制层的在飞去重与 holding 正例钉在
 * `use-detail-reader.test.tsx`（薄实例不重复钉）。
 */
import { createElement, type ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { RemoteOutcome, TrashDetailLike } from '../../../../src/client/api/remote.js'
import type { TrashDetailBlockWire, TrashEntryWire } from '../../../../src/shared/wire.js'
import { createClientScene, getDefaultClientScene } from '../../../../src/client/scene.js'
import { ClientSceneProvider } from '../../../../src/client/state/scene-context.js'
import {
  useTrashDetailReader,
  type TrashDetailReaderInput,
} from '../../../../src/client/features/detail/use-trash-detail-reader.js'
import { createFakeRemote, remoteFail, remoteOk, type FakeRemote } from '../../support/fake-remote.js'

const entry = (id: string): TrashEntryWire => ({
  id,
  sessionId: `session-${id}`,
  projectDir: '--p--',
  workspaceId: 'ws',
  wasArchived: false,
  deletedAt: 1,
  title: id,
  sizeBytes: 1,
})

const detailOf = (id: string, over: Partial<TrashDetailLike> = {}): TrashDetailLike => ({
  entryId: id,
  cwd: 'C:/p',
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

const block = (id: string, text: string): TrashDetailBlockWire => ({
  kind: 'user',
  id,
  time: 0,
  text,
  truncated: false,
  attachments: [],
})

const A = entry('a')
const B = entry('b')

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

interface MountOptions {
  subject?: TrashEntryWire | null
  topLevel?: boolean
  present?: (entryId: string) => boolean
  detail?: FakeRemote['detail']
}

function mount(options: MountOptions = {}) {
  const detail = options.detail ?? vi.fn(async (id: string) => remoteOk(detailOf(id)))
  const deps = createFakeRemote({ detail })
  const initialProps: TrashDetailReaderInput = {
    deps,
    subject: options.subject ?? null,
    topLevel: options.topLevel ?? true,
    present: options.present ?? (() => true),
  }
  const view = renderHook((props: TrashDetailReaderInput) => useTrashDetailReader(props), { initialProps })
  return { detail, deps, ...view }
}

describe('详情读路 · 账本与在飞', () => {
  it('命中账本不重读；未命中才读一次，成功后写账本', async () => {
    getDefaultClientScene().snapshot.writeDetail('a', detailOf('a'))
    const m = mount({ subject: A })
    await act(async () => {
      await m.result.current.ensure('a')
    })
    expect(m.detail).not.toHaveBeenCalled()
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: A, detail: detailOf('a') })

    const m2 = mount({ subject: B })
    await act(async () => {
      await m2.result.current.ensure('b')
    })
    expect(m2.detail).toHaveBeenCalledWith('b', undefined, expect.anything())
    expect(getDefaultClientScene().snapshot.readDetail('b')?.entryId).toBe('b')
    expect(m2.result.current.detail.kind).toBe('ready')
  })

  it('失败不记账本；重试会重读', async () => {
    const detail = vi
      .fn()
      .mockResolvedValueOnce(remoteFail({ code: 'client/unknown', message: '读不出来' }))
      .mockResolvedValueOnce(remoteOk(detailOf('a')))
    const m = mount({ subject: A, detail })
    await act(async () => {
      await m.result.current.ensure('a')
    })
    expect(m.result.current.detail).toEqual({ kind: 'failed', subject: A, message: '读不出来' })
    expect(getDefaultClientScene().snapshot.readDetail('a')).toBeUndefined()

    await act(async () => {
      m.result.current.retry()
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(detail).toHaveBeenCalledTimes(2)
    expect(m.result.current.detail.kind).toBe('ready')
  })

  it('prefetch 只热身：不把当前详情顶成 loading，之后选中它不再重读', async () => {
    getDefaultClientScene().snapshot.writeDetail('a', detailOf('a'))
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    const detail = vi.fn(async (id: string) => (id === 'b' ? pending.promise : remoteOk(detailOf(id))))
    const m = mount({ subject: A, detail })
    expect(m.result.current.detail.kind).toBe('ready')

    act(() => {
      m.result.current.prefetch('b')
    })
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: A, detail: detailOf('a') })
    await act(async () => {
      pending.resolve(remoteOk(detailOf('b')))
    })
    await act(async () => {
      await Promise.resolve()
    })

    m.rerender({ deps: m.deps, subject: B, topLevel: true, present: () => true })
    await act(async () => {
      await m.result.current.ensure('b')
    })
    expect(detail).toHaveBeenCalledTimes(1)
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: B, detail: detailOf('b') })
  })

  it('prefetch 成功不清掉已上屏的失败块；换成正文要等显式重试', async () => {
    const detail = vi
      .fn()
      .mockResolvedValueOnce(remoteFail({ code: 'client/unknown', message: '读不出来' }))
      .mockResolvedValueOnce(remoteOk(detailOf('a')))
    const m = mount({ subject: A, detail })
    await act(async () => {
      await m.result.current.ensure('a')
    })
    expect(m.result.current.detail).toEqual({ kind: 'failed', subject: A, message: '读不出来' })

    await act(async () => {
      m.result.current.prefetch('a')
    })
    await act(async () => {
      await Promise.resolve()
    })
    // 账本热了，但失败是用户已经看见的结论：预取不许替用户把它换成正文。
    expect(getDefaultClientScene().snapshot.readDetail('a')?.entryId).toBe('a')
    expect(m.result.current.detail).toEqual({ kind: 'failed', subject: A, message: '读不出来' })

    await act(async () => {
      m.result.current.retry()
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: A, detail: detailOf('a') })
    expect(detail).toHaveBeenCalledTimes(2)
  })

  it('prefetch 失败不记账、也不把当前主体按成 failed', async () => {
    getDefaultClientScene().snapshot.writeDetail('a', detailOf('a'))
    const detail = vi.fn(async () => remoteFail({ code: 'client/unknown', message: 'b 读不出来' }))
    const m = mount({ subject: A, detail })
    await act(async () => {
      m.result.current.prefetch('b')
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(getDefaultClientScene().snapshot.readDetail('b')).toBeUndefined()
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: A, detail: detailOf('a') })
  })

  it('预取在飞时点中它：预取那次请求的失败落该条自己的失败块，不卡成永久 loading', async () => {
    // 点击常落在预取的 150ms 之后、读数回来之前：选中借的是预取那一次请求（在飞去重不发第二条），
    // 预取的失败就是选中的失败。再按 quiet 哑掉，这一条就只剩一个没有在飞、没有失败块、账本也没
    // 命中的 loading，没有任何东西再来推它。
    getDefaultClientScene().snapshot.writeDetail('a', detailOf('a'))
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    const detail = vi.fn(async (id: string) => (id === 'b' ? pending.promise : remoteOk(detailOf(id))))
    const m = mount({ subject: A, detail })
    act(() => {
      m.result.current.prefetch('b')
    })
    m.rerender({ deps: m.deps, subject: B, topLevel: true, present: () => true })
    await act(async () => {
      await m.result.current.ensure('b')
    })
    expect(detail).toHaveBeenCalledTimes(1)

    await act(async () => {
      pending.resolve(remoteFail({ code: 'client/unknown', message: '读不出来' }))
      await Promise.resolve()
    })
    expect(m.result.current.detail).toEqual({ kind: 'failed', subject: B, message: '读不出来' })
    expect(getDefaultClientScene().snapshot.readDetail('b')).toBeUndefined()
  })

  it('卸载后晚到的详情读数不落账本', async () => {
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    const detail = vi.fn(async () => pending.promise)
    const m = mount({ subject: A, detail })
    act(() => {
      void m.result.current.ensure('a')
    })
    m.unmount()
    await act(async () => {
      pending.resolve(remoteOk(detailOf('a')))
      await Promise.resolve()
    })
    expect(getDefaultClientScene().snapshot.readDetail('a')).toBeUndefined()
  })

  it('卸载后晚到的失败不碰账本：新挂载刚写下的那条还在', async () => {
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    const detail = vi.fn(async () => pending.promise)
    const m = mount({ subject: A, detail })
    act(() => {
      void m.result.current.ensure('a')
    })
    m.unmount()
    // 新挂载（或清单对账）在这期间写下的同一条：旧挂载晚到的失败不许把它 forget 掉。
    getDefaultClientScene().snapshot.writeDetail('a', detailOf('a'))
    await act(async () => {
      pending.resolve(remoteFail({ code: 'client/unknown', message: '读不出来' }))
      await Promise.resolve()
    })
    expect(getDefaultClientScene().snapshot.readDetail('a')?.entryId).toBe('a')
  })

  it('当前主体被账本淘汰（64 条上限）后自己补读，不留在没有在飞的骨架', async () => {
    // 账本按「最近写入」淘汰，意图预取与孩子详情都在写：选中那一条若不再有写入就会被挤出去。
    // 那一拍 memo 只能落 loading 兜底、而没有一次读在飞——详情块的 loading 面没有重试键，
    // 不补这一次，骨架会一直挂着，直到读者再点一次这一行。
    const detail = vi.fn(async (id: string) => remoteOk(detailOf(id)))
    const m = mount({ subject: A, detail })
    await act(async () => {
      await m.result.current.ensure('a')
    })
    expect(m.result.current.detail.kind).toBe('ready')

    for (let i = 0; i < 70; i += 1)
      getDefaultClientScene().snapshot.writeDetail(`h${String(i)}`, detailOf(`h${String(i)}`))
    expect(getDefaultClientScene().snapshot.readDetail('a')).toBeUndefined()

    // 账本是模块级 Map，让 memo 重算一次（真实路径上由另一次读数落地的版本信号 / 清单换版触发）。
    m.rerender({ deps: m.deps, subject: A, topLevel: true, present: () => true })
    await act(async () => {
      await Promise.resolve()
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(m.result.current.detail.kind).toBe('ready')
    expect(detail).toHaveBeenCalledTimes(2)
  })
})

describe('详情读路 · 保持（holding）', () => {
  it('上一条已不在清单里 ⇒ 不 holding，走 loading', () => {
    getDefaultClientScene().snapshot.writeDetail('a', detailOf('a'))
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    const detail = vi.fn(async () => pending.promise)
    const m = mount({ subject: A, detail })
    m.rerender({ deps: m.deps, subject: B, topLevel: true, present: () => false })
    act(() => {
      void m.result.current.ensure('b')
    })
    expect(m.result.current.detail).toEqual({ kind: 'loading', subject: B })
  })

  it('孩子视图（topLevel=false）不 holding', () => {
    getDefaultClientScene().snapshot.writeDetail('a', detailOf('a'))
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    const detail = vi.fn(async () => pending.promise)
    const m = mount({ subject: A, detail })
    m.rerender({ deps: m.deps, subject: B, topLevel: false, present: () => true })
    act(() => {
      void m.result.current.ensure('b')
    })
    expect(m.result.current.detail).toEqual({ kind: 'loading', subject: B })
  })
})

describe('详情读路 · 更早一页', () => {
  const tail = detailOf('a', { blocks: [block('10', '尾')], olderCursor: 10 })

  it('按账本游标读，拼到前面、更新游标并写回账本', async () => {
    getDefaultClientScene().snapshot.writeDetail('a', tail)
    const page = detailOf('a', { blocks: [block('0', '早')], olderCursor: null })
    const detail = vi.fn(async () => remoteOk(page))
    const m = mount({ subject: A, detail })
    await act(async () => {
      await m.result.current.loadOlder()
    })
    expect(detail).toHaveBeenCalledWith('a', 10, expect.anything())
    expect(m.result.current.detail).toEqual({
      kind: 'ready',
      subject: A,
      detail: { ...tail, blocks: [block('0', '早'), block('10', '尾')], olderCursor: null },
    })
    expect(getDefaultClientScene().snapshot.readDetail('a')?.olderCursor).toBeNull()
  })

  it('在飞时 loadingOlder 为真，重复调用不重复读', async () => {
    getDefaultClientScene().snapshot.writeDetail('a', tail)
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    const detail = vi.fn(async () => pending.promise)
    const m = mount({ subject: A, detail })
    act(() => {
      void m.result.current.loadOlder()
    })
    act(() => {
      void m.result.current.loadOlder()
    })
    expect(detail).toHaveBeenCalledTimes(1)
    expect(m.result.current.loadingOlder).toBe(true)

    await act(async () => {
      pending.resolve(remoteOk(detailOf('a')))
    })
    expect(m.result.current.loadingOlder).toBe(false)
  })

  it('晚到的页不落屏：主体已经切走', async () => {
    getDefaultClientScene().snapshot.writeDetail('a', tail)
    getDefaultClientScene().snapshot.writeDetail('b', detailOf('b'))
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    const detail = vi.fn(async () => pending.promise)
    const m = mount({ subject: A, detail })
    act(() => {
      void m.result.current.loadOlder()
    })
    m.rerender({ deps: m.deps, subject: B, topLevel: true, present: () => true })
    await act(async () => {
      pending.resolve(remoteOk(detailOf('a', { blocks: [block('0', '早')] })))
    })
    expect(getDefaultClientScene().snapshot.readDetail('a')).toBe(tail)
    expect(m.result.current.olderFailure).toBeNull()
  })

  it('失败只坏分页：正文仍是 ready，原文单独一格；reset 收掉', async () => {
    getDefaultClientScene().snapshot.writeDetail('a', tail)
    const detail = vi.fn(async () => remoteFail({ code: 'client/unknown', message: '读不出更早的页' }))
    const m = mount({ subject: A, detail })
    await act(async () => {
      await m.result.current.loadOlder()
    })
    expect(m.result.current.detail).toEqual({ kind: 'ready', subject: A, detail: tail })
    expect(m.result.current.olderFailure).toBe('读不出更早的页')

    act(() => {
      m.result.current.clearOlderFailure()
    })
    expect(m.result.current.olderFailure).toBeNull()
  })

  it('reset 收掉分页现场；不会把已合并的正文打回 loading', async () => {
    getDefaultClientScene().snapshot.writeDetail('a', tail)
    const detail = vi.fn(async () => remoteFail({ code: 'client/unknown', message: '读不出' }))
    const m = mount({ subject: A, detail })
    await act(async () => {
      await m.result.current.loadOlder()
    })
    expect(m.result.current.olderFailure).not.toBeNull()

    act(() => {
      m.result.current.reset('a')
    })
    expect(m.result.current.olderFailure).toBeNull()
    expect(m.result.current.detail.kind).toBe('ready')
  })

  // 选中行被清单收走时（彻底删除 / 恢复成功 / 别处动过），控制器先 `rowGone` 再
  // `reset(entryId)`；这一条在飞的 `/detail` 若晚到成功，不许把它重新写回模块级账本
  // （账本跨挂载存活，孩子详情还不随清单修剪）。
  it('reset 作废这一条在飞的读数：晚到的成功不写回账本', async () => {
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    const detail = vi.fn(async () => pending.promise)
    const m = mount({ subject: A, detail })
    let read!: Promise<void>
    act(() => {
      read = m.result.current.ensure('a')
    })
    act(() => {
      m.result.current.reset('a')
    })
    // 控制器的顺序：清单把选中行收走 ⇒ 这一帧主体已经没了（不会再触发自动补读）。
    m.rerender({ deps: m.deps, subject: null, topLevel: true, present: () => true })
    await act(async () => {
      pending.resolve(remoteOk(detailOf('a')))
      await read
    })
    expect(getDefaultClientScene().snapshot.readDetail('a')).toBeUndefined()
  })

  // 行被清单收走时，150ms 的预取计时器可能正好还没落地：一次迟到的意图不许把 `reset` 的作废
  // 撤销掉（它没有发起新读数——同一条仍在飞），否则晚到的成功又把该条写回模块级账本。
  it('reset 之后迟到的预取不撤销作废：同一条在飞时晚到的成功仍不写账本', async () => {
    const pending = deferred<RemoteOutcome<TrashDetailLike>>()
    const detail = vi.fn(async () => pending.promise)
    const m = mount({ subject: A, detail })
    let read!: Promise<void>
    act(() => {
      read = m.result.current.ensure('a')
    })
    act(() => {
      m.result.current.reset('a')
    })
    act(() => {
      m.result.current.prefetch('a')
    })
    m.rerender({ deps: m.deps, subject: null, topLevel: true, present: () => true })
    await act(async () => {
      pending.resolve(remoteOk(detailOf('a')))
      await read
    })
    expect(detail).toHaveBeenCalledTimes(1)
    expect(getDefaultClientScene().snapshot.readDetail('a')).toBeUndefined()
  })

  it('挂载在自定义 ClientSceneProvider 下时只读写该场景的快照账本，不串默认场景（ADR-0067）', async () => {
    const customScene = createClientScene()
    customScene.snapshot.writeDetail('a', detailOf('a', { logTitle: 'from-custom-scene' }))
    const detail = vi.fn(async (id: string) => remoteOk(detailOf(id, { logTitle: 'from-remote' })))
    const deps = createFakeRemote({ detail })
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(ClientSceneProvider, { scene: customScene }, children)

    const { result } = renderHook(
      () => useTrashDetailReader({ deps, subject: A, topLevel: true, present: () => true }),
      { wrapper },
    )

    expect(result.current.detail).toMatchObject({ kind: 'ready', detail: { logTitle: 'from-custom-scene' } })
    expect(detail).not.toHaveBeenCalled()
    expect(getDefaultClientScene().snapshot.readDetail('a')).toBeUndefined()

    await act(async () => {
      await result.current.ensure('b')
    })
    expect(customScene.snapshot.readDetail('b')?.logTitle).toBe('from-remote')
    expect(getDefaultClientScene().snapshot.readDetail('b')).toBeUndefined()
  })
})
