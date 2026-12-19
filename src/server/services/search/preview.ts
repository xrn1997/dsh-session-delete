/**
 * 命中预览的**唯一构造**：主线程回退与 worker 共用这一份（三格窗口 + 命中序号）。
 * 流式抽取只留 `target ± 1` 三槽与命中序号表（O(1) 消息内存，不将整本会话驻留堆中）。
 */
import { walkSessionLog } from '../log/session-log.js'
import { createMessageExtractor } from '../trash/search-corpus.js'
import { findFirstRange, snippetOf, windowOf } from '../trash/search-text.js'
import type { SearchPreviewMessageWire, SearchPreviewWire } from '../../../shared/wire.js'
import type { PreviewEventsTask, PreviewRawTask } from '../../adapters/ports/search-port.js'
import { MESSAGE_LINE_NEEDLES, SEARCH_MAX_TEXT_CHARS } from './scan.js'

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

function assembleWindowPreview(
  rowId: string,
  groupId: string,
  query: string,
  messageIndex: number,
  hitIndices: readonly number[],
  previous: PreviewMessage | undefined,
  hit: PreviewMessage | undefined,
  next: PreviewMessage | undefined,
): SearchPreviewWire | null {
  const hitIndex = hitIndices.indexOf(messageIndex)
  if (hitIndex < 0 || hit === undefined) return null

  const hitWindow = windowOf(hit.text, query, 300, 300)
  const messagesOut: SearchPreviewMessageWire[] = []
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
    hitCount: hitIndices.length,
    previousHitMessageIndex: hitIndices[hitIndex - 1] ?? null,
    nextHitMessageIndex: hitIndices[hitIndex + 1] ?? null,
    messages: messagesOut,
  }
}

/** 预览三格窗口 + 命中序号（供数组输入复用）；`null` = 这个下标不是本次查询的命中或越界。 */
export function buildPreview(
  rowId: string,
  groupId: string,
  messages: readonly PreviewMessage[],
  query: string,
  messageIndex: number,
): SearchPreviewWire | null {
  const hitIndices: number[] = []
  for (const message of messages) {
    if (findFirstRange(message.text, query) !== undefined) hitIndices.push(message.index)
  }
  return assembleWindowPreview(
    rowId,
    groupId,
    query,
    messageIndex,
    hitIndices,
    messages[messageIndex - 1],
    messages[messageIndex],
    messages[messageIndex + 1],
  )
}

function createPreviewCollector(query: string, previewIndex: number) {
  const hitIndices: number[] = []
  let previous: PreviewMessage | undefined
  let target: PreviewMessage | undefined
  let next: PreviewMessage | undefined
  const extractor = createMessageExtractor(
    (message) => {
      if (findFirstRange(message.text, query) !== undefined) hitIndices.push(message.index)
      if (message.index === previewIndex - 1) previous = message
      else if (message.index === previewIndex) target = message
      else if (message.index === previewIndex + 1) next = message
    },
    { maxChars: SEARCH_MAX_TEXT_CHARS },
  )
  return {
    extractor,
    finish(rowId: string, groupId: string): PreviewRead {
      if (!extractor.finish().ok) return { ok: false, reason: 'too-large' }
      const preview = assembleWindowPreview(rowId, groupId, query, previewIndex, hitIndices, previous, target, next)
      return preview === null ? { ok: false, reason: 'bad-index' } : { ok: true, preview }
    },
  }
}

/** 预览任务的真身：整本逐帧解码 + 流式 3 槽抽取 + 构造（O(1) 消息内存）。 */
export function readPreview(task: PreviewRawTask): PreviewRead {
  const collector = createPreviewCollector(task.query, task.previewIndex)
  try {
    walkSessionLog(
      task.raw,
      (record) => {
        collector.extractor.feed(record)
        return collector.extractor.isExhausted() ? false : undefined
      },
      { lineContains: MESSAGE_LINE_NEEDLES },
    )
  } catch {
    return { ok: false, reason: 'unreadable' }
  }
  return collector.finish(task.rowId, task.groupId)
}

/** 归档档的预览：事件已在内存里，不读文件、不解压；抽取与窗口构造与日志预览同一份。 */
export function readEventsPreview(task: PreviewEventsTask): PreviewRead {
  const collector = createPreviewCollector(task.query, task.previewIndex)
  for (const event of task.events) {
    collector.extractor.feed(event)
    if (collector.extractor.isExhausted()) break
  }
  return collector.finish(task.rowId, task.groupId)
}
