/**
 * 单条会话 Markdown 导出（回收站 `/export` 与归档 `/archive-export` 共用）：
 * 读整本会话日志（不分页、不沿用详情页 30 块 / 16KB 截断），按 `dialogue`（仅用户与助手）或
 * `full`（含思考、工具调用、系统与压缩摘要）输出纯 Markdown 文本留底。
 *
 * 有界保护：读取沿用整本上限 `MAX_SESSION_LOG_BYTES`；导出正文设 `MAX_EXPORT_CHARS` 总字符闸，
 * `full` 模式的单次工具参数/结果另设 `MAX_EXPORT_TOOL_CHARS` 闸；超闸诚实标 `truncated: true`。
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

function isoTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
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

/** 计算安全的代码围栏：比正文里最长连续反引号多 1 个，至少 3 个，避免内嵌代码块打断 Markdown。 */
function backtickFence(text: string): string {
  let maxRun = 0
  for (const match of text.matchAll(/`+/gu)) {
    if (match[0].length > maxRun) maxRun = match[0].length
  }
  return '`'.repeat(Math.max(3, maxRun + 1))
}

function codeBlock(text: string, lang = ''): string {
  const fence = backtickFence(text)
  return `${fence}${lang}\n${text}\n${fence}`
}

function inlineCode(text: string): string {
  const flat = text.replace(/\r?\n/gu, ' ')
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

function formatAttachments(attachments: readonly TrashDetailAttachmentWire[]): string {
  if (attachments.length === 0) return ''
  const lines = attachments.map((item) => {
    const label = item.name !== undefined && item.name !== '' ? item.name : item.attachmentId.slice(0, 19)
    return `- [${item.kind}] ${inlineCode(label)} (${formatBytes(item.bytes)})`
  })
  return lines.join('\n')
}

function escapeHtml(text: string): string {
  return text.replace(/[<>&]/gu, (ch) => (ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : '&amp;'))
}

function escapeSummary(text: string): string {
  return escapeHtml(text.replace(/\r?\n/gu, ' '))
}

/** 折叠正文不是 HTML 容器：正文里的尖括号全转义，`</details >` 一类的合法结束标签也不能提前闭合外层。 */
function escapeDetailsBody(text: string): string {
  return escapeHtml(text)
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

function renderBlock(block: ExportBlock, userTurn: number): string {
  const stamp = isoTime(block.time)
  const at = stamp === '' ? '' : ` · ${stamp}`
  switch (block.kind) {
    case 'user': {
      const parts = [`## User #${String(userTurn).padStart(2, '0')}${at}`]
      if (block.text !== '') parts.push(block.text)
      const att = formatAttachments(block.attachments)
      if (att !== '') parts.push(att)
      return parts.join('\n\n')
    }
    case 'assistant': {
      const parts = [`## Assistant${at}`]
      if (block.text !== '') parts.push(block.text)
      const att = formatAttachments(block.attachments)
      if (att !== '') parts.push(att)
      return parts.join('\n\n')
    }
    case 'reasoning': {
      return `<details>\n<summary>Reasoning${escapeSummary(at)}</summary>\n\n${escapeDetailsBody(block.text)}\n\n</details>`
    }
    case 'tool': {
      const name = block.name === '' ? 'tool' : block.name
      const summary = `Tool: ${name} (${block.status})${at}`
      const sections: string[] = []
      if (block.args !== '') {
        const suffix = block.argsTruncated ? '\n\n*(arguments truncated)*' : ''
        sections.push(`**Arguments**\n\n${codeBlock(block.args, 'json')}${suffix}`)
      }
      if (block.result !== '') {
        const suffix = block.resultTruncated ? '\n\n*(result truncated)*' : ''
        sections.push(`**Result**\n\n${codeBlock(block.result)}${suffix}`)
      } else if (block.status === 'unfinished') {
        sections.push('*(no result recorded)*')
      }
      const att = formatAttachments(block.attachments)
      if (att !== '') sections.push(att)
      if (sections.length === 0) return `<details>\n<summary>${escapeSummary(summary)}</summary>\n</details>`
      return `<details>\n<summary>${escapeSummary(summary)}</summary>\n\n${sections.join('\n\n')}\n\n</details>`
    }
    case 'injection': {
      const kind = block.sourceKind === '' ? 'other' : block.sourceKind
      const parts = [escapeDetailsBody(block.text), formatAttachments(block.attachments)].filter((part) => part !== '')
      return `<details>\n<summary>Context injection: ${escapeSummary(kind)}${escapeSummary(at)}</summary>\n\n${parts.join('\n\n')}\n\n</details>`
    }
    case 'system': {
      const parts = [escapeDetailsBody(block.text), formatAttachments(block.attachments)].filter((part) => part !== '')
      return `<details>\n<summary>System${escapeSummary(at)}</summary>\n\n${parts.join('\n\n')}\n\n</details>`
    }
    case 'compaction': {
      return `<details>\n<summary>Compaction summary${escapeSummary(at)}</summary>\n\n${escapeDetailsBody(block.text)}\n\n</details>`
    }
  }
}

/** 按码点边界截到不超过 `budget` 个 UTF-16 码元（`.length <= budget`），绝不切坏代理对。 */
function clipToUtf16Budget(text: string, budget: number): string {
  const cap = Math.max(0, budget)
  if (text.length <= cap) return text
  if (cap === 0) return ''
  const last = text.charCodeAt(cap - 1)
  const next = text.charCodeAt(cap)
  const end = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? cap - 1 : cap
  return text.slice(0, end)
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
      const metaLines = [
        `- **Session ID**: ${inlineCode(ctx.sessionId)}`,
        `- **Source**: ${ctx.source}`,
        `- **Export Mode**: ${mode}`,
      ]
      if (cwd !== '') metaLines.push(`- **Project**: ${inlineCode(cwd)}`)
      if (models.length > 0) metaLines.push(`- **Models**: ${models.join(', ')}`)
      const createdIso = isoTime(createdAt)
      if (createdIso !== '') metaLines.push(`- **Created**: ${createdIso}`)
      const lastActivityIso = isoTime(lastActivity)
      if (lastActivityIso !== '') metaLines.push(`- **Last Activity**: ${lastActivityIso}`)
      const deletedIso = ctx.deletedAt === undefined ? '' : isoTime(ctx.deletedAt)
      if (deletedIso !== '') {
        metaLines.push(`- **Moved to Trash**: ${deletedIso}`)
      }
      metaLines.push(
        `- **Stats**: ${turnCount} turns · ${userMessageCount} user · ${assistantMessageCount} assistant · ${toolCallCount} tool calls`,
      )

      const header = `# ${title.replace(/\r?\n/gu, ' ')}\n\n${metaLines.join('\n')}`
      const separator = '\n\n---\n\n'
      const notice = '\n\n---\n\n> [Export truncated: output reached size limit]'
      const noticeBudget = maxChars - notice.length - 1
      let truncated = false
      let content: string

      if (header.length > maxChars - 1) {
        // 标题 / cwd / 模型等 header 字段本身也能把总长顶过闸——不能绕过截断标记。
        truncated = true
        content = clipToUtf16Budget(header, noticeBudget)
      } else {
        const chunks: string[] = [header]
        let length = header.length
        let userTurn = 0
        for (let index = 0; index < blocks.length; index += 1) {
          const block = blocks[index]
          if (block === undefined) continue
          if (block.kind === 'user') userTurn += 1
          const rendered = renderBlock(block, userTurn)
          const tailReserve = index === blocks.length - 1 ? 1 : notice.length + 1
          if (length + separator.length + rendered.length + tailReserve > maxChars) {
            truncated = true
            break
          }
          chunks.push(rendered)
          length += separator.length + rendered.length
        }
        content = chunks.join(separator)
        if (truncated && content.length > noticeBudget) content = clipToUtf16Budget(content, noticeBudget)
      }

      const markdown = `${content}${truncated ? notice : ''}\n`
      return {
        filename: safeExportFilename(title, ctx.sessionId),
        markdown,
        truncated,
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
