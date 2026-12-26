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
 * 折叠核心的工厂。**`before` 在构造时给**：它决定分页窗口的右边界（`PageBuilder.end`），只在收尾才说就晚了——所以 `finish` 不再收参数。
 */
export function createDetailFold(limits: DetailLimits = DEFAULT_LIMITS, before?: number): DetailFold {
  const detail: SessionDetailWire = {
    cwd: '',
    createdAt: 0,
    lastActivity: 0,
    logTitle: '',
    models: [],
    turnCount: 0,
    userMessageCount: 0,
    assistantMessageCount: 0,
    toolCallCount: 0,
    injectedCount: 0,
    blocks: [],
    olderCursor: null,
  }
  const models = new Set<string>()
  /** 这条会话**自己**的 descriptor label（独立子会话没有父日志可查时的兜底）。与宿主 `subagent` 投影同一语义：每遇一条就覆盖，
   *  空 label 重置——fork 种子里的祖先 descriptor 必须被子会话自己的那条覆盖，坏/空的后写不保留祖先的名字。 */
  let ownLabel = ''
  /** 这条会话的 header 带 `parentSession`：它是子会话（fork / subagent），自己的日志标题才是当前名字；主会话没有这一格，仍按清册快照优先。 */
  let ownParentSession = false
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
  const addUserBlock = (time: number, text: string, attachments: TrashDetailAttachmentWire[]): void => {
    const block = textBlock('user', time, text, attachments, limits.perBlockChars)
    if (block === undefined) return
    detail.userMessageCount += 1
    // 序号来自 `add`（这块不一定进本页，但序号是整条日志的那一格）：提问目录拿它当锚点；索引只在首次读过线，翻页时连建都不建。
    const id = page.add(block)
    // 只有**带正文**的提问入目录：页级附件闸可能把「只有附件、没有正文」的 user 块挤成空块并整块不出线，目录里留一格却永远跳不过去。
    // 跨页也判不出哪一块会被收（每块只出现在一页里），所以判据只能取"有没有正文"；这类消息仍在正文里，只是不占目录一格。
    if (before === undefined && text !== '') prompts.push({ id, at: time, preview: promptPreview(text) })
  }

  return {
    add(r: SessionRecord): void {
      if (typeof r.time === 'number' && r.time > detail.lastActivity) detail.lastActivity = r.time
      const data = (r.data ?? {}) as Record<string, unknown>
      const time = r.time ?? 0
      switch (r.type) {
        case 'session': {
          // `cwd` / `createdAt` 挂在**记录根**上（不是 `data` 里）
          if (typeof r.cwd === 'string') detail.cwd = r.cwd
          if (typeof r.createdAt === 'number') detail.createdAt = r.createdAt
          if (typeof r.parentSession === 'string' && r.parentSession !== '') ownParentSession = true
          return
        }
        case 'session/title': {
          if (typeof data.title === 'string') detail.logTitle = data.title
          return
        }
        case 'subagent/descriptor': {
          // 自己的显示名：后写覆盖前写、空 label 重置，与宿主 `subagent` 投影的折叠语义一致（父日志的 catalog 是另一份来源）。
          ownLabel = descriptorLabelOf(data)
          return
        }
        case 'turn/start': {
          detail.turnCount += 1
          return
        }
        case 'user/message': {
          const source = (data.source ?? {}) as Record<string, unknown>
          // `source.kind` 原样过线（缺席就是空串），标签由界面映射：这里不自造哨兵值。
          const sourceKind = typeof source.kind === 'string' ? source.kind : ''
          const text = contentText(data.content)
          const attachments = attachmentWires(data.content)
          if (sourceKind === 'user') {
            addUserBlock(time, text, attachments)
            return
          }
          const block = injectionBlock(time, sourceKind, text, attachments, limits.perBlockChars)
          if (block !== undefined) {
            detail.injectedCount += 1
            page.add(block)
          }
          return
        }
        case 'command/run': {
          // 斜杠命令是用户原话（`/goal <objective>` 等）的唯一留存处：不立块就会在详情与提问目录里整条消失。
          const text = userPromptCommandText(data)
          if (text !== '') addUserBlock(time, text, [])
          return
        }
        case 'assistant/message': {
          // 每一条 assistant/message 都算；正文块可能一条都没有（只带 tool-call 的那种）。
          detail.assistantMessageCount += 1
          const message = (data.message ?? {}) as Record<string, unknown>
          const source = (message.source ?? {}) as Record<string, unknown>
          if (typeof source.model === 'string') models.add(source.model)
          const parts = Array.isArray(message.content) ? (message.content as Array<ContentPart | null>) : []
          let pendingText: string[] = []
          let pendingAttachments: TrashDetailAttachmentWire[] = []
          const flush = (): void => {
            const block = textBlock('assistant', time, pendingText.join('\n'), pendingAttachments, limits.perBlockChars)
            if (block !== undefined) page.add(block)
            pendingText = []
            pendingAttachments = []
          }
          for (const part of parts) {
            if (part?.type === 'text' && typeof part.text === 'string') {
              pendingText.push(part.text)
              continue
            }
            if (part?.type === 'reasoning' && typeof part.text === 'string') {
              flush()
              const block = textBlock('reasoning', time, part.text, [], limits.perBlockChars)
              if (block !== undefined) page.add(block)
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
          detail.toolCallCount += 1
          const callId = typeof data.callId === 'string' ? data.callId : ''
          const name = typeof data.name === 'string' ? data.name : ''
          // 真实日志里 `arguments` 是 JSON 字符串；不认对象形态，别把未知形状硬编码成 [object Object]。
          const args = clip(typeof data.arguments === 'string' ? data.arguments : '', limits.perBlockChars)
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
          return
        }
        case 'tool/result': {
          const message = (data.message ?? {}) as Record<string, unknown>
          const callId = typeof message.toolCallId === 'string' ? message.toolCallId : ''
          if (callId === '') return
          page.result(callId, contentText(message.content), message.isError === true, attachmentWires(message.content))
          return
        }
        case 'system/message': {
          const message = (data.message ?? {}) as Record<string, unknown>
          const block = textBlock(
            'system',
            time,
            contentText(message.content),
            attachmentWires(message.content),
            limits.perBlockChars,
          )
          if (block !== undefined) page.add(block)
          return
        }
        case 'compaction/summary': {
          const block = textBlock('compaction', time, contentText(data.summary), [], limits.perBlockChars)
          if (block !== undefined) page.add(block)
          return
        }
        case undefined:
        default:
          // 其余 type（step/*、job/*、request/*、permission/*、deliverables/*…）一律不参与，也不报错：日志词汇表随代次变，认得出多少就摆多少。
          return
      }
    },
    finish(): SessionDetailWire {
      const finished = page.finish()
      detail.blocks = finished.blocks
      detail.olderCursor = finished.olderCursor
      // 提问索引只在首次读时过线：它不随分页变化，带 `before` 的翻页再搬一遍就是白花带宽。
      if (before === undefined) detail.prompts = prompts
      detail.models = [...models]
      // 自己的显示名随详情过线：descriptor label 优先；没有 descriptor 的子会话（fork）用它自己日志的当前标题
      // ——父详情够不到它，清册标题又可能是主会话那套起名法留下的错名字。
      // `ownParentSession` 由 `add`（走帧）写入；删了这条 fork 兜底，子会话就只剩主会话那套快照标题。
      const ownDisplayName = ownLabel !== '' ? ownLabel : ownParentSession ? detail.logTitle : ''
      if (ownDisplayName !== '') detail.label = ownDisplayName
      return detail
    },
  }
}
