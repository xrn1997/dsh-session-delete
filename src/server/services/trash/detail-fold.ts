/**
 * 详情折叠核心：逐记录折叠块 / 分页 / 计数 / label / 提问索引；所有来源共用。
 */
import type { SessionDetailWire, TrashDetailAttachmentWire, TrashDetailPromptWire } from '../../../shared/wire.js'
import { readTrashLog } from './log-read.js'
import type { CorpusLogRead } from '../../adapters/ports/host-port.js'
import type { SessionRecord } from '../log/session-log.js'
import { descriptorLabelOf, displayNameOfLog } from './detail-names.js'
import { contentText, userPromptCommandText } from './search-text.js'
import {
  DEFAULT_LIMITS,
  PageBuilder,
  PAGE_CHAR_LIMIT,
  attachmentWires,
  clip,
  injectionBlock,
  promptPreview,
  textBlock,
  type ContentPart,
  type DetailDeps,
  type DetailLimits,
} from './detail-blocks.js'
import type { TrashEntry } from './entry.js'

/**
 * 一条孩子的**自己日志**里的显示名：descriptor label 优先，其次最后一条 `session/title`。只给父详情里没有 catalog 登记、标题又撞名的 fork 孩子用
 * （它们没有 label，清册标题是删除时的快照）；读不出就返回 `undefined`，绝不让父详情失败——看不见那个名字比整条详情打不开轻。
 */
export async function childDisplayNameOf(deps: DetailDeps, entry: TrashEntry): Promise<string | undefined> {
  const read = await readTrashLog(deps, entry, deps.home)
  if (!read.ok) return undefined
  try {
    const { label, title } = displayNameOfLog(read.raw)
    return label !== '' ? label : title !== '' ? title : undefined
  } catch {
    // 整本读得出来、却解不开（坏帧 / 截断的尾巴）：与「读不出」同落，名字放弃。
    // 父详情不因一条坏的孩子日志失败——这条判据原来由这里的 try/catch 成立，抽读路后必须留在这里。
    return undefined
  }
}

/**
 * 逐记录折叠详情基座：块 / 分页 / 计数 / label / 提问索引的**唯一实现**，输入可来自原始日志或宿主事件流。`subagent/catalog` 不在这里：
 * 孩子显示名的登记只服务回收站子会话段，归 `readTrashDetail` 的 walk 拦截。
 */
export interface DetailFold {
  /** 喂一条记录（含合成的 `session` 头；顺序 = 日志顺序）。 */
  add(record: SessionRecord): void
  /** 收尾：分页裁剪、models、label、提问索引（只在构造时 `before` 缺席才带上）。 */
  finish(): SessionDetailWire
}

/** 宿主回放缺少头记录，在这里统一补齐。调用方负责各入口自己的可读范围。 */
export function visitHostSession({ session, events }: CorpusLogRead, consume: (record: SessionRecord) => void) {
  consume({ ...session, type: 'session' })
  for (const event of events) consume(event)
}

/**
 * 逐记录折叠的统一事件状态机（回收站详情、归档详情、第三方预览与 Markdown 导出共用）：
 * 统一解析 10 类会话日志事件、元信息、计数器与 `assistant/message` 分段；调用方只提供块接收器 `SessionFoldSink`。
 */
export interface SessionFoldSink {
  readonly includeSteps?: boolean
  onUser(time: number, text: string, attachments: TrashDetailAttachmentWire[]): void
  onInjection?(time: number, sourceKind: string, text: string, attachments: TrashDetailAttachmentWire[]): void
  onAssistant(time: number, text: string, attachments: TrashDetailAttachmentWire[]): void
  onReasoning?(time: number, text: string): void
  onToolCall?(time: number, callId: string, name: string, rawArgs: string): void
  onToolResult?(callId: string, text: string, isError: boolean, attachments: TrashDetailAttachmentWire[]): void
  onSystem?(time: number, text: string, attachments: TrashDetailAttachmentWire[]): void
  onCompaction?(time: number, text: string): void
}

export interface SessionFoldSummary {
  readonly cwd: string
  readonly createdAt: number
  readonly lastActivity: number
  readonly logTitle: string
  readonly ownLabel: string
  readonly ownParentSession: boolean
  readonly models: string[]
  readonly turnCount: number
  readonly assistantMessageCount: number
  readonly toolCallCount: number
}

export interface SessionEventFold {
  add(record: SessionRecord): void
  summary(): SessionFoldSummary
}

export function createSessionEventFold(sink: SessionFoldSink): SessionEventFold {
  const includeSteps = sink.includeSteps !== false
  let cwd = ''
  let createdAt = 0
  let lastActivity = 0
  let logTitle = ''
  let ownLabel = ''
  let ownParentSession = false
  let turnCount = 0
  let assistantMessageCount = 0
  let toolCallCount = 0
  const models = new Set<string>()

  return {
    add(r: SessionRecord): void {
      if (typeof r.time === 'number' && Number.isFinite(r.time) && r.time > lastActivity) lastActivity = r.time
      const data = (r.data ?? {}) as Record<string, unknown>
      const time = r.time ?? 0
      switch (r.type) {
        case 'session': {
          // `cwd` / `createdAt` 挂在**记录根**上（不是 `data` 里）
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
          // 自己的显示名：后写覆盖前写、空 label 重置，与宿主 `subagent` 投影的折叠语义一致（父日志的 catalog 是另一份来源）。
          ownLabel = descriptorLabelOf(data)
          return
        }
        case 'turn/start': {
          turnCount += 1
          return
        }
        case 'user/message': {
          const source = (data.source ?? {}) as Record<string, unknown>
          // `source.kind` 原样过线（缺席就是空串），标签由界面映射：这里不自造哨兵值。
          const sourceKind = typeof source.kind === 'string' ? source.kind : ''
          const text = contentText(data.content)
          const attachments = attachmentWires(data.content)
          if (sourceKind === 'user') {
            sink.onUser(time, text, attachments)
            return
          }
          if (includeSteps) sink.onInjection?.(time, sourceKind, text, attachments)
          return
        }
        case 'command/run': {
          // 斜杠命令是用户原话（`/goal <objective>` 等）的唯一留存处：不立块就会在详情与提问目录里整条消失。
          const text = userPromptCommandText(data)
          if (text !== '') sink.onUser(time, text, [])
          return
        }
        case 'assistant/message': {
          // 每一条 assistant/message 都算；正文块可能一条都没有（只带 tool-call 的那种）。
          assistantMessageCount += 1
          const message = (data.message ?? {}) as Record<string, unknown>
          const source = (message.source ?? {}) as Record<string, unknown>
          if (typeof source.model === 'string') models.add(source.model)
          const parts = Array.isArray(message.content) ? (message.content as Array<ContentPart | null>) : []
          let pendingText: string[] = []
          let pendingAttachments: TrashDetailAttachmentWire[] = []
          const flush = (): void => {
            sink.onAssistant(time, pendingText.join('\n'), pendingAttachments)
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
                sink.onReasoning?.(time, part.text)
              }
              continue
            }
            if (part?.type === 'image' || part?.type === 'file') {
              pendingAttachments.push(...attachmentWires([part]))
              continue
            }
            // tool-call 段不在这里建块：工具行由 `tool/call` 建，结果由 `tool/result` 回填。
          }
          flush()
          return
        }
        case 'tool/call': {
          toolCallCount += 1
          if (!includeSteps) return
          const callId = typeof data.callId === 'string' ? data.callId : ''
          const name = typeof data.name === 'string' ? data.name : ''
          // 真实日志里 `arguments` 是 JSON 字符串；不认对象形态，别把未知形状硬编码成 [object Object]。
          sink.onToolCall?.(time, callId, name, typeof data.arguments === 'string' ? data.arguments : '')
          return
        }
        case 'tool/result': {
          if (!includeSteps) return
          const message = (data.message ?? {}) as Record<string, unknown>
          const callId = typeof message.toolCallId === 'string' ? message.toolCallId : ''
          if (callId === '') return
          sink.onToolResult?.(
            callId,
            contentText(message.content),
            message.isError === true,
            attachmentWires(message.content),
          )
          return
        }
        case 'system/message': {
          if (!includeSteps) return
          const message = (data.message ?? {}) as Record<string, unknown>
          sink.onSystem?.(time, contentText(message.content), attachmentWires(message.content))
          return
        }
        case 'compaction/summary': {
          if (!includeSteps) return
          sink.onCompaction?.(time, contentText(data.summary))
          return
        }
        case undefined:
        default:
          // 其余 type（step/*、job/*、request/*、permission/*、deliverables/*…）一律不参与，也不报错：日志词汇表随代次变，认得出多少就摆多少。
          return
      }
    },
    summary(): SessionFoldSummary {
      return {
        cwd,
        createdAt,
        lastActivity,
        logTitle,
        ownLabel,
        ownParentSession,
        models: [...models],
        turnCount,
        assistantMessageCount,
        toolCallCount,
      }
    },
  }
}

/**
 * 折叠核心的工厂。**`before` 在构造时给**：它决定分页窗口的右边界（`PageBuilder.end`），只在收尾才说就晚了——所以 `finish` 不再收参数。
 */
export function createDetailFold(limits: DetailLimits = DEFAULT_LIMITS, before?: number): DetailFold {
  let userMessageCount = 0
  let injectedCount = 0
  /** 整条会话的提问索引：与分页无关，只在首次读时过线（见 `SessionDetailWire.prompts`）。 */
  const prompts: TrashDetailPromptWire[] = []
  // 游标的合法性（非负整数）只在契约那一处判（`src/shared/wire.ts` 字段组的 `optionalCursor` 格 + `route-table.ts` 的通用解析手）；这里再兜一层就是第二份抄本。
  const end = before ?? Number.POSITIVE_INFINITY
  const page = new PageBuilder(
    end,
    Math.max(1, limits.pageBlocks),
    limits.perBlockChars,
    Math.max(1, limits.pageChars ?? PAGE_CHAR_LIMIT),
  )

  const events = createSessionEventFold({
    onUser(time, text, attachments) {
      const block = textBlock('user', time, text, attachments, limits.perBlockChars)
      if (block === undefined) return
      userMessageCount += 1
      // 序号来自 `add`（这块不一定进本页，但序号是整条日志的那一格）：提问目录拿它当锚点；索引只在首次读过线，翻页时连建都不建。
      const id = page.add(block)
      // 只有**带正文**的提问入目录：页级附件闸可能把「只有附件、没有正文」的 user 块挤成空块并整块不出线，目录里留一格却永远跳不过去。
      // 跨页也判不出哪一块会被收（每块只出现在一页里），所以判据只能取"有没有正文"；这类消息仍在正文里，只是不占目录一格。
      if (before === undefined && text !== '') prompts.push({ id, at: time, preview: promptPreview(text) })
    },
    onInjection(time, sourceKind, text, attachments) {
      const block = injectionBlock(time, sourceKind, text, attachments, limits.perBlockChars)
      if (block !== undefined) {
        injectedCount += 1
        page.add(block)
      }
    },
    onAssistant(time, text, attachments) {
      const block = textBlock('assistant', time, text, attachments, limits.perBlockChars)
      if (block !== undefined) page.add(block)
    },
    onReasoning(time, text) {
      const block = textBlock('reasoning', time, text, [], limits.perBlockChars)
      if (block !== undefined) page.add(block)
    },
    onToolCall(time, callId, name, rawArgs) {
      const args = clip(rawArgs, limits.perBlockChars)
      page.add({
        kind: 'tool',
        id: '',
        time,
        callId,
        name,
        status: 'unfinished',
        args: args.text,
        argsTruncated: args.truncated,
        result: '',
        resultTruncated: false,
        attachments: [],
      })
    },
    onToolResult(callId, text, isError, attachments) {
      page.result(callId, text, isError, attachments)
    },
    onSystem(time, text, attachments) {
      const block = textBlock('system', time, text, attachments, limits.perBlockChars)
      if (block !== undefined) page.add(block)
    },
    onCompaction(time, text) {
      const block = textBlock('compaction', time, text, [], limits.perBlockChars)
      if (block !== undefined) page.add(block)
    },
  })

  return {
    add: (r) => events.add(r),
    finish(): SessionDetailWire {
      const summary = events.summary()
      const finished = page.finish()
      const detail: SessionDetailWire = {
        cwd: summary.cwd,
        createdAt: summary.createdAt,
        lastActivity: summary.lastActivity,
        logTitle: summary.logTitle,
        models: summary.models,
        turnCount: summary.turnCount,
        userMessageCount,
        assistantMessageCount: summary.assistantMessageCount,
        toolCallCount: summary.toolCallCount,
        injectedCount,
        blocks: finished.blocks,
        olderCursor: finished.olderCursor,
      }
      // 提问索引只在首次读时过线：它不随分页变化，带 `before` 的翻页再搬一遍就是白花带宽。
      if (before === undefined) detail.prompts = prompts
      // 自己的显示名随详情过线：descriptor label 优先；没有 descriptor 的子会话（fork）用它自己日志的当前标题
      // ——父详情够不到它，清册标题又可能是主会话那套起名法留下的错名字。
      const ownDisplayName =
        summary.ownLabel !== '' ? summary.ownLabel : summary.ownParentSession ? summary.logTitle : ''
      if (ownDisplayName !== '') detail.label = ownDisplayName
      return detail
    },
  }
}
