/**
 * 检索语料的**抽取器**：把一条会话的日志记录流式折成「参与检索的消息」。
 *
 * 三个口径：
 * ① **只收用户与助手文字**（含用户敲的斜杠命令行）。注入上下文、思考、工具调用 / 结果、系统消息、压缩摘要都不进——它们不是用户找会话时的记忆锚点，
 *    而且工具结果动辄几十 KB，收进来只会让扫描变慢、命中变噪声。判据与 `src/server/services/trash/detail-fold.ts` 的建块规则同源，但这里**不建块**。
 * ② **流式、不落地**：调用方把每条记录喂进来，命中与否当场判定；这里从不保存整本消息数组。长日志靠调用方设的字符预算兜住
 *    （压缩 32 MiB 的日志能解出几百 MB 文本，预算超了就整条判 `too-large`，不截断后假装搜全了）。
 * ③ **空正文不占序号**：序号是「第几条可检索消息」，预览按它寻址；把空消息也算进去会让序号与实际可搜内容错位。
 */
import { contentText, userPromptCommandText } from './search-text.js'

/** 日志记录的最小面：回收站的 `SessionRecord` 与归档的 `CorpusEvent` 都是这个形状。 */
export interface SessionRecordLike {
  readonly type?: string
  readonly time?: number
  readonly data?: unknown
}

/** 一条参与检索的消息。`index` 是「第几条可检索消息」，从 0 起；预览按它寻址。 */
export interface CorpusMessage {
  readonly index: number
  readonly role: 'user' | 'assistant'
  readonly time: number
  readonly text: string
}

/** 单条会话的抽取预算：正文总字符数上限，防「压缩包小、解出来巨大」。 */
export interface ExtractBudget {
  readonly maxChars: number
}

/** 抽取结果：要么正常结束并报条数与字符数，要么超预算整条作废。 */
export type ExtractResult =
  | { readonly ok: true; readonly count: number; readonly chars: number }
  | { readonly ok: false; readonly kind: 'too-large' }

export interface MessageExtractor {
  /** 喂一条日志记录。回调停机后不再产生消息，但**继续计字符**：预算是整条会话的属性，不是一页的属性。 */
  feed(record: SessionRecordLike): void
  /** 已经确定超出预算（调用方可据此提前停止解码后续记录，省掉白读）。 */
  isExhausted(): boolean
  /** 收尾：可重复调用，回同一个结果。 */
  finish(): ExtractResult
}

/** 从 `assistant/message` 的 `message.content[]` 里取文字段：与详情共用同一份 `contentText`。 */
function assistantText(data: unknown): string {
  if (typeof data !== 'object' || data === null) return ''
  const message = (data as Record<string, unknown>).message
  if (typeof message !== 'object' || message === null) return ''
  return contentText((message as Record<string, unknown>).content)
}

/** `user/message` 里只有 `source.kind === 'user'` 才算用户原话；其余（注入、工具回填等）一律不是。 */
function userText(data: unknown): string {
  if (typeof data !== 'object' || data === null) return ''
  const record = data as Record<string, unknown>
  const source = record.source
  if (typeof source !== 'object' || source === null) return ''
  if ((source as Record<string, unknown>).kind !== 'user') return ''
  return contentText(record.content)
}

/**
 * 造一个抽取器。`onMessage` 返回 `false` 表示调用方「够了、不再收命中」（例如本页命中数已满）——
 * 它只停**收集**，不停**计账**：后续消息继续计字符，`finish()` 仍按整条会话报 `ok / too-large`。
 * 这样预算闸属于会话、分页属于传输，任何页都不会出现「先给了命中、后来又说没搜完」的半截结论。
 */
export function createMessageExtractor(
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- 与 `walkSessionLog` 同一条契约：不关心返回值 / 返回 false 停机；改成 boolean 会逼每个回调显式 return。
  onMessage: (message: CorpusMessage) => void | false,
  budget: ExtractBudget,
): MessageExtractor {
  let count = 0
  let chars = 0
  let overflowed = false
  let stopped = false

  const emit = (role: CorpusMessage['role'], time: number, text: string): void => {
    if (overflowed || text === '') return
    if (chars + text.length > budget.maxChars) {
      overflowed = true
      return
    }
    chars += text.length
    // 停机后仍走到这里：只计字符，不再产出消息（序号也只数真正产出的消息）。
    if (stopped) return
    const message: CorpusMessage = { index: count, role, time, text }
    count += 1
    if (onMessage(message) === false) stopped = true
  }

  return {
    feed(record: SessionRecordLike): void {
      if (overflowed) return
      const time = typeof record.time === 'number' ? record.time : 0
      switch (record.type) {
        case 'user/message':
          emit('user', time, userText(record.data))
          return
        case 'command/run':
          emit('user', time, userPromptCommandText(record.data))
          return
        case 'assistant/message':
          emit('assistant', time, assistantText(record.data))
          return
        case undefined:
        default:
          // 其余 type 一律不参与：日志词汇表随宿主代次变，认得出多少就摆多少。
          return
      }
    },
    isExhausted(): boolean {
      return overflowed
    },
    finish(): ExtractResult {
      return overflowed ? { ok: false, kind: 'too-large' } : { ok: true, count, chars }
    },
  }
}
