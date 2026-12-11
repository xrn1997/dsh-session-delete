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
import type { ScanEventsTask, ScanRawTask, SearchScanOutcome } from '../../adapters/ports/search-port.js'

function reply(message: FromWorker): void {
  parentPort?.postMessage(message)
}

parentPort?.on('message', (message: ScanMessage) => {
  const cancelled = (): boolean => Atomics.load(message.cancel, 0) === CANCEL_REQUESTED
  const outcome =
    'events' in message.task
      ? message.task.previewIndex === undefined
        ? scanEvents(message.task, cancelled)
        : eventsPreviewOutcome(message.task.previewIndex, message.task)
      : message.task.previewIndex === undefined
        ? scanRaw(message.task, cancelled)
        : previewOutcome(message.task.previewIndex, message.task)
  reply({ kind: 'scan-result', outcome: cancelled() ? { ...outcome, cancelled: true } : outcome })
})

reply({ kind: 'ready' })

function previewOutcome(previewIndex: number, task: ScanRawTask): SearchScanOutcome {
  const read = readPreview({ ...task, previewIndex })
  return read.ok
    ? { ok: true, lastHitIndex: -1, hits: [], preview: read.preview }
    : { ok: false, lastHitIndex: -1, hits: [], previewError: read.reason }
}

function eventsPreviewOutcome(previewIndex: number, task: ScanEventsTask): SearchScanOutcome {
  const read = readEventsPreview({ ...task, previewIndex })
  return read.ok
    ? { ok: true, lastHitIndex: -1, hits: [], preview: read.preview }
    : { ok: false, lastHitIndex: -1, hits: [], previewError: read.reason }
}
