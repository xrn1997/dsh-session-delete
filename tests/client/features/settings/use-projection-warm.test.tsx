/**
 * 维护卡「补暖投影缓存」的续跑状态机（`use-projection-warm.ts`）：按 `nextCursor` 一趟趟发、累计计数、
 * 旧宿主与失败各自落面、忙碌期不重复发。
 */
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import { zhTranslate } from '../../../../src/client/lib/copy.js'
import { useProjectionWarm } from '../../../../src/client/features/settings/use-projection-warm.js'
import type { RemoteOutcome, SessionDeleteRemote } from '../../../../src/client/api/remote.js'
import type { ProjectionWarmWire } from '../../../../src/shared/wire.js'

type Warm = SessionDeleteRemote['warmProjectionCache']

const ok = (value: ProjectionWarmWire): RemoteOutcome<ProjectionWarmWire> => ({ ok: true, value })

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve()
  })
}

const mount = (warmProjectionCache: Warm) =>
  renderHook(() => useProjectionWarm({ deps: { warmProjectionCache }, t: zhTranslate }))

describe('useProjectionWarm', () => {
  it('按游标续跑到完：累计 filled / failed，第二趟带上一趟的游标', async () => {
    const warm = vi.fn(
      async (cursor?: string): Promise<RemoteOutcome<ProjectionWarmWire>> =>
        cursor === undefined
          ? ok({ available: true, filled: 120, failed: 3, nextCursor: '500:3000' })
          : ok({ available: true, filled: 80, failed: 0 }),
    )
    const view = mount(warm)
    await act(async () => {
      await view.result.current.run()
    })
    expect(warm.mock.calls.map(([cursor]) => cursor)).toEqual([undefined, '500:3000'])
    expect(view.result.current.busy).toBe(false)
    expect(view.result.current.result).toEqual({ filled: 200, failed: 3 })
    expect(view.result.current.failure).toBeNull()
  })

  it('宿主 available:false + unsupported ⇒ 一句中性提示、不算失败，并把入口标记为不可用', async () => {
    const view = mount(async () => ok({ available: false, reason: 'unsupported' }))
    expect(view.result.current.supported).toBeUndefined()
    await act(async () => {
      await view.result.current.run()
    })
    expect(view.result.current.result).toBeNull()
    expect(view.result.current.failure).toBeNull()
    expect(view.result.current.notice).toBe(zhTranslate('maintenance.warm.unsupported'))
    expect(view.result.current.supported).toBe(false)
    expect(getDefaultClientScene().capabilities.warm()).toBe(false)
  })

  it('激活时探测到 warm:false ⇒ 初始就是不可用，入口由面板隐藏', () => {
    getDefaultClientScene().capabilities.setWarm(false)
    const view = mount(async () => ok({ available: true, filled: 0, failed: 0 }))
    expect(view.result.current.supported).toBe(false)
  })

  it('挂载后能力探测更新为 warm:false 时响应式同步为不可用', () => {
    const view = mount(async () => ok({ available: true, filled: 0, failed: 0 }))
    expect(view.result.current.supported).toBeUndefined()
    act(() => {
      getDefaultClientScene().capabilities.applyProbe({ warm: false })
    })
    expect(view.result.current.supported).toBe(false)
  })

  it('读面不可用 available:false + unreadable ⇒ 说的是「读不到语料 / 缓存」，不是「旧版本」', async () => {
    const view = mount(async () => ok({ available: false, reason: 'unreadable' }))
    await act(async () => {
      await view.result.current.run()
    })
    expect(view.result.current.notice).toBe(zhTranslate('maintenance.warm.unreadable'))
    expect(view.result.current.failure).toBeNull()
  })

  it('通道失败：原文进 failure，已补的计数留在 result（可重试）', async () => {
    let hop = 0
    const warm = vi.fn(async (): Promise<RemoteOutcome<ProjectionWarmWire>> => {
      hop += 1
      return hop === 1
        ? ok({ available: true, filled: 100, failed: 0, nextCursor: '500:3000' })
        : { ok: false, failure: { code: 'io', message: '通道断了' } }
    })
    const view = mount(warm)
    await act(async () => {
      await view.result.current.run()
    })
    expect(view.result.current.failure).toContain('通道断了')
    expect(view.result.current.result).toEqual({ filled: 100, failed: 0 })
    expect(view.result.current.busy).toBe(false)
  })

  it('忙碌期再点一次不重复发', async () => {
    const pending = deferred<RemoteOutcome<ProjectionWarmWire>>()
    const warm = vi.fn(async () => pending.promise)
    const view = mount(warm)
    let first!: Promise<void>
    act(() => {
      first = view.result.current.run()
    })
    await flush()
    expect(view.result.current.busy).toBe(true)
    await act(async () => {
      await view.result.current.run()
    })
    expect(warm).toHaveBeenCalledTimes(1)
    await act(async () => {
      pending.resolve(ok({ available: true, filled: 1, failed: 0 }))
      await first
    })
    expect(view.result.current.result).toEqual({ filled: 1, failed: 0 })
  })

  it('卸载竞态：一趟在飞时 unmount ⇒ run() 正常落定、不冒未处理 rejection', async () => {
    const pending = deferred<RemoteOutcome<ProjectionWarmWire>>()
    const warm = vi.fn(async () => pending.promise)
    const rejections: unknown[] = []
    const onRejection = (reason: unknown): void => {
      rejections.push(reason)
    }
    process.on('unhandledRejection', onRejection)
    try {
      const view = mount(warm)
      let running!: Promise<void>
      act(() => {
        running = view.result.current.run()
      })
      await flush()
      view.unmount()
      await act(async () => {
        pending.resolve(ok({ available: true, filled: 1, failed: 0 }))
        await running
      })
      expect(rejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })
})
