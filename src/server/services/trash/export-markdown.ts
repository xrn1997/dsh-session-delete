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
import type { CorpusEvent, CorpusLogRead } from '../../adapters/ports/host-port.js'
import { failureText, verbErrorText } from '../../errors.js'
import { bareSessionId } from '../domain/closure.js'
import {
  MAX_SESSION_LOG_BYTES,
  pickSessionLog,
  readWholeSessionLog,
  walkSessionLog,
  type SessionRecord,
} from '../log/session-log.js'
import { assertArchiveReadable } from './archive-detail.js'
import { attachmentWires, clip, type ContentPart, type DetailDeps } from './detail-blocks.js'
import { descriptorLabelOf } from './detail-names.js'
import { trashDirOf, trashEntryOf } from './entry.js'
import { contentText, userPromptCommandText } from './search-text.js'

/** 导出正文总字符上限（约 10M 字符），防巨型会话撑爆 JSON 序列化或浏览器 Blob。 */
export const MAX_EXPORT_CHARS = 10_000_000
/** `full` 模式下单条工具参数或结果的字符上限（对话正文不吃这一刀）。 */
export const MAX_EXPORT_TOOL_CHARS = 64_000

const SESSION_QUERY_SESSION_NOT_FOUND = 'SESSION_QUERY_SESSION_NOT_FOUND'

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

/** 逐记录折叠成完整 Markdown（回收站与归档共用，不截断分页）。 */
export function createMarkdownExportFold(mode: ExportMode = 'dialogue', limits: ExportLimits = {}): ExportFold {
  const maxChars = Math.max(1000, limits.maxChars ?? MAX_EXPORT_CHARS)
  const maxToolChars = Math.max(256, limits.maxToolChars ?? MAX_EXPORT_TOOL_CHARS)
  const includeSteps = mode === 'full'

  let cwd = ''
  let createdAt = 0
  let lastActivity = 0
  let logTitle = ''
  let ownLabel = ''
  let ownParentSession = false
  let turnCount = 0
  let userMessageCount = 0
  let assistantMessageCount = 0
  let toolCallCount = 0
  const models = new Set<string>()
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

  return {
    add(r: SessionRecord): void {
      if (typeof r.time === 'number' && Number.isFinite(r.time) && r.time > lastActivity) lastActivity = r.time
      const data = (r.data ?? {}) as Record<string, unknown>
      const time = r.time ?? 0
      switch (r.type) {
        case 'session': {
          if (typeof r.cwd === 'string') cwd = r.cwd
          if (typeof r.createdAt === 'number') createdAt = r.createdAt
          if (typeof r.parentSession === 'string' && r.parentSession !== '') ownParentSession = true
          return
        }
        case 'session/title': {
          if (typeof data.title === 'string') logTitle = data.title
          return
        }
        case 'subagent/descriptor': {
          ownLabel = descriptorLabelOf(data)
          return
        }
        case 'turn/start': {
          turnCount += 1
          return
        }
        case 'user/message': {
          const source = (data.source ?? {}) as Record<string, unknown>
          const sourceKind = typeof source.kind === 'string' ? source.kind : ''
          const text = contentText(data.content)
          const attachments = attachmentWires(data.content)
          if (sourceKind === 'user') {
            if (text.trim() !== '' || attachments.length > 0) {
              userMessageCount += 1
              pushText('user', time, text, attachments)
            }
            return
          }
          if (includeSteps) {
            const trimmed = text.trim()
            if (trimmed !== '' || attachments.length > 0) {
              blocks.push({ kind: 'injection', time, sourceKind, text: trimmed, attachments })
            }
          }
          return
        }
        case 'command/run': {
          const text = userPromptCommandText(data)
          if (text !== '') {
            userMessageCount += 1
            pushText('user', time, text, [])
          }
          return
        }
        case 'assistant/message': {
          assistantMessageCount += 1
          const message = (data.message ?? {}) as Record<string, unknown>
          const source = (message.source ?? {}) as Record<string, unknown>
          if (typeof source.model === 'string') models.add(source.model)
          const parts = Array.isArray(message.content) ? (message.content as Array<ContentPart | null>) : []
          let pendingText: string[] = []
          let pendingAttachments: TrashDetailAttachmentWire[] = []
          const flush = (): void => {
            pushText('assistant', time, pendingText.join('\n'), pendingAttachments)
            pendingText = []
            pendingAttachments = []
          }
          for (const part of parts) {
            if (part?.type === 'text' && typeof part.text === 'string') {
              pendingText.push(part.text)
              continue
            }
            if (part?.type === 'reasoning' && typeof part.text === 'string') {
              if (includeSteps) {
                flush()
                pushText('reasoning', time, part.text, [])
              }
              continue
            }
            if (part?.type === 'image' || part?.type === 'file') {
              pendingAttachments.push(...attachmentWires([part]))
            }
          }
          flush()
          return
        }
        case 'tool/call': {
          toolCallCount += 1
          if (!includeSteps) return
          const callId = typeof data.callId === 'string' ? data.callId : ''
          const name = typeof data.name === 'string' ? data.name : ''
          const args = clip(typeof data.arguments === 'string' ? data.arguments : '', maxToolChars)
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
          return
        }
        case 'tool/result': {
          if (!includeSteps) return
          const message = (data.message ?? {}) as Record<string, unknown>
          const callId = typeof message.toolCallId === 'string' ? message.toolCallId : ''
          if (callId === '') return
          const queued = toolByCallId.get(callId)
          const block = queued?.find((candidate) => candidate.status === 'unfinished')
          if (block === undefined) return
          const result = clip(contentText(message.content).trim(), maxToolChars)
          block.result = result.text
          block.resultTruncated = result.truncated
          block.status = message.isError === true ? 'error' : 'ok'
          block.attachments = attachmentWires(message.content)
          return
        }
        case 'system/message': {
          if (!includeSteps) return
          const message = (data.message ?? {}) as Record<string, unknown>
          pushText('system', time, contentText(message.content), attachmentWires(message.content))
          return
        }
        case 'compaction/summary': {
          if (!includeSteps) return
          pushText('compaction', time, contentText(data.summary), [])
          return
        }
        case undefined:
        default:
          return
      }
    },
    finish(ctx: MarkdownExportContext): ExportMarkdownWire {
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
      if (models.size > 0) metaLines.push(`- **Models**: ${[...models].join(', ')}`)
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
      // 按码点截到不超过预算个 UTF-16 码元；拼回后的长度只会更短，不会切坏代理对。
      const clipToBudget = (text: string, budget: number): string =>
        Array.from(text).slice(0, Math.max(0, budget)).join('')
      const noticeBudget = maxChars - notice.length - 1
      let truncated = false
      let content: string

      if (header.length > maxChars - 1) {
        // 标题 / cwd / 模型等 header 字段本身也能把总长顶过闸——不能绕过截断标记。
        truncated = true
        content = clipToBudget(header, noticeBudget)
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
        if (truncated && content.length > noticeBudget) content = clipToBudget(content, noticeBudget)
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
    const all = await deps.rows()
    const record = trashEntryOf(all, entryId)
    const dir = trashDirOf(record.id, deps.home)
    if (!(await deps.fs.exists(dir))) {
      throw verbErrorText('io', failureText('trash-dir-missing', { path: dir }), `回收站目录不在：${dir}`)
    }
    const names = await deps.fs.listFiles(dir)
    const logName = pickSessionLog(names)
    if (logName === undefined) {
      throw verbErrorText(
        'io',
        failureText('log-unreadable', { cause: dir }),
        `回收站目录里没有会话日志：${dir}（里面有：${names.join(', ') || '空目录'}）`,
      )
    }
    const logPath = `${dir}/${logName}`
    const read = await readWholeSessionLog(deps.fs, logPath)
    if (!read.ok) {
      if (read.kind === 'too-large') {
        throw verbErrorText(
          'io',
          failureText('log-too-large', { bytes: read.size, max: MAX_SESSION_LOG_BYTES }),
          `会话日志 ${read.size} 字节超过整本读取上限 ${MAX_SESSION_LOG_BYTES} 字节：${logPath}`,
        )
      }
      throw verbErrorText(
        'io',
        failureText('log-unreadable', { cause: String(read.cause) }),
        `读会话日志失败：${String(read.cause)}`,
        read.cause,
      )
    }

    const fold = createMarkdownExportFold(mode, limits)
    try {
      walkSessionLog(read.raw, (r) => {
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
    await assertArchiveReadable(deps, sessionId, rootSessionId)
    let session: CorpusLogRead['session']
    let events: readonly CorpusEvent[]
    try {
      const read = await deps.host.readSession(sessionId)
      session = read.session
      events = read.events
    } catch (error) {
      if ((error as { readonly code?: unknown }).code === SESSION_QUERY_SESSION_NOT_FOUND) {
        throw verbErrorText(
          'not-found',
          failureText('session-missing', { id: sessionId }),
          `归档里没有这一条：${sessionId}`,
          error,
        )
      }
      throw verbErrorText(
        'io',
        failureText('archive-unreadable', { id: sessionId }),
        error instanceof Error ? `读归档日志失败：${error.message}` : `读归档日志失败：${String(error)}`,
        error,
      )
    }

    const fold = createMarkdownExportFold(mode, limits)
    const header: SessionRecord = {
      type: 'session',
      ...(typeof session.createdAt === 'number' ? { createdAt: session.createdAt } : {}),
      ...(typeof session.cwd === 'string' ? { cwd: session.cwd } : {}),
      ...(typeof session.parentSession === 'string' ? { parentSession: session.parentSession } : {}),
    }
    fold.add(header)
    for (const event of events) fold.add({ type: event.type, time: event.time, data: event.data })

    const fallbackTitle = await deps.host.titleOf(sessionId)
    return fold.finish({
      source: 'archive',
      sessionId,
      ...(fallbackTitle === '' ? {} : { fallbackTitle }),
    })
  }
}
