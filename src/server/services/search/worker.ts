/**
 * 检索 worker 的入口（产物 `lib/search-worker.js`，由同一个 tsdown 配置的第二个 entry 出）。
 *
 * 它只做一件事：收 `ScanMessage`，调与主线程回退**同一份** {@link scanRaw}，把结论发回去。
 * 取消位在每个批边界读；置位后 `scanRaw` 停下，worker 线程留在池里等下一单（不重建）。
 */
import { parentPort } from 'node:worker_threads'
import type { FromWorker, ScanMessage } from './scan.js'
import { CANCEL_REQUESTED } from './scan.js'
import { scanEvents, scanRaw } from './scan.js'
import { readEventsPreview, readPreview } from './preview.js'
import type { PreviewTask, SearchScanOutcome } from '../../adapters/ports/search-port.js'

function reply(message: FromWorker): void {
  parentPort?.postMessage(message)
}

parentPort?.on('message', (message: ScanMessage) => {
  const cancelled = (): boolean => Atomics.load(message.cancel, 0) === CANCEL_REQUESTED
  const task = message.task
  try {
    const outcome =
      task.mode === 'scan'
        ? 'events' in task
          ? scanEvents(task, cancelled)
          : scanRaw(task, cancelled)
        : previewOutcome(task)
    reply({
      kind: 'scan-result',
      outcome: task.mode === 'scan' && cancelled() ? { kind: 'cancelled' } : outcome,
    })
  } catch {
    reply({
      kind: 'scan-result',
      outcome:
        task.mode === 'preview'
          ? { kind: 'preview-error', reason: 'unreadable' }
          : cancelled()
            ? { kind: 'cancelled' }
            : { kind: 'skipped', reason: 'unreadable' },
    })
  }
})

reply({ kind: 'ready' })

/** 预览成功/失败的信封只写一遍；两档只差读哪一份正文。 */
function previewOutcome(task: PreviewTask): SearchScanOutcome {
  const read = 'events' in task ? readEventsPreview(task) : readPreview(task)
  return read.ok ? { kind: 'preview', preview: read.preview } : { kind: 'preview-error', reason: read.reason }
}
