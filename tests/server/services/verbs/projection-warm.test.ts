/**
 * 维护卡补暖（`POST /projection-warm`）：全量语料按序扫冷行、分块调补暖引擎，单请求自带工作预算，
 * 到点带不透明游标返回；游标里带着「取这份列表时的行数」，对不上就从头来（顺序漂移最坏只是重复检查）。
 *
 * 钉的是「能续、不重复计数、旧宿主显式降级、暖行不付钱」。
 */
import { describe, expect, it } from 'vitest'
import {
  PROJECTION_WARM_BUDGET_MS,
  PROJECTION_WARM_CHUNK,
  decodeWarmCursor,
  runProjectionWarm,
} from '../../../../src/server/services/verbs/projection-warm.js'
import type { CachedSessionRow } from '../../../../src/server/adapters/ports/host-port.js'
import { createFakeDeps } from '../../../support/fake-deps.js'

const coldRow = (sessionId: string): CachedSessionRow => ({
  sessionId,
  projectDir: '--p--',
  subagent: false,
  title: '',
  cold: true,
})
const warmRow = (sessionId: string, title = '暖行'): CachedSessionRow => ({
  sessionId,
  projectDir: '--p--',
  subagent: false,
  title,
})

/** 每调一次 now 就往前走一步的时钟：`[0, 6000, 12000, …]`。 */
function steppingClock(step = 6000): () => number {
  let at = -step
  return () => {
    at += step
    return at
  }
}

describe('decodeWarmCursor', () => {
  it('缺席 = 从头；合法串解出 offset/count；坏串 / 负数 = 从头', () => {
    expect(decodeWarmCursor(undefined)).toEqual({ offset: 0, count: null })
    expect(decodeWarmCursor('500:3000')).toEqual({ offset: 500, count: 3000 })
    expect(decodeWarmCursor('nope')).toEqual({ offset: 0, count: null })
    expect(decodeWarmCursor('-1:20')).toEqual({ offset: 0, count: null })
    expect(decodeWarmCursor('1.5:20')).toEqual({ offset: 0, count: null })
  })
})

describe('runProjectionWarm', () => {
  it('预算充足：一趟扫完所有冷行，暖行不喂给引擎，nextCursor 缺席', async () => {
    const made = createFakeDeps({
      cachedRows: { status: 'ready', rows: [coldRow('a'), warmRow('b'), coldRow('c')] },
      coldFill: (id) => ({ status: 'filled', title: `标-${id}` }),
    })
    await expect(runProjectionWarm(made.deps, undefined, () => 0)).resolves.toEqual({
      available: true,
      filled: 2,
      failed: 0,
    })
    expect(made.host.coldFillProjectionRow.mock.calls.map(([id]) => id)).toEqual(['a', 'c'])
  })

  it('预算到点：停在块边界并回游标；续跑只处理剩下的行，不重复计数', async () => {
    const rows = Array.from({ length: 1200 }, (_, i) => coldRow(`s${String(i).padStart(4, '0')}`))
    const made = createFakeDeps({
      cachedRows: { status: 'ready', rows },
      coldFill: (id) => ({ status: 'filled', title: id }),
    })
    // 预算在「起新块之前」看：6s 一块的时钟下，第二块起于 6s（仍 < 10s），第三块起于 12s 才收手 ⇒ 最坏超一块。
    const first = await runProjectionWarm(made.deps, undefined, steppingClock())
    if (!first.available) throw new Error('缓存在场时不该缺席')
    expect(first.filled).toBe(PROJECTION_WARM_CHUNK * 2)
    expect(first.failed).toBe(0)
    expect(first.nextCursor).toBe(`${PROJECTION_WARM_CHUNK * 2}:${rows.length}`)
    // 预算只在块之间看，所以块大小就是链占用的硬上界。
    expect(PROJECTION_WARM_CHUNK).toBe(200)

    const second = await runProjectionWarm(made.deps, first.nextCursor, () => 0)
    if (!second.available) throw new Error('缓存在场时不该缺席')
    expect(second.filled).toBe(rows.length - PROJECTION_WARM_CHUNK * 2)
    expect(second.nextCursor).toBeUndefined()
    expect(made.host.coldFillProjectionRow).toHaveBeenCalledTimes(rows.length)
  })

  it('游标里的行数与这一趟列表不一致 ⇒ 从头开始（不拿旧位置硬续）', async () => {
    const made = createFakeDeps({
      cachedRows: { status: 'ready', rows: [coldRow('a'), coldRow('b')] },
      coldFill: (id) => ({ status: 'filled', title: id }),
    })
    const resumed = await runProjectionWarm(made.deps, '100:999', () => 0)
    if (!resumed.available) throw new Error('缓存在场时不该缺席')
    expect(resumed.filled).toBe(2)
  })

  it('旧宿主没有补暖面 ⇒ available:false + reason unsupported，零游标', async () => {
    const made = createFakeDeps({
      cachedRows: { status: 'ready', rows: [coldRow('a')] },
      coldFill: () => ({ status: 'unavailable' }),
    })
    await expect(runProjectionWarm(made.deps, undefined, () => 0)).resolves.toEqual({
      available: false,
      reason: 'unsupported',
    })
  })

  it('语料缺席 ⇒ unreadable（可重试）；投影缓存服务缺席 ⇒ unsupported（重试不会好，不拿「0 条」冒充）', async () => {
    const missing = createFakeDeps({ cachedRows: { status: 'corpus-missing' } })
    await expect(runProjectionWarm(missing.deps, undefined, () => 0)).resolves.toEqual({
      available: false,
      reason: 'unreadable',
    })
    const noCache = createFakeDeps({ cachedRows: { status: 'cache-missing' } })
    await expect(runProjectionWarm(noCache.deps, undefined, () => 0)).resolves.toEqual({
      available: false,
      reason: 'unsupported',
    })
  })

  it('失败的冷行计进 failed，且不挡住后面的行', async () => {
    const made = createFakeDeps({
      cachedRows: { status: 'ready', rows: [coldRow('a'), coldRow('b'), coldRow('c')] },
      coldFill: (id) => (id === 'b' ? { status: 'failed' } : { status: 'filled', title: id }),
    })
    await expect(runProjectionWarm(made.deps, undefined, () => 0)).resolves.toEqual({
      available: true,
      filled: 2,
      failed: 1,
    })
  })

  it('预算常量是慢档下留出余量的那一档', () => {
    expect(PROJECTION_WARM_BUDGET_MS).toBe(10_000)
  })
})
