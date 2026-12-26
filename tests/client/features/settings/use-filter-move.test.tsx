/**
 * 维护档「按条件移入回收站」hook（`use-filter-move.ts`）：验证批量切换归属/归档布尔不读过期闭包，
 * 以及分块执行中途通道抛错时正常解除忙碌态并通知已落盘分块的两档刷新。
 */
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { zhTranslate } from '../../../../src/client/lib/copy.js'
import { useFilterMove } from '../../../../src/client/features/settings/use-filter-move.js'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import { createFakeRemote, remoteOk } from '../../support/fake-remote.js'
import { outcomes } from '../../support/outcomes.js'
import type { FilterPreviewWire } from '../../../../src/shared/wire.js'

describe('useFilterMove', () => {
  it('同一渲染批次内连续两次 toggleUnownedOnly / toggleArchivedOnly 基于最新 reducer 状态翻转', () => {
    const deps = createFakeRemote()
    const { result } = renderHook(() => useFilterMove({ deps, t: zhTranslate }))
    expect(result.current.unownedOnly).toBe(true)
    expect(result.current.archivedOnly).toBe(false)

    act(() => {
      result.current.toggleUnownedOnly()
      result.current.toggleUnownedOnly()
      result.current.toggleArchivedOnly()
      result.current.toggleArchivedOnly()
    })
    expect(result.current.unownedOnly).toBe(true)
    expect(result.current.archivedOnly).toBe(false)
  })

  it('runMove 分块中途通道抛错：解除 busy / moving 并通知已落盘分块的两档刷新', async () => {
    const scene = getDefaultClientScene()
    const trashBefore = scene.trashRevisions.read()
    const archiveBefore = scene.archiveRevisions.read()
    let calls = 0
    const previewReport: FilterPreviewWire = {
      available: true,
      sessionIds: ['s1', 's2'],
      totalSessions: 2,
      totalBytes: 200,
      missingSizeCount: 0,
      archivedCount: 0,
      unownedCount: 2,
      subagentCount: 0,
      groups: [{ projectDir: '--p--', count: 2, bytes: 200 }],
      preview: [
        {
          sessionId: 's1',
          title: 'S1',
          projectDir: '--p--',
          sizeBytes: 100,
          updatedAt: 1000,
          owned: false,
          archived: false,
          subagent: false,
        },
      ],
      moveScope: {
        kind: 'all',
        total: 2,
        owned: 0,
        chunks: [
          { ids: ['s1'], guard: { extraIds: [], ownedIds: [] } },
          { ids: ['s2'], guard: { extraIds: [], ownedIds: [] } },
        ],
      },
    }
    const deps = createFakeRemote({
      filterPreview: vi.fn(async () => remoteOk(previewReport)),
      applyOutcomes: vi.fn(async (action, ids) => {
        calls += 1
        if (calls === 1) return remoteOk(outcomes(action, ids))
        throw new Error('socket reset')
      }),
    })

    const { result } = renderHook(() => useFilterMove({ deps, t: zhTranslate }))
    await act(async () => {
      await result.current.runScan()
    })
    expect(result.current.report?.totalSessions).toBe(2)

    await act(async () => {
      await result.current.runMove()
    })
    expect(result.current.busy).toBe(false)
    expect(result.current.moving).toBeNull()
    expect(result.current.resultFailure).toContain('socket reset')
    expect(scene.trashRevisions.read()).toBe(trashBefore + 1)
    expect(scene.archiveRevisions.read()).toBe(archiveBefore + 1)
  })
})
