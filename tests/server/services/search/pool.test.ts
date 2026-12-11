/**
 * 检索 worker 池（`src/server/services/search/pool.ts`）：线程复用、取消（宽限后 terminate 单线程）、排队短路、
 * 连续故障熔断与 `dispose`。用假 worker 驱动，不 spawn 真线程——真产物的可达性由打包门与真机验。
 */
import { describe, expect, it } from 'vitest'
import { createSearchWorkerPool, type WorkerLike } from '../../../../src/server/services/search/pool.js'
import { CANCEL_REQUESTED } from '../../../../src/server/services/search/scan.js'
import type { SearchScanOutcome, SearchScanTask } from '../../../../src/server/adapters/ports/search-port.js'

const TASK: SearchScanTask = {
  raw: Buffer.from('log'),
  rowId: 'r1',
  groupId: 'r1',
  query: 'q',
  afterMessageIndex: -1,
  limit: 20,
}

const OUTCOME: SearchScanOutcome = { ok: true, lastHitIndex: 2, hits: [] }

type Handler = (value: never) => void

class FakeWorker implements WorkerLike {
  static instances: FakeWorker[] = []
  readonly messages: unknown[] = []
  terminated = 0
  unrefs = 0
  private readonly handlers = new Map<string, Handler[]>()

  constructor() {
    FakeWorker.instances.push(this)
  }

  on(event: 'message' | 'error' | 'exit', listener: Handler): this {
    const list = this.handlers.get(event) ?? []
    list.push(listener)
    this.handlers.set(event, list)
    return this
  }

  postMessage(value: unknown): void {
    this.messages.push(value)
  }

  terminate(): number {
    this.terminated += 1
    this.emit('exit', 0)
    return 0
  }

  unref(): void {
    this.unrefs += 1
  }

  emit(event: string, value: unknown): void {
    for (const listener of this.handlers.get(event) ?? []) (listener as (v: unknown) => void)(value)
  }

  ready(): void {
    this.emit('message', { kind: 'ready' })
  }

  reply(outcome: SearchScanOutcome): void {
    this.emit('message', { kind: 'scan-result', outcome })
  }

  static reset(): void {
    FakeWorker.instances = []
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await sleep(1)
  }
  throw new Error('等待条件超时')
}

function poolOf(over: { graceMs?: number; timeoutMs?: number } = {}) {
  FakeWorker.reset()
  return createSearchWorkerPool({
    workerUrl: new URL('file:///search-worker.js'),
    workerFactory: () => new FakeWorker(),
    terminateGraceMs: over.graceMs ?? 5,
    taskTimeoutMs: over.timeoutMs ?? 1000,
  })
}

describe('createSearchWorkerPool', () => {
  it('线程 unref：不阻止进程退出（宿主关停不靠池收尾）', async () => {
    const pool = poolOf()
    void pool.scan(TASK)
    expect(FakeWorker.instances[0]?.unrefs).toBe(1)
    pool.dispose()
  })

  it('就绪超时：不无限挂在 spawn 上，判池不可用并让排队任务回落同步', async () => {
    const pool = poolOf({ timeoutMs: 10 })
    const pending = pool.scan(TASK)
    const failed = expect(pending).rejects.toThrow(/就绪超时/)
    await until(() => FakeWorker.instances[0]?.terminated === 1)
    await failed
    // 错误的入口重试也回不来 `ready`：后续任务直接拒绝，调用方走主线程同步扫描，不再每单白起线程。
    await expect(pool.scan(TASK)).rejects.toThrow(/不可用/)
    expect(FakeWorker.instances).toHaveLength(1)
    pool.dispose()
  })

  it('被换掉的旧线程迟到消息不许结算新任务', async () => {
    const pool = poolOf({ timeoutMs: 10 })
    const first = pool.scan(TASK)
    const firstAssertion = expect(first).rejects.toThrow(/任务超时/)
    const a = FakeWorker.instances[0]
    a?.ready()
    await until(() => a?.messages.length === 1)
    await until(() => a?.terminated === 1)
    await firstAssertion

    const second = pool.scan(TASK)
    const b = FakeWorker.instances[1]
    b?.ready()
    await until(() => b?.messages.length === 1)
    // 旧线程迟到的结果：`onMessage` 必须按发言人丢掉，不能落到新任务上。
    a?.reply({ ...OUTCOME, lastHitIndex: 99 })
    await new Promise((resolve) => setTimeout(resolve, 5))
    b?.reply({ ...OUTCOME, lastHitIndex: 7 })
    await expect(second).resolves.toEqual({ ...OUTCOME, lastHitIndex: 7 })
    pool.dispose()
  })

  it('一个线程复用两条任务：不重建、结果原样回话', async () => {
    const pool = poolOf()
    const first = pool.scan(TASK)
    const worker = FakeWorker.instances[0]
    expect(worker).toBeDefined()
    expect(worker?.messages).toHaveLength(0)
    worker?.ready()
    await until(() => worker?.messages.length === 1)
    worker?.reply(OUTCOME)
    await expect(first).resolves.toEqual(OUTCOME)

    const second = pool.scan(TASK)
    await until(() => worker?.messages.length === 2)
    worker?.reply({ ...OUTCOME, lastHitIndex: 5 })
    await expect(second).resolves.toEqual({ ...OUTCOME, lastHitIndex: 5 })
    expect(FakeWorker.instances).toHaveLength(1)
    pool.dispose()
  })

  it('abort 置取消位；宽限内没回话才 terminate 这一个线程，下一单重新起线程', async () => {
    const pool = poolOf({ graceMs: 5 })
    const controller = new AbortController()
    const pending = pool.scan(TASK, controller.signal)
    const worker = FakeWorker.instances[0]
    worker?.ready()
    await until(() => worker?.messages.length === 1)
    const cancel = (worker?.messages[0] as { cancel: Int32Array }).cancel
    expect(Atomics.load(cancel, 0)).toBe(0)

    controller.abort()
    expect(Atomics.load(cancel, 0)).toBe(CANCEL_REQUESTED)
    // 先挂上断言再接 poll：宽限定时器一到就 reject，晚挂会报 unhandled rejection。
    const rejected = expect(pending).rejects.toThrow(/取消超时/)
    await until(() => worker?.terminated === 1)
    await rejected

    const next = pool.scan(TASK)
    const replacement = FakeWorker.instances[1]
    expect(replacement).toBeDefined()
    replacement?.ready()
    await until(() => replacement?.messages.length === 1)
    replacement?.reply(OUTCOME)
    await expect(next).resolves.toEqual(OUTCOME)
    pool.dispose()
  })

  it('取消位在宽限内被 worker 自己回话收下：不 terminate、线程留着', async () => {
    const pool = poolOf({ graceMs: 50 })
    const controller = new AbortController()
    const pending = pool.scan(TASK, controller.signal)
    const worker = FakeWorker.instances[0]
    worker?.ready()
    await until(() => worker?.messages.length === 1)
    controller.abort()
    worker?.reply({ ...OUTCOME, cancelled: true })
    await expect(pending).resolves.toMatchObject({ cancelled: true })
    expect(worker?.terminated).toBe(0)
    pool.dispose()
  })

  it('排队中的任务 abort 直接短路：不占 worker、不回话', async () => {
    const pool = poolOf()
    const first = pool.scan(TASK)
    const controller = new AbortController()
    const second = pool.scan(TASK, controller.signal)
    const worker = FakeWorker.instances[0]
    worker?.ready()
    await until(() => worker?.messages.length === 1)
    controller.abort()
    await expect(second).resolves.toMatchObject({ cancelled: true })
    expect(worker?.messages).toHaveLength(1)
    worker?.reply(OUTCOME)
    await expect(first).resolves.toEqual(OUTCOME)
    pool.dispose()
  })

  it('worker 抛错：当前任务 reject（调用方回落同步），下一单换新线程；连续两次后熔断', async () => {
    const pool = poolOf()
    const controller = new AbortController()
    const failed = pool.scan(TASK, controller.signal)
    const failedAssertion = expect(failed).rejects.toThrow('boom')
    const worker = FakeWorker.instances[0]
    worker?.ready()
    await until(() => worker?.messages.length === 1)
    worker?.emit('error', new Error('boom'))
    await failedAssertion

    const again = pool.scan(TASK)
    const againAssertion = expect(again).rejects.toThrow('boom again')
    const second = FakeWorker.instances[1]
    second?.ready()
    await until(() => second?.messages.length === 1)
    second?.emit('error', new Error('boom again'))
    await againAssertion

    // 连续两次起不来：熔断，第三次不再白试线程。
    await expect(pool.scan(TASK)).rejects.toThrow(/不可用/)
    expect(FakeWorker.instances).toHaveLength(2)
    pool.dispose()
  })

  it('dispose 终止线程并拒绝在跑任务', async () => {
    const pool = poolOf()
    const pending = pool.scan(TASK)
    const worker = FakeWorker.instances[0]
    worker?.ready()
    await until(() => worker?.messages.length === 1)
    pool.dispose()
    await expect(pending).rejects.toThrow(/已关闭/)
    expect(worker?.terminated).toBe(1)
  })
})
