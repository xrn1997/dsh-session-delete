/**
 * 一条会话的扫描真身：逐帧 walker + 抽取器 + 命中构造。worker 与主线程回退**共用这一份**，
 * 两条路的 `hits` / `lastHitIndex` / `ok` 必须逐字相同（否则「worker 崩了回落同步」会换一套结果）。
 * 检索的两道字节/正文字数预算与主线程↔worker 的线形也住本文件：搜索域里只要「一份值」的东西都收在这里。
 */
import { walkSessionLog } from '../log/session-log.js'
import { createMessageExtractor } from '../trash/search-corpus.js'
import { findRanges, snippetOf } from '../trash/search-text.js'
import type {
  ScanEventsTask,
  ScanRawTask,
  SearchScanOutcome,
  SearchScanTask,
  SearchScanTaskBase,
} from '../../adapters/ports/search-port.js'
import type { SearchBodyHitWire } from '../../../shared/wire.js'

/**
 * 检索的两道预算闸（数值只在 2026-12 的实测基线上定过，别在第二个地方再写一遍）。
 *
 * `SEARCH_MAX_LOG_BYTES` 是**压缩字节**闸：超过就不解，直接判超限。
 * `SEARCH_MAX_TEXT_CHARS` 是**解压后正文**闸（UTF-16 码元）：压缩比可以很高，字节闸兜不住解压后的量。
 * `verbs/search.ts` 与 `search/scan.ts`（worker 内）必须用同一对值，否则 worker 回落同步会换一套结论。
 */

/** 单条日志的压缩字节上限（32 MiB）。 */
export const SEARCH_MAX_LOG_BYTES = 32 * 1024 * 1024
/** 单条会话解压后正文的上限（8M UTF-16 码元）。 */
export const SEARCH_MAX_TEXT_CHARS = 8_000_000

/** 正文命中摘录的开窗宽度（字符）：回收站与归档、worker 与主线程共用这一份。 */
export const BODY_SNIPPET = { before: 60, after: 90 } as const

/** 主线程 → worker：扫一条会话。`cancel` 与主线程共享，不要复制。 */
export interface ScanMessage {
  readonly kind: 'scan'
  readonly task: SearchScanTask
  readonly cancel: Int32Array
}

/** worker → 主线程：池已就绪（worker 文件求值完成）。 */
export interface ReadyMessage {
  readonly kind: 'ready'
}

/** worker → 主线程：一条会话的结论。`cancelled` 说明取消位置过 1。 */
export interface ResultMessage {
  readonly kind: 'scan-result'
  readonly outcome: SearchScanOutcome
}

export type FromWorker = ReadyMessage | ResultMessage

/** 取消位的两个取值；别在边界上写别的数。 */
export const CANCEL_RUNNING = 0
export const CANCEL_REQUESTED = 1

interface Collector {
  readonly hits: SearchBodyHitWire[]
  readonly extractor: ReturnType<typeof createMessageExtractor>
  lastHitIndex(): number
}

/** 命中构造只写一份：日志任务与事件任务都从这里拿抽取器与命中数组。 */
function createCollector(task: SearchScanTaskBase): Collector {
  const hits: SearchBodyHitWire[] = []
  let lastHitIndex = -1
  const extractor = createMessageExtractor(
    (message) => {
      if (message.index <= task.afterMessageIndex) return
      if (findRanges(message.text, task.query).length === 0) return
      const snippet = snippetOf(message.text, task.query, BODY_SNIPPET.before, BODY_SNIPPET.after)
      lastHitIndex = message.index
      hits.push({
        rowId: task.rowId,
        groupId: task.groupId,
        kind: 'body',
        role: message.role,
        time: message.time,
        messageIndex: message.index,
        snippet: snippet.text,
        ranges: snippet.ranges,
        isChild: task.rowId !== task.groupId,
      })
      if (hits.length >= task.limit) return false
      return
    },
    { maxChars: SEARCH_MAX_TEXT_CHARS },
  )
  return { hits, extractor, lastHitIndex: () => lastHitIndex }
}

/** 扫一条日志；`shouldStop` 由 walker 在帧边界与每条记录之间问（取消位的唯一读点）。 */
export function scanRaw(task: ScanRawTask, shouldStop?: () => boolean): SearchScanOutcome {
  const collector = createCollector(task)
  const { extractor, hits } = collector
  try {
    walkSessionLog(
      task.raw,
      (record) => {
        extractor.feed(record)
        // 预算已经确定溢出：不必再解后面的帧。
        if (extractor.isExhausted()) return false
        return
      },
      shouldStop === undefined ? {} : { shouldStop },
    )
  } catch {
    return { ok: false, lastHitIndex: collector.lastHitIndex(), hits: [], reason: 'unreadable' }
  }
  if (!extractor.finish().ok)
    return { ok: false, lastHitIndex: collector.lastHitIndex(), hits: [], reason: 'too-large' }
  return { ok: true, lastHitIndex: collector.lastHitIndex(), hits }
}

/** 扫一条宿主事件流（归档档）：事件已在内存里，抽取与命中构造与 {@link scanRaw} 同一份。 */
export function scanEvents(task: ScanEventsTask, shouldStop?: () => boolean): SearchScanOutcome {
  const collector = createCollector(task)
  for (const event of task.events) {
    collector.extractor.feed(event)
    if (collector.extractor.isExhausted()) break
    if (shouldStop?.() === true) break
  }
  if (!collector.extractor.finish().ok)
    return { ok: false, lastHitIndex: collector.lastHitIndex(), hits: [], reason: 'too-large' }
  return { ok: true, lastHitIndex: collector.lastHitIndex(), hits: collector.hits }
}
