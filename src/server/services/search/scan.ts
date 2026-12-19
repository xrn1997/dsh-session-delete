/**
 * 日志和事件流共用命中构造，线程池不可用时主线程调用同一份实现，保证预算、命中与翻页判据一致。
 * 单任务超时、崩溃或克隆失败时禁止同步重跑，避免把同一故障带到主线程（ADR-0128）。
 */
import { walkSessionLog } from '../log/session-log.js'
import { createMessageExtractor, type MessageExtractor } from '../trash/search-corpus.js'
import { findFirstRange, snippetOfFirst } from '../trash/search-text.js'
import type { ScanBodyTask, SearchScanOutcome, SearchScanTask } from '../../adapters/ports/search-port.js'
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

/** 热路径字节过滤针：只解码/JSON.parse 可能为 `user/message`、`assistant/message` 或 `command/run` 的行。 */
const MESSAGE_LINE_NEEDLES: readonly Buffer[] = [Buffer.from('/message"', 'utf8'), Buffer.from('command/run"', 'utf8')]

/** 扫描和预览共用的请求。取消位与主线程共享，不要复制。 */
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
  readonly extractor: MessageExtractor
  lastHitIndex(): number
  hasMore(): boolean
}

/** 命中构造只写一份：日志任务与事件任务都从这里拿抽取器与命中数组。 */
function createCollector(task: ScanBodyTask): Collector {
  const hits: SearchBodyHitWire[] = []
  let lastHitIndex = -1
  let more = false
  const extractor = createMessageExtractor(
    (message) => {
      if (message.index <= task.afterMessageIndex) return
      const first = findFirstRange(message.text, task.query)
      if (first === undefined) return
      if (task.limit <= 0 || hits.length >= task.limit) {
        more = true
        return false
      }
      const snippet = snippetOfFirst(message.text, task.query, first, BODY_SNIPPET.before, BODY_SNIPPET.after)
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
      return
    },
    { maxChars: SEARCH_MAX_TEXT_CHARS },
  )
  return { hits, extractor, lastHitIndex: () => lastHitIndex, hasMore: () => more }
}

/** 扫描和预览共用一份遍历。取消与超限都不交回半本命中，日志在帧和记录之间、归档在事件之间停。 */
export function collectSearch(
  task: SearchScanTask,
  extractor: MessageExtractor,
  shouldStop?: () => boolean,
): 'ok' | 'cancelled' | 'unreadable' | 'too-large' {
  if (shouldStop?.() === true) return 'cancelled'
  try {
    if ('events' in task) {
      for (const event of task.events) {
        if (shouldStop?.() === true) return 'cancelled'
        extractor.feed(event)
        if (extractor.isExhausted()) break
      }
    } else {
      walkSessionLog(
        task.raw,
        (record) => {
          extractor.feed(record)
          return extractor.isExhausted() ? false : undefined
        },
        { lineContains: MESSAGE_LINE_NEEDLES, ...(shouldStop === undefined ? {} : { shouldStop }) },
      )
    }
  } catch {
    return shouldStop?.() === true ? 'cancelled' : 'unreadable'
  }
  if (shouldStop?.() === true) return 'cancelled'
  return extractor.finish().ok ? 'ok' : 'too-large'
}

export function scanBody(task: ScanBodyTask, shouldStop?: () => boolean): SearchScanOutcome {
  const collector = createCollector(task)
  const result = collectSearch(task, collector.extractor, shouldStop)
  if (result === 'cancelled') return { kind: 'cancelled' }
  if (result !== 'ok') return { kind: 'skipped', reason: result }
  return { kind: 'hits', lastHitIndex: collector.lastHitIndex(), hits: collector.hits, hasMore: collector.hasMore() }
}
