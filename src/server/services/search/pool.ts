/**
 * 检索 worker 池：一个线程复用（实测 40 会话单页 p95 比主线程逐帧快 25%，EL max 从 ~1s 降到 ~11ms）。
 *
 * 三条边界：
 * ① **取消**：每个任务一枚 4 字节 `SharedArrayBuffer` 取消位；abort 置 1，worker 在批边界干净退出并复用。
 *    只有置位后 `terminateGraceMs` 还没回话（单帧 / 单批卡死）才 `terminate` 这一个线程；不重建整池。
 * ② **隔离故障 vs 基础设施故障**：
 *    - 线程起不来（spawn 抛 / ready 超时 / 就绪前连崩两次）：判池不可用（`broken`），调用方退回主线程同步扫描。
 *    - 线程已就绪后单任务超时、崩溃或序列化失败：抛 `WorkerTaskFailureError` 隔离该毒任务并重建线程，
 *      **禁止回落主线程同步重跑**（防把主事件循环一起冻死或 OOM）。
 * ③ **生命周期**：池由组合根的 `ctx.effect` 持有；卸载 / 重载 `dispose()` 终止线程并拒绝排队任务。
 *
 * 线程懒启动：不检索的用户不付 worker 启动成本；首个 `scan` 才 spawn。
 */
import { Worker } from 'node:worker_threads'
import {
  WorkerPoolDisposedError,
  WorkerTaskFailureError,
  type SearchScanOutcome,
  type SearchScanPort,
  type SearchScanTask,
} from '../../adapters/ports/search-port.js'
import type { FromWorker, ScanMessage } from './scan.js'
import { CANCEL_REQUESTED, CANCEL_RUNNING } from './scan.js'

/** 只取池真正用到的那几格；测试注入假 worker 时不必实现整个 `Worker`。 */
export interface WorkerLike {
  on(event: 'message', listener: (message: unknown) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  postMessage(value: unknown, transferList?: readonly ArrayBuffer[]): void
  terminate(): unknown
  /** 不阻止进程退出；宿主服务在跑时线程仍活着，宿主关停不必等池。 */
  unref?(): void
}

export interface SearchWorkerPoolOptions {
  readonly workerUrl: URL
  /** 测试注入；生产缺省用真的 `Worker`。 */
  readonly workerFactory?: (url: URL) => WorkerLike
  /** abort 置位后等 worker 自己收尾的宽限；超了才 terminate。 */
  readonly terminateGraceMs?: number
  /** 单任务硬上限：超时 terminate（防单帧炸弹把池拖死）。 */
  readonly taskTimeoutMs?: number
  /** 池空闲多久后回收线程（回收后退回 lazy 启动）；缺省 60s。 */
  readonly idleTimeoutMs?: number
}

interface Job {
  readonly task: SearchScanTask
  readonly signal: AbortSignal | undefined
  readonly resolve: (outcome: SearchScanOutcome) => void
  readonly reject: (error: unknown) => void
  cancel?: Int32Array
  abortListener?: () => void
  graceTimer?: ReturnType<typeof setTimeout>
  timeoutTimer?: ReturnType<typeof setTimeout>
}

type PoolState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'booting'
      readonly worker: WorkerLike
      readonly readyTimer: ReturnType<typeof setTimeout>
      readonly cancel: Int32Array
    }
  | { readonly kind: 'ready'; readonly worker: WorkerLike; readonly cancel: Int32Array }
  | { readonly kind: 'broken' }
  | { readonly kind: 'disposed' }

function isDataCloneError(error: unknown): boolean {
  return error instanceof Error && error.name === 'DataCloneError'
}

export function createSearchWorkerPool(options: SearchWorkerPoolOptions): SearchScanPort {
  const graceMs = options.terminateGraceMs ?? 150
  const timeoutMs = options.taskTimeoutMs ?? 5_000
  const idleMs = options.idleTimeoutMs ?? 60_000
  const makeWorker = options.workerFactory ?? ((url: URL) => new Worker(url))

  let state: PoolState = { kind: 'idle' }
  let bootFailures = 0
  let current: Job | undefined
  const queue: Job[] = []
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  const clearIdle = (): void => {
    if (idleTimer === undefined) return
    clearTimeout(idleTimer)
    idleTimer = undefined
  }

  /** 没有在跑与排队的任务时启动闲置回收：到点把线程 terminate 并退回 idle（下次 scan 重新懒启动）。 */
  const scheduleIdle = (): void => {
    clearIdle()
    if (idleMs <= 0 || state.kind !== 'ready' || current !== undefined || queue.length > 0) return
    idleTimer = setTimeout(() => {
      idleTimer = undefined
      if (state.kind !== 'ready' || current !== undefined || queue.length > 0) return
      const dead = state.worker
      state = { kind: 'idle' }
      bootFailures = 0
      safeTerminate(dead)
    }, idleMs)
    idleTimer.unref()
  }

  /** 只转交独占整块的大 Buffer 底层 ArrayBuffer（小 buffer 多来自共享 pool，transfer 会抛或误伤）。 */
  const transferablesOf = (job: Job): ArrayBuffer[] => {
    const raw = (job.task as { readonly raw?: unknown }).raw
    if (!Buffer.isBuffer(raw)) return []
    const buffer = raw.buffer
    if (
      buffer instanceof ArrayBuffer &&
      raw.byteOffset === 0 &&
      raw.byteLength === buffer.byteLength &&
      raw.byteLength >= 64 * 1024
    ) {
      return [buffer]
    }
    return []
  }

  const safeTerminate = (target: WorkerLike | undefined): void => {
    if (target === undefined) return
    try {
      void Promise.resolve(target.terminate()).catch(() => undefined)
    } catch {
      // 同步 terminate 异常不逃逸
    }
  }

  /** 池不可用只解释一次：之后基础设施不可用由调用方退回主线程。 */
  const breakPool = (reason: unknown): void => {
    if (state.kind === 'broken' || state.kind === 'disposed') return
    clearIdle()
    const target = workerOf(state)
    if (state.kind === 'booting') clearTimeout(state.readyTimer)
    // 先切 state 再 terminate：防止同步触发的 `exit` 事件重入 `abandonWorker` 覆盖 `broken`。
    state = { kind: 'broken' }
    safeTerminate(target)
    console.warn('[dsh-session-delete] 检索 worker 不可用，检索退回主线程同步扫描：', reason)
  }

  const clearJob = (job: Job): void => {
    if (job.graceTimer !== undefined) clearTimeout(job.graceTimer)
    if (job.timeoutTimer !== undefined) clearTimeout(job.timeoutTimer)
    if (job.abortListener !== undefined && job.signal !== undefined) {
      job.signal.removeEventListener('abort', job.abortListener)
    }
  }

  const settle = (job: Job, outcome: SearchScanOutcome): void => {
    clearJob(job)
    job.resolve(outcome)
  }

  const fail = (job: Job, error: unknown): void => {
    clearJob(job)
    job.reject(error)
  }

  const workerOf = (s: PoolState): WorkerLike | undefined =>
    s.kind === 'booting' || s.kind === 'ready' ? s.worker : undefined

  const abandonWorker = (error: unknown, countsAsBootFailure: boolean): void => {
    clearIdle()
    const dead = workerOf(state)
    if (state.kind === 'booting') clearTimeout(state.readyTimer)
    if (state.kind !== 'disposed' && state.kind !== 'broken') state = { kind: 'idle' }
    // 就绪前启动崩溃时任务还在 queue 队头，应直接以当次错误拒绝该任务（不拖入二次启动超时）。
    const job = current ?? (countsAsBootFailure ? queue.shift() : undefined)
    current = undefined
    if (job !== undefined) fail(job, error)
    safeTerminate(dead)
    if (state.kind === 'disposed' || state.kind === 'broken') return
    bootFailures = countsAsBootFailure ? bootFailures + 1 : 0
    if (bootFailures >= 2) {
      breakPool(error)
      for (const queued of queue.splice(0)) fail(queued, error)
      return
    }
    pump()
  }

  /** 每条消息都带发言人：超时换掉旧线程后，旧线程迟到的 `ready` / `scan-result` 不许落到新任务上。 */
  const onMessage = (source: WorkerLike, message: unknown): void => {
    if (workerOf(state) !== source) return
    const parsed = message as FromWorker
    if (parsed.kind === 'ready') {
      if (state.kind !== 'booting') return
      clearTimeout(state.readyTimer)
      bootFailures = 0
      state = { kind: 'ready', worker: source, cancel: state.cancel }
      pump()
      scheduleIdle()
      return
    }
    const job = current
    if (job === undefined) return
    current = undefined
    bootFailures = 0
    settle(job, parsed.outcome)
    pump()
    scheduleIdle()
  }

  const spawn = (): boolean => {
    if (state.kind !== 'idle') return state.kind === 'booting' || state.kind === 'ready'
    let next: WorkerLike
    try {
      next = makeWorker(options.workerUrl)
    } catch (error) {
      breakPool(error)
      for (const queued of queue.splice(0)) fail(queued, error)
      return false
    }
    // 不阻止进程退出：宿主关停不靠池来收尾；`dispose` 仍会 terminate。
    next.unref?.()
    const readyTimer = setTimeout(() => {
      if (state.kind !== 'booting' || state.worker !== next) return
      // 入口根本回不了 `ready`（产物缺失 / 静默挂起）：判池不可用，排队任务全部回落同步，不再每单重试。
      const error = new Error('检索 worker 就绪超时')
      breakPool(error)
      const running = current
      current = undefined
      if (running !== undefined) fail(running, error)
      for (const queued of queue.splice(0)) fail(queued, error)
    }, timeoutMs)
    readyTimer.unref()
    state = { kind: 'booting', worker: next, readyTimer, cancel: new Int32Array(new SharedArrayBuffer(4)) }

    next.on('message', (message) => onMessage(next, message))
    next.on('error', (error) => {
      if (workerOf(state) !== next) return
      const duringBoot = state.kind === 'booting'
      const wrapped = duringBoot ? error : new WorkerTaskFailureError('crash', error.message, { cause: error })
      abandonWorker(wrapped, duringBoot)
    })
    next.on('exit', (code) => {
      if (workerOf(state) !== next || state.kind === 'disposed') return
      const duringBoot = state.kind === 'booting'
      const rawErr = new Error(`检索 worker 退出（code ${code}）`)
      const wrapped = duringBoot ? rawErr : new WorkerTaskFailureError('crash', rawErr.message, { cause: rawErr })
      abandonWorker(wrapped, duringBoot)
    })
    return true
  }

  const hardStop = (job: Job, error: unknown): void => {
    if (current !== job) return
    // 已就绪单任务超时或取消超时：只更换这一颗线程，不计入启动故障。
    abandonWorker(error, false)
  }

  const onAbort = (job: Job): void => {
    if (current !== job) {
      const at = queue.indexOf(job)
      if (at >= 0) queue.splice(at, 1)
      settle(job, { kind: 'cancelled' })
      return
    }
    if (job.cancel !== undefined) Atomics.store(job.cancel, 0, CANCEL_REQUESTED)
    // 在跑：先给 worker 宽限，让它自己停在批边界；超了才 terminate 这一个线程。
    job.graceTimer = setTimeout(() => {
      hardStop(job, new WorkerTaskFailureError('timeout', '检索 worker 取消超时'))
    }, graceMs)
    job.graceTimer.unref()
  }

  const start = (job: Job): void => {
    if (state.kind !== 'ready') return
    clearIdle()
    const activeWorker = state.worker
    const cancel = state.cancel
    job.cancel = cancel
    current = job
    Atomics.store(cancel, 0, CANCEL_RUNNING)
    job.timeoutTimer = setTimeout(() => {
      hardStop(job, new WorkerTaskFailureError('timeout', '检索 worker 任务超时'))
    }, timeoutMs)
    job.timeoutTimer.unref()
    const message: ScanMessage = { kind: 'scan', task: job.task, cancel }
    try {
      const transfer = transferablesOf(job)
      if (transfer.length > 0) activeWorker.postMessage(message, transfer)
      else activeWorker.postMessage(message)
    } catch (error) {
      if (isDataCloneError(error)) {
        current = undefined
        fail(
          job,
          new WorkerTaskFailureError('clone', error instanceof Error ? error.message : String(error), { cause: error }),
        )
        pump()
        return
      }
      hardStop(
        job,
        new WorkerTaskFailureError('crash', error instanceof Error ? error.message : String(error), { cause: error }),
      )
    }
  }

  function pump(): void {
    if (state.kind === 'disposed' || state.kind === 'broken' || current !== undefined) return
    const job = queue[0]
    if (job === undefined) {
      scheduleIdle()
      return
    }
    if (job.signal?.aborted === true) {
      queue.shift()
      settle(job, { kind: 'cancelled' })
      pump()
      return
    }
    if (state.kind === 'idle') {
      if (!spawn()) {
        // spawn() 失败分支已清理/拒掉队列；若当前 job 仍在队头则兜底拒掉。
        if (queue[0] === job) {
          queue.shift()
          fail(job, new Error('检索 worker 不可用'))
        }
      }
      return
    }
    if (state.kind !== 'ready') return
    queue.shift()
    start(job)
  }

  return {
    scan(task: SearchScanTask, signal?: AbortSignal): Promise<SearchScanOutcome> {
      if (state.kind === 'disposed') return Promise.reject(new WorkerPoolDisposedError())
      if (state.kind === 'broken') return Promise.reject(new Error('检索 worker 池不可用'))
      if (signal?.aborted === true) return Promise.resolve({ kind: 'cancelled' })
      return new Promise<SearchScanOutcome>((resolve, reject) => {
        const job: Job = {
          task,
          signal,
          resolve,
          reject,
        }
        if (signal !== undefined) {
          job.abortListener = () => onAbort(job)
          signal.addEventListener('abort', job.abortListener, { once: true })
        }
        queue.push(job)
        pump()
      })
    },
    dispose(): void {
      if (state.kind === 'disposed') return
      clearIdle()
      const dead = workerOf(state)
      if (state.kind === 'booting') clearTimeout(state.readyTimer)
      state = { kind: 'disposed' }
      const running = current
      current = undefined
      if (running !== undefined) fail(running, new WorkerPoolDisposedError())
      // 排队中的任务从没占线程：按取消结算（没人会再收它），不制造无人接的 rejection。
      for (const queued of queue.splice(0)) settle(queued, { kind: 'cancelled' })
      safeTerminate(dead)
    },
  }
}
