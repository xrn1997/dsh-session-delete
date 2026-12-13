/**
 * 归档窗口补读的编排（`use-archive-fill.ts`）：只对窗口里的冷行发 `/row-titles`，一次一块、串行续发；
 * 同一 id 只问一次（本次挂载内），旧宿主 `available:false` 与失败都不再重问，晚到的结果按 id 合并。
 */
import { act, renderHook } from '@testing-library/react'
import { useCallback, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { mergeArchiveTitles, type ArchiveTitlePatch } from '../../../../src/client/features/trash/archive-titles.js'
import { useArchiveFill } from '../../../../src/client/features/trash/use-archive-fill.js'
import type { RemoteOutcome, SessionDeleteRemote } from '../../../../src/client/api/remote.js'
import type { ArchiveRowWire, RowTitlesWire } from '../../../../src/shared/wire.js'
import { archiveRow as row } from '../../support/fixtures.js'

type RowTitles = SessionDeleteRemote['rowTitles']

const titlesOf = (...rows: { sessionId: string; title: string; label?: string }[]): RemoteOutcome<RowTitlesWire> => ({
  ok: true,
  value: { available: true, rows },
})

/** 测试壳：持有补丁表（与 `useArchiveQuery` 里那份同形），把**合并后的行**喂给补读。 */
function useHarness(deps: { rowTitles: RowTitles }, rows: readonly ArchiveRowWire[], active = true) {
  const [titles, setTitles] = useState<ReadonlyMap<string, ArchiveTitlePatch>>(new Map())
  const mergeTitles = useCallback((patch: ReadonlyMap<string, ArchiveTitlePatch>) => {
    setTitles((current) => {
      const next = new Map(current)
      for (const [id, item] of patch) next.set(id, item)
      return next
    })
  }, [])
  useArchiveFill({
    deps,
    active,
    rows: mergeArchiveTitles(rows, titles) ?? [],
    titles,
    mergeTitles,
  })
  return titles
}

const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve()
  })
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const mount = (deps: { rowTitles: RowTitles }, rows: readonly ArchiveRowWire[], active = true) =>
  renderHook(
    (p: { deps: { rowTitles: RowTitles }; rows: readonly ArchiveRowWire[]; active: boolean }) =>
      useHarness(p.deps, p.rows, p.active),
    { initialProps: { deps, rows, active } },
  )

describe('useArchiveFill', () => {
  it('首窗：一块发出去，回包的标题 / label 进补丁表', async () => {
    const rowTitles = vi.fn(async (_ids: readonly string[]) =>
      titlesOf({ sessionId: 'a', title: '甲' }, { sessionId: 'kid', title: '', label: '子任务名' }),
    )
    const rows = [row('a', { cold: true }), row('kid', { subagent: true, cold: true }), row('warm', { title: '暖行' })]
    const view = mount({ rowTitles }, rows)
    await flush()
    expect(rowTitles).toHaveBeenCalledTimes(1)
    expect(rowTitles).toHaveBeenCalledWith(['a', 'kid'], expect.any(AbortSignal))
    const titles = view.result.current
    expect(titles.get('a')).toEqual({ title: '甲' })
    expect(titles.get('kid')).toEqual({ title: '', label: '子任务名' })
  })

  it('同一 id 不重复发：重渲染再多次也只有一次请求', async () => {
    const rowTitles = vi.fn(async () => titlesOf({ sessionId: 'a', title: '甲' }))
    const rows = [row('a', { cold: true })]
    const view = mount({ rowTitles }, rows)
    await flush()
    for (let i = 0; i < 5; i++) {
      view.rerender({ deps: { rowTitles }, rows, active: true })
      await flush()
    }
    expect(rowTitles).toHaveBeenCalledTimes(1)
  })

  it('旧宿主 available:false ⇒ 本次挂载不再问，行保持未命名', async () => {
    const rowTitles = vi.fn(
      async (): Promise<RemoteOutcome<RowTitlesWire>> => ({ ok: true, value: { available: false } }),
    )
    const rows = [row('a', { cold: true })]
    const view = mount({ rowTitles }, rows)
    await flush()
    view.rerender({ deps: { rowTitles }, rows, active: true })
    await flush()
    expect(rowTitles).toHaveBeenCalledTimes(1)
    expect(view.result.current.size).toBe(0)
  })

  it('失败信封 ⇒ 不重问同一批，行保持未命名', async () => {
    const rowTitles = vi.fn(
      async (): Promise<RemoteOutcome<RowTitlesWire>> => ({
        ok: false,
        failure: { code: 'io', message: '通道断了' },
      }),
    )
    const rows = [row('a', { cold: true })]
    const view = mount({ rowTitles }, rows)
    await flush()
    view.rerender({ deps: { rowTitles }, rows, active: true })
    await flush()
    expect(rowTitles).toHaveBeenCalledTimes(1)
    expect(view.result.current.size).toBe(0)
  })

  it('通道直接 reject（不是失败信封）⇒ 不冒未处理 rejection，行保持未命名、同一 id 不重问', async () => {
    const rejections: unknown[] = []
    const onRejection = (reason: unknown): void => {
      rejections.push(reason)
    }
    process.on('unhandledRejection', onRejection)
    try {
      const rowTitles = vi.fn(async (): Promise<RemoteOutcome<RowTitlesWire>> => {
        throw new Error('网络断了')
      })
      const rows = [row('a', { cold: true })]
      const view = mount({ rowTitles }, rows)
      await flush()
      view.rerender({ deps: { rowTitles }, rows, active: true })
      await flush()
      expect(rejections).toEqual([])
      expect(rowTitles).toHaveBeenCalledTimes(1)
      expect(view.result.current.size).toBe(0)
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })

  it('扩窗：第二块只含新增冷行；不活跃时一块都不发', async () => {
    const rowTitles = vi.fn(async () => titlesOf())
    const rows = [row('a', { cold: true })]
    const view = mount({ rowTitles }, rows, false)
    await flush()
    expect(rowTitles).not.toHaveBeenCalled()

    view.rerender({ deps: { rowTitles }, rows, active: true })
    await flush()
    expect(rowTitles).toHaveBeenLastCalledWith(['a'], expect.any(AbortSignal))

    view.rerender({ deps: { rowTitles }, rows: [...rows, row('b', { cold: true })], active: true })
    await flush()
    expect(rowTitles).toHaveBeenLastCalledWith(['b'], expect.any(AbortSignal))
    expect(rowTitles).toHaveBeenCalledTimes(2)
  })

  it('在飞时扩窗保留首块并继续请求新增行', async () => {
    const pending = deferred<RemoteOutcome<RowTitlesWire>>()
    const rowTitles = vi.fn(async () => titlesOf()).mockImplementationOnce(() => pending.promise)
    const rows = [row('a', { cold: true })]
    const view = mount({ rowTitles }, rows)
    view.rerender({ deps: { rowTitles }, rows: [...rows, row('b', { cold: true })], active: true })
    pending.resolve(titlesOf({ sessionId: 'a', title: '甲' }))
    await flush()
    expect(view.result.current.get('a')?.title).toBe('甲')
    expect(rowTitles).toHaveBeenLastCalledWith(['b'], expect.any(AbortSignal))
  })

  it('卸载竞态：一块在飞时 unmount ⇒ 不 merge 回补丁表、不冒未处理 rejection', async () => {
    const pending = deferred<RemoteOutcome<RowTitlesWire>>()
    const rowTitles = vi.fn(async () => pending.promise)
    const rejections: unknown[] = []
    const onRejection = (reason: unknown): void => {
      rejections.push(reason)
    }
    process.on('unhandledRejection', onRejection)
    try {
      const view = mount({ rowTitles }, [row('a', { cold: true })])
      await flush()
      expect(rowTitles).toHaveBeenCalledTimes(1)
      view.unmount()
      await act(async () => {
        pending.resolve(titlesOf({ sessionId: 'a', title: '甲' }))
        for (let i = 0; i < 8; i++) await Promise.resolve()
      })
      expect(rejections).toEqual([])
      expect(view.result.current.size).toBe(0)
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })
})
