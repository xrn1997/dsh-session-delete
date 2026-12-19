/**
 * 检索 worker 的入口（产物 `lib/search-worker.js`，由同一个 tsdown 配置的第二个 entry 出）。
 *
 * 同一个 `ScanMessage` 按任务模式和载荷选处理函数，结果统一回 `scan-result`（ADR-0128）。
 * 扫描与预览在遍历时共同检查取消位，回包前再确认一次。
 */
import { parentPort } from 'node:worker_threads'
import type { FromWorker, ScanMessage } from './scan.js'
import { CANCEL_REQUESTED, scanBody } from './scan.js'
import { readPreview } from './preview.js'
import type { SearchScanOutcome } from '../../adapters/ports/search-port.js'

function reply(message: FromWorker): void {
  parentPort?.postMessage(message)
}

parentPort?.on('message', (message: ScanMessage) => {
  const cancelled = (): boolean => Atomics.load(message.cancel, 0) === CANCEL_REQUESTED
  const { task } = message
  let outcome: SearchScanOutcome
  try {
    outcome = task.mode === 'scan' ? scanBody(task, cancelled) : readPreview(task, cancelled)
  } catch {
    outcome =
      task.mode === 'preview'
        ? { kind: 'preview-error', reason: 'unreadable' }
        : { kind: 'skipped', reason: 'unreadable' }
  }
  reply({ kind: 'scan-result', outcome: cancelled() ? { kind: 'cancelled' } : outcome })
})

reply({ kind: 'ready' })
