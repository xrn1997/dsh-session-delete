/**
 * 附件引用与路径：内容块提取、ID / 路径闸、日志与活体会话事件里的附件引用扫描。
 * 引用扫描与独占计划在 `attachment-scan.ts` / `attachment-removal.ts`。
 */
import path from 'node:path'
import { z } from 'zod'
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

export type AttachmentKind = AttachmentRef['kind']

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

/** 图片与普通文件是两个内容寻址 store：同一个 sha256 可以同时是一张图和一份文件。
 *  引用集必须按 kind 分桶，内部映射的键也带 kind，不能拿裸 id 当唯一键。 */
export interface AttachmentRefSets {
  images: Set<string>
  files: Set<string>
}

export function emptyAttachmentRefSets(): AttachmentRefSets {
  return { images: new Set(), files: new Set() }
}

export function addAttachmentRefSets(target: AttachmentRefSets, source: AttachmentRefSets): void {
  for (const id of source.images) target.images.add(id)
  for (const id of source.files) target.files.add(id)
}

export function hasAttachmentRef(refs: AttachmentRefSets, kind: AttachmentKind, id: string): boolean {
  return (kind === 'image' ? refs.images : refs.files).has(id)
}

/** 批内映射用的唯一键：`kind` 是闭集，冒号只作分隔；裸 id 自带的 `sha256:` 在分隔符之后不受影响。 */
export function attachmentKeyOf(kind: AttachmentKind, id: string): string {
  return `${kind}:${id}`
}

/** `attachmentKeyOf` 的逆：只认两个已知 kind，其余形状回 `undefined`（内部键也当不可信输入校验）。 */
export function parseAttachmentKey(key: string): { readonly kind: AttachmentKind; readonly id: string } | undefined {
  const separator = key.indexOf(':')
  if (separator <= 0) return undefined
  const kind = key.slice(0, separator)
  if (kind !== 'image' && kind !== 'file') return undefined
  const id = key.slice(separator + 1)
  if (!isAttachmentId(id)) return undefined
  return { kind, id }
}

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

/** 普通文件附件另有一层按展示名建的文件名别名：`attachments/v1/files/<2hex>/<sha>/<name>`。
 *  它是与 `file-objects` 对象共享 inode 的硬链接；删对象不删别名不会释放空间，两处都要清。 */
export function fileAliasDirOf(home: string, id: string): string {
  if (!isAttachmentId(id)) throw new Error(`附件 id 形状不对：${id}`)
  const hex = id.slice('sha256:'.length)
  const base = `${home}/attachments/v1/files/${hex.slice(0, 2)}`
  const dir = `${base}/${hex}`
  const rel = path.relative(path.resolve(base), path.resolve(dir))
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`附件路径越界：${id}`)
  }
  return dir
}

/** 一个内容块的附件读数；`image` / `file` 之外的类型与畸形块回 `undefined`。 */
function attachmentRefOf(part: Record<string, unknown>, kind: 'image' | 'file'): AttachmentRef | undefined {
  const attachment = part.attachment
  if (!isRecord(attachment)) return undefined
  const id = attachment.attachmentId
  if (!isAttachmentId(id)) return undefined
  if (kind === 'image') {
    return {
      kind: 'image',
      id,
      ...(typeof attachment.mediaType === 'string' ? { mediaType: attachment.mediaType } : {}),
      bytes: numberOf(attachment.bytes),
      ...(numberOf(attachment.width) > 0 ? { width: numberOf(attachment.width) } : {}),
      ...(numberOf(attachment.height) > 0 ? { height: numberOf(attachment.height) } : {}),
      ...(typeof attachment.name === 'string' ? { name: attachment.name } : {}),
    }
  }
  return {
    kind: 'file',
    id,
    name: typeof attachment.name === 'string' ? attachment.name : '',
    bytes: numberOf(attachment.bytes),
  }
}

/** 内容块数组里的附件块（深度优先、保原序）：`image` / `file` 结构块之外，还下探带 `content[]` 的嵌套块——
 *  v0–v3 的 `tool-result` 包装把工具结果内容（含图片引用）放在自己的 `content` 里；只认结构化块，不扫任意字符串。 */
export function attachmentsInContent(content: unknown): AttachmentRef[] {
  if (!Array.isArray(content)) return []
  const out: AttachmentRef[] = []
  // 显式栈（不递归）：畸形日志的嵌套深度不受控，不能吃满调用栈。
  const stack: unknown[] = []
  const pushReversed = (items: readonly unknown[]): void => {
    for (let index = items.length - 1; index >= 0; index -= 1) stack.push(items[index])
  }
  pushReversed(content)
  while (stack.length > 0) {
    const part = stack.pop()
    if (!isRecord(part)) continue
    const kind = part.type
    if (kind === 'image' || kind === 'file') {
      const ref = attachmentRefOf(part, kind)
      if (ref !== undefined) out.push(ref)
      continue
    }
    if (Array.isArray(part.content)) pushReversed(part.content)
  }
  return out
}

/** 一条日志记录里可能承载内容块数组的位置：覆盖宿主 `SessionEventMap` 的全部消息/内容块载体——
 *  `data.content`（`user/message`、`tool/code-dispatch`、`tool/ptc-dispatch` 等）、`data.message.content`
 *  （system / developer / assistant / `tool/result` / team 消息等）、`agent/inbox/spliced` 的 `data.inserted[].content`、
 *  `session/title-llm-request` 的 `data.messages[].content`、`compaction/summary` 的 `data.summary` / `data.rawOutput`、
 *  `assistant/message` / `assistant/attempt` 的 `data.stream[]` 里 `block-end` 的 `block`（v0/v1 顶层 `assistant/chunk` 在 `data.chunk.block`）。
 *  漏一处就是删会话时漏清独占附件、或在剩余引用里看不见它。 */
function contentArraysOf(record: Pick<SessionRecord, 'data'>): unknown[] {
  const data = record.data
  if (!isRecord(data)) return []
  const out: unknown[] = []
  const pushBlockEnd = (chunk: unknown): void => {
    if (isRecord(chunk) && chunk.type === 'block-end' && isRecord(chunk.block)) out.push([chunk.block])
  }
  if (Array.isArray(data.content)) out.push(data.content)
  if (isRecord(data.message) && Array.isArray(data.message.content)) out.push(data.message.content)
  if (Array.isArray(data.inserted)) {
    for (const message of data.inserted) {
      if (isRecord(message) && Array.isArray(message.content)) out.push(message.content)
    }
  }
  if (Array.isArray(data.messages)) {
    for (const message of data.messages) {
      if (isRecord(message) && Array.isArray(message.content)) out.push(message.content)
    }
  }
  if (Array.isArray(data.summary)) out.push(data.summary)
  if (Array.isArray(data.rawOutput)) out.push(data.rawOutput)
  if (Array.isArray(data.stream)) {
    for (const entry of data.stream) {
      if (isRecord(entry) && entry.type === 'chunk') pushBlockEnd(entry.chunk)
    }
  }
  pushBlockEnd(data.chunk)
  return out
}

/** v0–v4 共用的身份字段。更新宿主格式时先核实新事件的附件载体，再放开代次。 */
const HEADER = z.object({
  type: z.literal('session'),
  version: z.int().min(0).max(4),
  id: z.string().refine((id) => id.trim() !== ''),
  createdAt: z.int().nonnegative(),
})

/**
 * 只有首条记录为本代会话头、后续记录均为事件且整本闭合，引用扫描才能证明「没有引用」。
 * `walkSessionLog` 对坏行与截断尾巴只计数，详情与检索仍可容错。
 */
export function scanAttachmentIdsInLog(raw: Buffer) {
  const refs = emptyAttachmentRefSets()
  let header: z.infer<typeof HEADER> | undefined
  let damaged: string | undefined
  const stats = walkSessionLog(raw, (record) => {
    if (header === undefined) {
      const parsed = HEADER.safeParse(record)
      if (!parsed.success) return false
      header = parsed.data
      return undefined
    }
    if (typeof record.type !== 'string' || record.type.trim() === '' || record.type === 'session') {
      damaged = '无效的会话事件'
      return false
    }
    addEventAttachmentRefs(refs, record)
    return undefined
  })
  if (stats.unparsedLines > 0 || stats.truncatedTailBytes > 0)
    damaged = `日志不完整（坏行 ${stats.unparsedLines} 条、截断尾巴 ${stats.truncatedTailBytes} 字节）`
  if (header === undefined || damaged !== undefined)
    return { refs: emptyAttachmentRefSets(), damaged: damaged ?? '缺少有效会话头' }
  return { refs, header }
}

/** 宿主日志、活体快照和外部归档都逐条汇入本轮引用集，避免为每条事件新建两份集合。 */
export function addEventAttachmentRefs(refs: AttachmentRefSets, event: Pick<SessionRecord, 'data'>): void {
  for (const content of contentArraysOf(event)) {
    for (const ref of attachmentsInContent(content)) {
      if (ref.kind === 'image') refs.images.add(ref.id)
      else refs.files.add(ref.id)
    }
  }
}
