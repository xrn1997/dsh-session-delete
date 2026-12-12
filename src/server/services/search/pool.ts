/**
 * 检索 worker 池：一个线程复用（实测 40 会话单页 p95 比主线程逐帧快 25%，EL max 从 ~1s 降到 ~11ms）。
 *
 * 三条边界：
 * ① **取消**：每个任务一枚 4 字节 `SharedArrayBuffer` 取消位；abort 置 1，worker 在批边界干净退出并复用。
 *    只有置位后 `terminateGraceMs` 还没回话（单帧 / 单批卡死）才 `terminate` 这一个线程；不重建整池。
 * ② **故障回退**：worker 抛错 / 退出 / 超时，该任务 reject，调用方回落到主线程同步扫描；不能让整页检索失败。
 *    `scanned` 只由调用方加一次（回退不重复计）。
 * ③ **生命周期**：池由组合根的 `ctx.effect` 持有；卸载 / 重载 `dispose()` 终止线程并拒绝排队任务。
 *
 * 线程懒启动：不检索的用户不付 worker 启动成本；首个 `scan` 才 spawn。
 */
import { Worker } from 'node:worker_threads'
import type { SearchScanOutcome, SearchScanPort, SearchScanTask } from '../../adapters/ports/search-port.js'
import type { FromWorker, ScanMessage } from './scan.js'
import { CANCEL_REQUESTED, CANCEL_RUNNING } from './scan.js'

/** 只取池真正用到的那几格；测试注入假 worker 时不必实现整个 `Worker`。 */
export interface WorkerLike {
  on(event: 'message', listener: (message: unknown) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  postMessage(value: unknown): void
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
  /** 单任务硬上限：超时 terminate 并回退同步（防单帧炸弹把整页拖死）。 */
  readonly taskTimeoutMs?: number
}

interface Job {
  readonly task: SearchScanTask
  readonly cancel: Int32Array
  readonly signal: AbortSignal | undefined
  readonly resolve: (outcome: SearchScanOutcome) => void
  readonly reject: (error: unknown) => void
  abortListener?: () => void
  graceTimer?: ReturnType<typeof setTimeout>
  timeoutTimer?: ReturnType<typeof setTimeout>
}

/** 池自己造的「已取消」结论：调用方据此直接停页，不回退同步。 */
function cancelledOutcome(): SearchScanOutcome {
  return { ok: true, lastHitIndex: -1, hits: [], cancelled: true }
}

export function createSearchWorkerPool(options: SearchWorkerPoolOptions): SearchScanPort {
  const graceMs = options.terminateGraceMs ?? 150
  const timeoutMs = options.taskTimeoutMs ?? 5_000
  const makeWorker = options.workerFactory ?? ((url: URL) => new Worker(url))

  let worker: WorkerLike | undefined
  let ready = false
  let disposed = false
  let broken = false
  let crashes = 0
  let current: Job | undefined
  let readyTimer: ReturnType<typeof setTimeout> | undefined
  const queue: Job[] = []

  /** 池不可用只解释一次：之后每单都回落同步，再刷日志只是噪声。 */
  const breakPool = (reason: unknown): void => {
    if (broken) return
    broken = true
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

  const abandonWorker = (error: unknown, countsAsCrash = true): void => {
    const dead = worker
    if (readyTimer !== undefined) {
      clearTimeout(readyTimer)
      readyTimer = undefined
    }
    worker = undefined
    ready = false
    const job = current
    current = undefined
    if (job !== undefined) fail(job, error)
    void dead?.terminate()
    crashes = countsAsCrash ? crashes + 1 : 0
    if (crashes >= 2) {
      // 连续两次起不来（产物缺失 / 版本不兼容）：以后一律直接回退同步，不再每单白试。
      breakPool(error)
      for (const queued of queue.splice(0)) fail(queued, error)
      return
    }
    pump()
  }

  /** 每条消息都带发言人：超时换掉旧线程后，旧线程迟到的 `ready` / `scan-result` 不许落到新任务上。 */
  const onMessage = (source: WorkerLike, message: unknown): void => {
    if (worker !== source) return
    const parsed = message as FromWorker
    if (parsed.kind === 'ready') {
      if (readyTimer !== undefined) {
        clearTimeout(readyTimer)
        readyTimer = undefined
      }
      ready = true
      pump()
      return
    }
    const job = current
    if (job === undefined) return
    current = undefined
    crashes = 0
    settle(job, parsed.outcome)
    pump()
  }

  const spawn = (): boolean => {
    if (worker !== undefined) return true
    let next: WorkerLike
    try {
      next = makeWorker(options.workerUrl)
    } catch (error) {
      breakPool(error)
      for (const queued of queue.splice(0)) fail(queued, error)
      return false
    }
    worker = next
    ready = false
    // 不阻止进程退出：宿主关停不靠池来收尾；`dispose` 仍会 terminate。
    next.unref?.()
    // 产物缺失 / 入口静默时不回 `ready`：等不到就按一次故障换线程，调用方回落同步。
    readyTimer = setTimeout(() => {
      if (worker !== next || ready) return
      // 入口根本回不了 `ready`（产物缺失 / 静默挂起）：判池不可用，排队任务全部回落同步，不再每单重试。
      const error = new Error('检索 worker 就绪超时')
      breakPool(error)
      abandonWorker(error)
      for (const queued of queue.splice(0)) fail(queued, error)
    }, timeoutMs)
    next.on('message', (message) => onMessage(next, message))
    next.on('error', (error) => {
      if (worker !== next) return
      abandonWorker(error)
    })
    next.on('exit', (code) => {
      if (worker !== next || disposed) return
      abandonWorker(new Error(`检索 worker 退出（code ${code}）`))
    })
    return true
  }

  const hardStop = (job: Job, error: unknown): void => {
    if (current !== job) return
    // 取消超时只杀掉卡住的那一个线程；不是「产物坏了」，不累计连续故障。
    abandonWorker(error, !(job.signal?.aborted === true))
  }

  const onAbort = (job: Job): void => {
    Atomics.store(job.cancel, 0, CANCEL_REQUESTED)
    if (current !== job) {
      const at = queue.indexOf(job)
      if (at >= 0) queue.splice(at, 1)
      settle(job, cancelledOutcome())
      return
    }
    // 在跑：先给 worker 宽限，让它自己停在批边界；超了才 terminate 这一个线程。
    job.graceTimer = setTimeout(() => {
      hardStop(job, new Error('检索 worker 取消超时'))
    }, graceMs)
  }

  const start = (job: Job): void => {
    current = job
    Atomics.store(job.cancel, 0, CANCEL_RUNNING)
    job.timeoutTimer = setTimeout(() => {
      hardStop(job, new Error('检索 worker 任务超时'))
    }, timeoutMs)
    const message: ScanMessage = { kind: 'scan', task: job.task, cancel: job.cancel }
    try {
      ;(worker as WorkerLike).postMessage(message)
    } catch (error) {
      hardStop(job, error)
    }
  }

  function pump(): void {
    if (disposed || broken || current !== undefined) return
    const job = queue[0]
    if (job === undefined) return
    if (job.signal?.aborted === true) {
      queue.shift()
      settle(job, cancelledOutcome())
      pump()
      return
    }
    if (worker === undefined) {
      if (!spawn()) {
        queue.shift()
        fail(job, new Error('检索 worker 不可用'))
        return
      }
      return
    }
    if (!ready) return
    queue.shift()
    start(job)
  }

  return {
    scan(task: SearchScanTask, signal?: AbortSignal): Promise<SearchScanOutcome> {
      if (disposed || broken) return Promise.reject(new Error('检索 worker 池不可用'))
      if (signal?.aborted === true) return Promise.resolve(cancelledOutcome())
      return new Promise<SearchScanOutcome>((resolve, reject) => {
        const job: Job = {
          task,
          cancel: new Int32Array(new SharedArrayBuffer(4)),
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
      if (disposed) return
      disposed = true
      const dead = worker
      worker = undefined
      ready = false
      const running = current
      current = undefined
      if (running !== undefined) fail(running, new Error('检索 worker 池已关闭'))
      // 排队中的任务从没占线程：按取消结算（没人会再收它），不制造无人接的 rejection。
      for (const queued of queue.splice(0)) settle(queued, cancelledOutcome())
      void dead?.terminate()
    },
  }
}
