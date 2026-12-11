/**
 * 命中预览的**唯一构造**：主线程回退与 worker 共用这一份（消息序列 + 三格窗口 + 命中序号）。
 * worker 只把结果发回去，不在协议里另抄一套窗口逻辑。
 */
import { walkSessionLog } from '../log/session-log.js'
import { createMessageExtractor } from '../trash/search-corpus.js'
import { findRanges, snippetOf, windowOf } from '../trash/search-text.js'
import type { SearchPreviewMessageWire, SearchPreviewWire } from '../../../shared/wire.js'
import type { ScanEventsTask, ScanRawTask } from '../../adapters/ports/search-port.js'
import { SEARCH_MAX_TEXT_CHARS } from './scan.js'

type PreviewMessage = {
  readonly index: number
  readonly role: 'user' | 'assistant'
  readonly time: number
  readonly text: string
}

/** 预览结论：坏下标是用户输入问题，超限/读不出是这一条会话的问题，调用方各自翻译成原文。 */
export type PreviewRead =
  | { readonly ok: true; readonly preview: SearchPreviewWire }
  | { readonly ok: false; readonly reason: 'bad-index' | 'too-large' | 'unreadable' }

/** 预览三格窗口 + 命中序号；`null` = 这个下标不是本次查询的命中或越界。 */
export function buildPreview(
  rowId: string,
  groupId: string,
  messages: readonly PreviewMessage[],
  query: string,
  messageIndex: number,
): SearchPreviewWire | null {
  const hitMessages = messages.filter((message) => findRanges(message.text, query).length > 0)
  const hitIndex = hitMessages.findIndex((message) => message.index === messageIndex)
  if (hitIndex < 0) return null
  const hit = messages[messageIndex]
  if (hit === undefined) return null

  // 命中格用 `windowOf`（两端不补省略号）：省略号会被误读成正文本身带截断标记，截断与否由 `truncated` 说。
  const hitWindow = windowOf(hit.text, query, 300, 300)
  const messagesOut: SearchPreviewMessageWire[] = []
  const previous = messages[hit.index - 1]
  if (previous !== undefined) {
    // 邻句按前缀截断，不传 query——否则邻句也含关键词时会被重定位裁掉开头。
    const sliced = snippetOf(previous.text, '', 0, 200)
    messagesOut.push({
      messageIndex: previous.index,
      role: previous.role,
      time: previous.time,
      text: sliced.text,
      truncated: sliced.truncated,
      isHit: false,
      ranges: [],
    })
  }
  messagesOut.push({
    messageIndex: hit.index,
    role: hit.role,
    time: hit.time,
    text: hitWindow.text,
    truncated: hitWindow.truncated,
    isHit: true,
    ranges: hitWindow.ranges,
  })
  const next = messages[hit.index + 1]
  if (next !== undefined) {
    const sliced = snippetOf(next.text, '', 0, 200)
    messagesOut.push({
      messageIndex: next.index,
      role: next.role,
      time: next.time,
      text: sliced.text,
      truncated: sliced.truncated,
      isHit: false,
      ranges: [],
    })
  }
  return {
    groupId,
    rowId,
    hitIndex,
    hitCount: hitMessages.length,
    // 相邻命中按**整条会话**的命中序指路：导航不依赖搜索结果页加载了几条（分页是传输层细节）。
    previousHitMessageIndex: hitMessages[hitIndex - 1]?.index ?? null,
    nextHitMessageIndex: hitMessages[hitIndex + 1]?.index ?? null,
    messages: messagesOut,
  }
}

/** 预览任务的真身：整本逐帧解码 + 抽取 + 构造。worker 与同步回退共用，结果必须逐字相同。 */
export function readPreview(task: ScanRawTask & { readonly previewIndex: number }): PreviewRead {
  const messages: PreviewMessage[] = []
  const extractor = createMessageExtractor(
    (message) => {
      messages.push(message)
    },
    { maxChars: SEARCH_MAX_TEXT_CHARS },
  )
  try {
    walkSessionLog(task.raw, (record) => {
      extractor.feed(record)
      if (extractor.isExhausted()) return false
    })
  } catch {
    return { ok: false, reason: 'unreadable' }
  }
  return finishPreview(task, messages, extractor)
}

/** 归档档的预览：事件已在内存里，不读文件、不解压；抽取与窗口构造与日志预览同一份。 */
export function readEventsPreview(task: ScanEventsTask & { readonly previewIndex: number }): PreviewRead {
  const messages: PreviewMessage[] = []
  const extractor = createMessageExtractor(
    (message) => {
      messages.push(message)
    },
    { maxChars: SEARCH_MAX_TEXT_CHARS },
  )
  for (const event of task.events) {
    extractor.feed(event)
    if (extractor.isExhausted()) break
  }
  return finishPreview(task, messages, extractor)
}

function finishPreview(
  task: { readonly rowId: string; readonly groupId: string; readonly query: string; readonly previewIndex: number },
  messages: readonly PreviewMessage[],
  extractor: ReturnType<typeof createMessageExtractor>,
): PreviewRead {
  if (!extractor.finish().ok) return { ok: false, reason: 'too-large' }
  const preview = buildPreview(task.rowId, task.groupId, messages, task.query, task.previewIndex)
  return preview === null ? { ok: false, reason: 'bad-index' } : { ok: true, preview }
}
