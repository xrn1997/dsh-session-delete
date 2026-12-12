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
  const task = message.task
  const previewIndex = task.previewIndex
  const outcome =
    previewIndex === undefined
      ? 'events' in task
        ? scanEvents(task, cancelled)
        : scanRaw(task, cancelled)
      : previewOutcome(task, previewIndex)
  reply({ kind: 'scan-result', outcome: cancelled() ? { ...outcome, cancelled: true } : outcome })
})

reply({ kind: 'ready' })

/** 预览成功/失败的信封只写一遍；两档只差读哪一份正文。 */
function previewOutcome(task: ScanRawTask | ScanEventsTask, previewIndex: number): SearchScanOutcome {
  const read = 'events' in task ? readEventsPreview({ ...task, previewIndex }) : readPreview({ ...task, previewIndex })
  return read.ok
    ? { ok: true, lastHitIndex: -1, hits: [], preview: read.preview }
    : { ok: false, lastHitIndex: -1, hits: [], previewError: read.reason }
}
