/**
 * 批量部分失败回归。事故 2026-11-27（v0.12.0）：部分失败摘要曾散落成第二条提示，或被上一条成功横幅挡住。
 * 判据：摘要只有唯一落点——与撤销横幅同一条、同一次发布；屏上同时看到横幅与摘要，没有第二块失败面。
 */
import { render, renderHook, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApplyOutcome } from '../../../../src/shared/wire.js'
import type { RemoteOutcome } from '../../../../src/client/api/remote.js'
import type { BusyGate } from '../../../../src/client/features/write/busy-gate.js'
import { deleteSessionsFromBatch } from '../../../../src/client/features/write/write-seats.js'
import { UndoToast } from '../../../../src/client/features/write/undo-toast.js'
import {
  clearUndoFailure,
  clearUndoNotice,
  useUndoFailure,
  useUndoNotice,
} from '../../../../src/client/state/undo-notices.js'
import { applyDeps, remoteOk } from '../../../client/support/fake-remote.js'
import { deleteOutcomes } from '../../../client/support/outcomes.js'

const FAILURE_REASON = '会话目录不在盘上'

const passThrough = (async <T,>(task: () => Promise<T>) => ({
  kind: 'ran' as const,
  value: await task(),
})) as BusyGate['around']

beforeEach(() => {
  clearUndoNotice()
  clearUndoFailure()
})

describe('批量移入回收站 · 部分失败摘要的唯一落点', () => {
  // 2026-11-27 · 部分失败摘要散落成第二条提示 / 被上一条横幅挡住；判据：唯一落点随撤销横幅同屏。
  it('逐条成败混批：撤销横幅自带摘要并同屏显示，不另发第二条失败提示', async () => {
    const applyOutcomes = vi.fn(
      async (): Promise<RemoteOutcome<ApplyOutcome[]>> =>
        remoteOk(deleteOutcomes(['s1', 's2'], ['s2'], FAILURE_REASON)),
    )
    const deps = applyDeps(applyOutcomes)
    const run = await deleteSessionsFromBatch(deps, ['s1', 's2'], { around: passThrough })
    // 座位交出失败表（调用方据此收缩名单），摘要同时随横幅发布。
    expect(run).toMatchObject({ kind: 'ran' })
    expect(run.kind === 'ran' ? run.value.get('s2') : undefined).toBe(FAILURE_REASON)

    const notice = renderHook(() => useUndoNotice())
    const failure = renderHook(() => useUndoFailure())
    expect(notice.result.current).toMatchObject({
      kind: 'batch',
      n: 1,
      partialFailure: { count: 1, reasons: FAILURE_REASON },
    })
    // 唯一落点：没有第二份裸失败提示。
    expect(failure.result.current).toBeNull()

    render(<UndoToast deps={deps} />)
    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toHaveTextContent('1 条会话已移入回收站')
    expect(alerts[0]).toHaveTextContent(`1 条未能移入回收站：${FAILURE_REASON}`)
    // 摘要只出现一次（不因进度行 / 第二次发布重复上屏）。
    expect(screen.getAllByText(new RegExp(FAILURE_REASON)).length).toBe(1)
  })
})
