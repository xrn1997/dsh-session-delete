/**
 * 单条会话 Markdown 导出（回收站 `/export` 与归档 `/archive-export` 共用）：
 * 读整本会话日志（不分页、不沿用详情单块上限），按 `dialogue`（仅用户与助手）或
 * `full`（含思考、工具调用、系统与压缩摘要）输出 Markdown，工作步骤使用内嵌 HTML 折叠。
 *
 * 读取沿用整本上限 `MAX_SESSION_LOG_BYTES`。仅超出全文预算 `MAX_EXPORT_CHARS` 时置 `truncated: true`。
 * `full` 模式下工具参数和结果各受 `MAX_EXPORT_TOOL_CHARS` 限制，单项截断只在对应段落标明。
 */
import type { ExportMode } from '../../../shared/routes.js'
import type { ExportMarkdownWire, TrashDetailAttachmentWire } from '../../../shared/wire.js'
import type { CoreDeps } from '../../deps.js'
import { failureText, verbErrorText } from '../../errors.js'
import { bareSessionId } from '../domain/closure.js'
import { walkSessionLog, type SessionRecord } from '../log/session-log.js'
import { readArchiveLog } from './archive-detail.js'
import { clip, type DetailDeps } from './detail-blocks.js'
import { createSessionEventFold, visitHostSession } from './detail-fold.js'
import { readTrashEntryLog } from './detail-read.js'

/** 导出正文总字符上限（约 10M 字符），防巨型会话撑爆 JSON 序列化或浏览器 Blob。 */
export const MAX_EXPORT_CHARS = 10_000_000
/** `full` 模式下单条工具参数或结果的字符上限（对话正文不吃这一刀）。 */
export const MAX_EXPORT_TOOL_CHARS = 64_000

export interface ExportLimits {
  readonly maxChars?: number
  readonly maxToolChars?: number
}

interface ExportTextBlock {
  readonly kind: 'user' | 'assistant' | 'reasoning' | 'system' | 'compaction'
  readonly time: number
  readonly text: string
  readonly attachments: readonly TrashDetailAttachmentWire[]
}

interface ExportInjectionBlock {
  readonly kind: 'injection'
  readonly time: number
  readonly sourceKind: string
  readonly text: string
  readonly attachments: readonly TrashDetailAttachmentWire[]
}

interface ExportToolBlock {
  readonly kind: 'tool'
  readonly time: number
  readonly callId: string
  readonly name: string
  status: 'ok' | 'error' | 'unfinished'
  readonly args: string
  readonly argsTruncated: boolean
  result: string
  resultTruncated: boolean
  attachments: readonly TrashDetailAttachmentWire[]
}

type ExportBlock = ExportTextBlock | ExportInjectionBlock | ExportToolBlock

export interface MarkdownExportContext {
  readonly source: 'trash' | 'archive'
  readonly sessionId: string
  readonly fallbackTitle?: string
  readonly deletedAt?: number
}

interface ExportFold {
  add(record: SessionRecord): void
  finish(ctx: MarkdownExportContext): ExportMarkdownWire
}

function utcTime(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  return Number.isNaN(date.getTime())
    ? ''
    : date
        .toISOString()
        .replace('T', ' ')
        .replace(/(?:\.000)?Z$/u, '')
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb.toFixed(1)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(1)} MB`
  return `${(mb / 1024).toFixed(2)} GB`
}

function inlineCode(text: string): string {
  const flat = text.replace(/\r\n?|\n/gu, ' ')
  let maxRun = 0
  for (const match of flat.matchAll(/`+/gu)) {
    if (match[0].length > maxRun) maxRun = match[0].length
  }
  const fence = '`'.repeat(maxRun + 1)
  const needsPad =
    flat.startsWith('`') ||
    flat.endsWith('`') ||
    (flat.length > 0 && flat.startsWith(' ') && flat.endsWith(' ') && flat.trim() !== '')
  return needsPad ? `${fence} ${flat} ${fence}` : `${fence}${flat}${fence}`
}

function formatAttachments(attachments: readonly TrashDetailAttachmentWire[], format: 'markdown' | 'html'): string {
  if (attachments.length === 0) return ''
  const lines = attachments.map((item) => {
    const label = item.name !== undefined && item.name !== '' ? item.name : item.attachmentId.slice(0, 19)
    const info = `${item.kind === 'image' ? 'Image' : 'File'} · ${formatBytes(item.bytes)}`
    return format === 'html'
      ? `<li><code>${escapeSummary(label)}</code> · ${info}</li>`
      : `- ${inlineCode(label)} · ${info}`
  })
  return format === 'html' ? `<ul>\n${lines.join('\n')}\n</ul>` : lines.join('\n')
}

function escapeHtml(text: string): string {
  return text.replace(/[<>&]/gu, (ch) => (ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : '&amp;'))
}

function escapeSummary(text: string): string {
  return escapeHtml(text.replace(/\r\n?|\n/gu, ' '))
}

/** Markdown 的行内代码按字面显示实体，只转义代码外的标签和 &。 */
function markdownTitle(title: string): string {
  // 只有两端的反引号串等长才配对，较短的反引号仍是代码的一部分。
  const codeOrSpecial = /(?<![\\`])(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|[<>&]/gu
  return title
    .replace(/\r\n?|\n/gu, ' ')
    .replace(codeOrSpecial, (part) => (part.startsWith('`') ? part : escapeHtml(part)))
}

/** 回复可能中途停止。按开头的符号与长度补齐围栏，避免后续步骤、附件和页脚被当成代码。 */
function closeCodeFence(text: string): string {
  if (!text.includes('```') && !text.includes('~~~')) return text
  let fence = ''
  let prefix = ''
  let itemWidth = 0
  let htmlEnd: RegExp | undefined
  for (const [, line = ''] of text.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/gu)) {
    // 列表项和围栏同一行开始时，退回列表外的正文会自然结束这段代码。
    if (fence !== '' && itemWidth > 0 && /\S/u.test(line.slice(0, itemWidth))) fence = ''
    if (fence !== '') {
      const end = /^ {0,3}(`+|~+)[ \t]*$/u.exec(line.slice(itemWidth))?.[1]
      if (end?.startsWith(fence)) fence = ''
      continue
    }
    // HTML 块中的示例不是新围栏。pre 等原始文本块可跨空行，其余标签块遇空行结束。
    if (htmlEnd === undefined) {
      if (/^ {0,3}<(?:pre|script|style|textarea)\b/iu.test(line)) htmlEnd = /<\/(?:pre|script|style|textarea)>/iu
      else if (/^ {0,3}<!--/u.test(line)) htmlEnd = /-->/u
      else if (/^ {0,3}<\/?[a-z][^>]*>[ \t]*$/iu.test(line)) htmlEnd = /^[ \t]*$/u
    }
    if (htmlEnd !== undefined) {
      if (htmlEnd.test(line)) htmlEnd = undefined
      continue
    }
    const start = /^( {0,3}(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?)(`{3,}|~{3,})(.*)$/u.exec(line)
    if (start === null) continue
    const [, before = '', marker = '', info = ''] = start
    if (marker.startsWith('`') && info.includes('`')) continue
    prefix = before
    itemWidth = before.trim() === '' ? 0 : before.length
    fence = marker
  }
  // 对齐开头的缩进，否则列表内的结束行会在列表外另开一段代码。
  return fence === '' || itemWidth > 0 ? text : `${text}\n${prefix}${fence}`
}

/**
 * Typora 在空行处拆开 HTML 块，块内不解析 Markdown。让每一步从 <details> 到 </details>
 * 都是连续的 HTML，只有步骤之间留空行。日志里的标签只能作为文本显示。
 */
function renderDetails(summary: string, parts: string[], attachments: readonly TrashDetailAttachmentWire[]): string {
  return [
    '<details>',
    `<summary>${escapeSummary(summary)}</summary>`,
    ...parts,
    formatAttachments(attachments, 'html'),
    '</details>',
  ]
    .filter((part) => part !== '')
    .join('\n')
}

function toolSection(label: 'Arguments' | 'Result', text: string, truncated: boolean): string {
  // pre 保留缩进。用换行实体保留输出中的空行，不让它们截断外层折叠。
  const code = escapeHtml(text).replace(/\r\n?|\n/gu, '&#10;')
  const note = truncated ? `\n<p><em>(${label.toLowerCase()} truncated)</em></p>` : ''
  return `<p><strong>${label}</strong></p>\n<pre><code>${code}</code></pre>${note}`
}

const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu

/** 导出文件名消毒：替换非法/控制/双向覆盖字符，剥离首尾空白与点，规避 Windows 保留设备名并补 `.md`。 */
export function safeExportFilename(title: string, sessionId: string): string {
  const clean = Array.from(title.trim())
    .slice(0, 60)
    .join('')
    // eslint-disable-next-line no-control-regex -- 文件名消毒必须匹配并替换控制字符、双向控制符与孤立代理项。
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\uD800-\uDFFF]/gu, '_')
    .replace(/\s+/gu, ' ')
    .replace(/^[\s.]+|[\s.]+$/gu, '')
  const shortId = bareSessionId(sessionId)
    .replace(/[^A-Za-z0-9_-]/gu, '')
    .slice(0, 8)
  const rawStem =
    clean === ''
      ? shortId === ''
        ? 'session'
        : shortId
      : shortId !== '' && !clean.toLowerCase().includes(shortId.toLowerCase())
        ? `${clean}-${shortId}`
        : clean
  const head = rawStem.split('.')[0] ?? ''
  const safeStem = WINDOWS_RESERVED_NAME.test(head) ? `session-${rawStem}` : rawStem
  return `${safeStem}.md`
}

function renderBlock(block: ExportBlock, userTurn: number, day: string): string {
  const time = utcTime(block.time)
  const stamp = time.startsWith(`${day} `) ? time.slice(day.length + 1) : time
  const at = stamp === '' ? '' : ` · ${stamp}`
  switch (block.kind) {
    case 'user':
    case 'assistant': {
      const body = [closeCodeFence(block.text), formatAttachments(block.attachments, 'markdown')]
        .filter((part) => part !== '')
        .join('\n\n')
      if (block.kind === 'assistant') {
        const label = stamp === '' ? '**Assistant**' : `**Assistant** · *${stamp}*`
        return `${label}\n\n${body}`
      }
      // 引用中的空行也要带 >，否则后续的列表、代码或附件会跳出提问。
      const quote = `> ${body.replace(/\r\n?|\n/gu, '\n> ')}`.replace(/^> $/gmu, '>')
      return `## User #${String(userTurn).padStart(2, '0')}${at}\n\n${quote}`
    }
    case 'tool': {
      const name = block.name === '' ? 'tool' : block.name
      const summary = `Tool: ${name} (${block.status})${at}`
      const sections: string[] = []
      if (block.args !== '') {
        sections.push(toolSection('Arguments', block.args, block.argsTruncated))
      }
      if (block.result !== '') {
        sections.push(toolSection('Result', block.result, block.resultTruncated))
      } else if (block.status === 'unfinished') {
        sections.push('<p><em>(no result recorded)</em></p>')
      }
      return renderDetails(summary, sections, block.attachments)
    }
    case 'reasoning':
    case 'injection':
    case 'system':
    case 'compaction': {
      const label =
        block.kind === 'injection'
          ? `Context injection: ${block.sourceKind || 'other'}`
          : { reasoning: 'Reasoning', system: 'System', compaction: 'Compaction summary' }[block.kind]
      const body = block.text === '' ? '' : `<p>${escapeHtml(block.text).replace(/\r\n?|\n/gu, '<br>')}</p>`
      return renderDetails(label + at, [body], block.attachments)
    }
  }
}

/** 按整块排入正文。确认超限后才为提示回退，避免最后几条短消息明明放得下却被提前截掉。 */
function renderDocument(header: string, blocks: readonly ExportBlock[], day: string, footer: string, maxChars: number) {
  const chunks: string[] = []
  let remaining = maxChars - header.length - footer.length - 1 // 文件末尾换行
  let userTurn = 0
  for (const block of blocks) {
    // 多行提问加引用、折叠正文转义都只会变长，超大块先按原文判掉。
    if (remaining < 0 || (block.kind !== 'tool' && block.text.length > remaining)) break
    if (block.kind === 'user') userTurn += 1
    const chunk = `\n\n${renderBlock(block, userTurn, day)}`
    if (chunk.length > remaining) break
    chunks.push(chunk)
    remaining -= chunk.length
  }

  const truncated = remaining < 0 || chunks.length < blocks.length
  const notice = truncated ? '\n\n---\n\n> **Export truncated** · Output reached the size limit.' : ''
  while (remaining < notice.length) {
    const last = chunks.pop()
    if (last === undefined) break
    remaining += last.length
  }
  // 只有标题和会话信息本身超限时才需要裁字，不切开消息里的代码围栏和折叠标签。
  const content = header + chunks.join('') + footer
  const markdown = `${clip(content, maxChars - notice.length - 1).text}${notice}\n`
  return { markdown, truncated }
}

/** 逐记录折叠成完整 Markdown（回收站与归档共用，不截断分页）。 */
export function createMarkdownExportFold(mode: ExportMode = 'dialogue', limits: ExportLimits = {}): ExportFold {
  const maxChars = Math.max(1000, limits.maxChars ?? MAX_EXPORT_CHARS)
  const maxToolChars = Math.max(256, limits.maxToolChars ?? MAX_EXPORT_TOOL_CHARS)
  const includeSteps = mode === 'full'

  let userMessageCount = 0
  const blocks: ExportBlock[] = []
  const toolByCallId = new Map<string, ExportToolBlock[]>()

  const pushText = (
    kind: ExportTextBlock['kind'],
    time: number,
    rawText: string,
    attachments: readonly TrashDetailAttachmentWire[],
  ): void => {
    const text = rawText.trim()
    if (text === '' && attachments.length === 0) return
    blocks.push({ kind, time, text, attachments })
  }

  const events = createSessionEventFold({
    includeSteps,
    onUser(time, text, attachments) {
      if (text.trim() !== '' || attachments.length > 0) {
        userMessageCount += 1
        pushText('user', time, text, attachments)
      }
    },
    onInjection(time, sourceKind, text, attachments) {
      const trimmed = text.trim()
      if (trimmed !== '' || attachments.length > 0) {
        blocks.push({ kind: 'injection', time, sourceKind, text: trimmed, attachments })
      }
    },
    onAssistant(time, text, attachments) {
      pushText('assistant', time, text, attachments)
    },
    onReasoning(time, text) {
      pushText('reasoning', time, text, [])
    },
    onToolCall(time, callId, name, rawArgs) {
      const args = clip(rawArgs, maxToolChars)
      const block: ExportToolBlock = {
        kind: 'tool',
        time,
        callId,
        name,
        status: 'unfinished',
        args: args.text,
        argsTruncated: args.truncated,
        result: '',
        resultTruncated: false,
        attachments: [],
      }
      blocks.push(block)
      if (callId !== '') {
        const list = toolByCallId.get(callId)
        if (list === undefined) toolByCallId.set(callId, [block])
        else list.push(block)
      }
    },
    onToolResult(callId, text, isError, attachments) {
      const queued = toolByCallId.get(callId)
      const block = queued?.find((candidate) => candidate.status === 'unfinished')
      if (block === undefined) return
      const result = clip(text.trim(), maxToolChars)
      block.result = result.text
      block.resultTruncated = result.truncated
      block.status = isError ? 'error' : 'ok'
      block.attachments = attachments
    },
    onSystem(time, text, attachments) {
      pushText('system', time, text, attachments)
    },
    onCompaction(time, text) {
      pushText('compaction', time, text, [])
    },
  })

  return {
    add: (r) => events.add(r),
    finish(ctx: MarkdownExportContext): ExportMarkdownWire {
      const {
        cwd,
        createdAt,
        lastActivity,
        logTitle,
        ownLabel,
        ownParentSession,
        models,
        turnCount,
        assistantMessageCount,
        toolCallCount,
      } = events.summary()
      const ownName = ownLabel !== '' ? ownLabel : ownParentSession ? logTitle : ''
      const title =
        ownName !== ''
          ? ownName
          : ctx.fallbackTitle !== undefined && ctx.fallbackTitle !== ''
            ? ctx.fallbackTitle
            : logTitle !== ''
              ? logTitle
              : ctx.sessionId
      const created = utcTime(createdAt)
      const activity = utcTime(lastActivity)
      const deleted = utcTime(ctx.deletedAt)
      // 越界的事件时间也可能占据 lastActivity，缺创建时间时取首个有效时间作为日期基准。
      let reference = created
      for (const block of blocks) {
        if (reference !== '') break
        reference = utcTime(block.time)
      }
      const day = (reference || activity).split(' ')[0] ?? ''
      const summary = [includeSteps ? 'Full record' : 'Dialogue']
      if (day !== '') summary.push(`${day} UTC`)
      for (const model of models) if (model !== '') summary.push(inlineCode(model))
      const header = `# ${markdownTitle(title)}\n\n${summary.join(' · ')}`
      const metaLines = [`- **Session** ${inlineCode(ctx.sessionId)} · ${ctx.source === 'trash' ? 'Trash' : 'Archive'}`]
      if (cwd !== '') metaLines.push(`- **Project** ${inlineCode(cwd)}`)
      if (created !== '') metaLines.push(`- **Created** ${created} UTC`)
      if (activity !== '') metaLines.push(`- **Last activity** ${activity} UTC`)
      if (deleted !== '') metaLines.push(`- **Moved to trash** ${deleted} UTC`)
      metaLines.push(
        `- **Messages** ${userMessageCount} user · ${assistantMessageCount} assistant · **Turns** ${turnCount} · **Tool calls** ${toolCallCount}`,
      )
      const footer = `\n\n---\n\n**Session details**\n\n${metaLines.join('\n')}`
      return {
        filename: safeExportFilename(title, ctx.sessionId),
        ...renderDocument(header, blocks, day, footer, maxChars),
      }
    },
  }
}

export function exportTrashMarkdown(deps: DetailDeps, limits?: ExportLimits) {
  return async function exportTrashMarkdown(
    entryId: string,
    mode: ExportMode = 'dialogue',
  ): Promise<ExportMarkdownWire> {
    const { record, raw } = await readTrashEntryLog(deps, entryId)

    const fold = createMarkdownExportFold(mode, limits)
    try {
      walkSessionLog(raw, (r) => {
        fold.add(r)
      })
    } catch (error) {
      throw verbErrorText(
        'io',
        failureText('log-unreadable', { cause: error instanceof Error ? error.message : String(error) }),
        error instanceof Error ? `读回收站日志失败：${error.message}` : `读回收站日志失败：${String(error)}`,
        error,
      )
    }
    return fold.finish({
      source: 'trash',
      sessionId: record.sessionId,
      fallbackTitle: record.title,
      deletedAt: record.deletedAt,
    })
  }
}

export function exportArchiveMarkdown(deps: CoreDeps, limits?: ExportLimits) {
  return async function exportArchiveMarkdown(
    sessionId: string,
    mode: ExportMode = 'dialogue',
    rootSessionId?: string,
  ): Promise<ExportMarkdownWire> {
    const { log } = await readArchiveLog(deps, sessionId, rootSessionId)

    const fold = createMarkdownExportFold(mode, limits)
    visitHostSession(log, (record) => fold.add(record))

    const fallbackTitle = await deps.host.titleOf(sessionId)
    return fold.finish({
      source: 'archive',
      sessionId,
      ...(fallbackTitle === '' ? {} : { fallbackTitle }),
    })
  }
}
