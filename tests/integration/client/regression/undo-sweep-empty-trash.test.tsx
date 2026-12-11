/**
 * 撤销提示回归。事故 2026-11-09（v0.8.0）：清空回收站成功后按「当前横幅」熄灭提示，把清空期间
 * 新删除发布的那条也误熄了。判据：只熄灭发起时在场名单命中的横幅，期间新发布的必须留下。
 */
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useTrashQuery } from '../../../../src/client/features/trash/use-trash-query.js'
import type { BusyGate } from '../../../../src/client/features/write/busy-gate.js'
import { zhTranslate } from '../../../../src/client/lib/copy.js'
import type { RemoteOutcome, TrashEntryLike } from '../../../../src/client/api/remote.js'
import { emptiedTrash } from '../../../../src/client/state/trash-snapshot.js'
import {
  clearUndoFailure,
  clearUndoNotice,
  publishUndoBatchNotice,
  useUndoNotice,
} from '../../../../src/client/state/undo-notices.js'
import type { PurgeStatsWire } from '../../../../src/shared/wire.js'
import { createFakeRemote, remoteOk } from '../../../client/support/fake-remote.js'

const rows: TrashEntryLike[] = [
  {
    id: 'a',
    sessionId: 'session-a',
    projectDir: '--p--',
    workspaceId: 'ws',
    wasArchived: false,
    deletedAt: 1,
    sizeBytes: 10,
    groupBytes: 10,
    title: 'A',
  },
]

/** 一枚不改变时序的闸：清空自己包闸，用例只关心熄灭名单。 */
const passThrough = (async <T,>(task: () => Promise<T>) => ({
  kind: 'ran' as const,
  value: await task(),
})) as BusyGate['around']

beforeEach(() => {
  clearUndoNotice()
  clearUndoFailure()
  emptiedTrash()
})

function mount(emptyTrash: () => Promise<RemoteOutcome<PurgeStatsWire>>) {
  const deps = createFakeRemote({
    list: vi.fn(async () => remoteOk(rows)),
    emptyTrash: vi.fn(emptyTrash),
  })
  const query = renderHook(() => useTrashQuery({ deps, t: zhTranslate, gate: { busy: false, around: passThrough } }))
  const notice = renderHook(() => useUndoNotice())
  return { deps, query, notice }
}

describe('清空回收站的撤销提示名单', () => {
  // 2026-11-09 · 清空按当前横幅熄灭，误熄期间新删除的撤销提示；判据：只熄灭发起时名单命中的那条。
  it('清空只熄灭发起时在场条目的横幅；期间新删除发布的那条不被误熄', async () => {
    let resolveEmpty!: (value: RemoteOutcome<PurgeStatsWire>) => void
    const pending = new Promise<RemoteOutcome<PurgeStatsWire>>((resolve) => {
      resolveEmpty = resolve
    })
    const { query, notice } = mount(() => pending)
    await act(async () => {
      await query.result.current.reload()
    })

    // 发起清空那一刻的横幅指向在场条目 a。
    act(() => {
      publishUndoBatchNotice({ entryIds: ['a'], n: 1 })
    })
    let emptyRun!: Promise<unknown>
    act(() => {
      emptyRun = query.result.current.emptyTrash()
    })
    // 清空在飞期间从侧栏新删了一条：它发布了指向 b 的新横幅（仍可撤销）。
    act(() => {
      publishUndoBatchNotice({ entryIds: ['b'], n: 1 })
    })
    await act(async () => {
      resolveEmpty(remoteOk({ removed: 1, freedBytes: 1 }))
      await emptyRun
    })

    expect(notice.result.current).toMatchObject({ kind: 'batch', entryIds: ['b'] })
  })

  // 2026-11-09 · 对照：在场横幅该熄的没熄会留下注定失败的撤销；判据：名单命中即熄灭。
  it('对照：清空成功时横幅仍指向在场条目 ⇒ 按名单熄灭', async () => {
    const { query, notice } = mount(async () => remoteOk({ removed: 1, freedBytes: 1 }))
    await act(async () => {
      await query.result.current.reload()
    })
    act(() => {
      publishUndoBatchNotice({ entryIds: ['a'], n: 1 })
    })
    expect(notice.result.current).toMatchObject({ entryIds: ['a'] })
    await act(async () => {
      await query.result.current.emptyTrash()
    })
    expect(notice.result.current).toBeNull()
  })
})
