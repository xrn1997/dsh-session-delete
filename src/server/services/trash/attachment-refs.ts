/**
 * 附件引用与路径：内容块提取、ID / 路径闸、日志里的图片引用扫描。
 * 引用扫描与独占计划在 `attachment-scan.ts` / `attachment-removal.ts`。
 */
import path from 'node:path'
import { isAbsentPath } from '../../adapters/ports/fs-port.js'
import { walkSessionLog, type SessionRecord } from '../log/session-log.js'

export interface ImageRef {
  kind: 'image'
  id: string
  mediaType?: string
  bytes: number
  width?: number
  height?: number
  name?: string
}

export interface FileRef {
  kind: 'file'
  id: string
  name: string
  bytes: number
}

export type AttachmentRef = ImageRef | FileRef

const ATTACHMENT_ID = /^sha256:[0-9a-f]{64}$/u

/** 合法附件 ID：形状是 `sha256:` + 64 位小写十六进制。谓词必须收成**模板字面量形状**而不是 `string`：`attachmentPathOf` 里
 *  `!isAttachmentId(id)` 的假支若按「是 string」取反会被 TS 收成 `never`（参数本来就是 string），插值就成了 never 读数。 */
export function isAttachmentId(value: unknown): value is `sha256:${string}` {
  return typeof value === 'string' && ATTACHMENT_ID.test(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function numberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/** 路径缺席的判据只有一处：`src/server/adapters/ports/fs-port.ts` 的 `isAbsentPath`（ENOENT / ENOTDIR）。`statFile` / `readFile` / `sizeOfDir` 的读错误里，
 *  "不在"只认这两枚；权限、盘挂、I/O 错误都必须露成读不出（ADR-0039），别在这里另写只有 ENOENT 的抄本。 */
export const isMissing = isAbsentPath

/** 合法附件 ID → 宿主附件库里的绝对路径。`name` 不参与拼接。 */
export function attachmentPathOf(home: string, kind: 'image' | 'file', id: string): string {
  if (!isAttachmentId(id)) throw new Error(`附件 id 形状不对：${id}`)
  const hex = id.slice('sha256:'.length)
  const root = kind === 'image' ? 'objects' : 'file-objects'
  const base = `${home}/attachments/v1/${root}`
  const file = `${base}/${hex.slice(0, 2)}/${hex}`
  // 纵深防御：即便上面的正则将来被改宽，解析结果也必须仍在 store 根下。按**目录包含关系**判（resolve + relative），
  // 不按字符串前缀——前缀判会被 `../` 之类骗过去。
  const rel = path.relative(path.resolve(base), path.resolve(file))
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`附件路径越界：${id}`)
  }
  return file
}

/** 一条消息的 `content[]` 里的附件块；畸形 id / 非附件段一律跳过。 */
export function attachmentsInContent(content: unknown): AttachmentRef[] {
  if (!Array.isArray(content)) return []
  const out: AttachmentRef[] = []
  for (const part of content) {
    if (!isRecord(part)) continue
    const type = part.type
    const attachment = part.attachment
    if ((type !== 'image' && type !== 'file') || !isRecord(attachment)) continue
    const id = attachment.attachmentId
    if (!isAttachmentId(id)) continue
    if (type === 'image') {
      out.push({
        kind: 'image',
        id,
        ...(typeof attachment.mediaType === 'string' ? { mediaType: attachment.mediaType } : {}),
        bytes: numberOf(attachment.bytes),
        ...(numberOf(attachment.width) > 0 ? { width: numberOf(attachment.width) } : {}),
        ...(numberOf(attachment.height) > 0 ? { height: numberOf(attachment.height) } : {}),
        ...(typeof attachment.name === 'string' ? { name: attachment.name } : {}),
      })
    } else {
      out.push({
        kind: 'file',
        id,
        name: typeof attachment.name === 'string' ? attachment.name : '',
        bytes: numberOf(attachment.bytes),
      })
    }
  }
  return out
}

function contentArraysOf(record: SessionRecord): unknown[] {
  const data = record.data
  if (!isRecord(data)) return []
  const out: unknown[] = []
  if (Array.isArray(data.content)) out.push(data.content)
  if (isRecord(data.message) && Array.isArray(data.message.content)) out.push(data.message.content)
  return out
}

/** 一条日志的图片 id 读数，外加「这条日志是否完整」的判据。 */
interface LogImageIds {
  ids: Set<string>
  /** 有值 = 日志不完整（坏行 / 截断尾巴），它的引用集合不可信。 */
  damaged?: string
}

/**
 * `walkSessionLog` 对坏行与截断尾巴是**跳过并计数**，不抛：引用扫描只看解析出来的记录，就会把"少读了一行"当成"那一行没有引用"。
 * `.damaged` 有值 ⇒ 调用方必须按不可读处理。
 */
export function scanImageIdsInLog(raw: Buffer): LogImageIds {
  const ids = new Set<string>()
  const stats = walkSessionLog(raw, (record) => {
    for (const content of contentArraysOf(record)) {
      for (const ref of attachmentsInContent(content)) if (ref.kind === 'image') ids.add(ref.id)
    }
  })
  const damaged =
    stats.unparsedLines > 0 || stats.truncatedTailBytes > 0
      ? `日志不完整（坏行 ${stats.unparsedLines} 条、截断尾巴 ${stats.truncatedTailBytes} 字节）`
      : undefined
  return { ids, ...(damaged === undefined ? {} : { damaged }) }
}
