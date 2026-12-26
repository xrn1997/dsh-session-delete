/**
 * 附件原始字节（`GET /attachment`，全仓唯一的二进制响应段）。
 * 寻址只认 sha256 id；kind 只认 image / file，不给「读任意文件」留入口。
 * 所有路径共用一道 `maxAttachmentBytes` 闸；直接 fs 路径按魔数给图片类型，认不出按下载处理。
 * 读取优先走宿主 `attachments` 服务（ADR-0035），缺席或元数据不够才退回直接 fs（旧宿主）。
 * 请求本身不对 ⇒ 400；对象不在 / 超限 / 读失败 ⇒ 200 + 信封。
 */
import type { FsAttachmentPort } from '../adapters/ports/fs-port.js'
import type { SessionDeleteConfig } from '../config.js'
import type {
  AttachmentsPort,
  FileAttachmentRefLike,
  ImageAttachmentRefLike,
  ImageMediaTypeLike,
  StoredImageAttachmentLike,
} from '../adapters/ports/attachments-port.js'
import { AttachmentsUnavailableError } from '../adapters/ports/attachments-port.js'
import { PARAMS } from '../../shared/routes.js'
import {
  attachmentPathOf,
  isAttachmentId,
  scanRequestImageCache,
  scanOrphanAttachments,
  type AttachmentReadDeps,
} from '../services/trash/attachments.js'
import { failureText, routeError, verbErrorText } from '../errors.js'
import type { AttachmentOrphanReportWire } from '../../shared/wire.js'
import type { BinaryResponse } from './route-table.js'

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const IMAGE_MEDIA_TYPES: readonly ImageMediaTypeLike[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

function isImageMediaType(value: string | null): value is ImageMediaTypeLike {
  return value !== null && (IMAGE_MEDIA_TYPES as readonly string[]).includes(value)
}

/** 引用里的正整数字段（bytes / width / height）；缺、空、非整数、非正数都当"元数据不够"，退回直接 fs。 */
function positiveInt(value: string | null): number | undefined {
  if (value === null || value === '') return undefined
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

/** 按魔数认图片类型；认不出回 `undefined`（调用方按未知字节处理，不猜）。 */
function sniffImage(bytes: Buffer): string | undefined {
  if (bytes.length >= PNG_MAGIC.length && bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  const head6 = bytes.subarray(0, 6).toString('ascii')
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif'
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp'
  return undefined
}

/** 下载名过闸：只当头部里的一个串用，不参与寻址；分隔符 / 控制字符 / `..` / 不成对代理项换 `_`，
 *  按码点截 120（不劈代理对，否则 `encodeURIComponent` 会在写头时抛）。 */
function safeFilename(name: string | null | undefined, fallback: string): string {
  const raw = name === null || name === undefined || name === '' ? fallback : name
  // `Array.from` 按码点切分，避开 no-misused-spread 的语法误报；截断不劈代理对。
  const base = Array.from(raw)
    .slice(0, 120)
    .join('')
    // eslint-disable-next-line no-control-regex -- 下载名消毒：控制字符正是被匹配、被替换成 `_` 的对象；去掉它们会让 HEAD 文件名带控制字符。
    .replace(/[\\/:*?"<>|\u0000-\u001f\uD800-\uDFFF]/gu, '_')
    .replace(/\.\./gu, '_')
  return base === '' ? fallback : base
}

/** 读附件只需要 stat + read、宿主 `attachments` 读面与响应上限；执行面（removeDir/removeFile）不给。 */
export interface AttachmentReadPorts {
  fs: FsAttachmentPort
  home: string
  attachments: AttachmentsPort
  config: Pick<SessionDeleteConfig, 'maxAttachmentBytes'>
}

/** 引用里的短 id：错误文案与下载名兜底共用，别让 `sha256:` 前缀的切片散在各处。 */
function shortId(id: string): string {
  return id.slice('sha256:'.length, 'sha256:'.length + 12)
}

/** 普通文件的下载响应；图片认不出类型时也走这一支（Buffer 或流式体都可）。 */
function downloadResponse(body: Buffer | ReadableStream<Uint8Array>, filename: string): BinaryResponse {
  return { body, contentType: 'application/octet-stream', disposition: 'attachment', filename }
}

/** 服务读取/校验失败按 io 上屏，不 fallback 直接 fs：绕过会跳过宿主的校验（ADR-0035 边界）。 */
function attachmentsIoError(id: string, error: unknown): never {
  throw verbErrorText(
    'io',
    failureText('attachment-unreadable', { id }),
    `读取附件失败：${id}（${String(error)}）`,
    error,
  )
}

/** 同一道上限：声明字节、磁盘字节、服务返回字节都从这里过。 */
function assertWithinLimit(id: string, observed: number, maxBytes: number): void {
  if (observed > maxBytes) {
    throw verbErrorText(
      'io',
      failureText('attachment-too-large', { id, max: maxBytes }),
      `附件超过 ${maxBytes} 字节上限：${id}（${observed} 字节）`,
    )
  }
}

/** 流式读超过上限：没有"实际总字节"，原文用 `>上限`。 */
function streamOverflowError(id: string, maxBytes: number) {
  return verbErrorText(
    'io',
    failureText('attachment-too-large', { id, max: maxBytes }),
    `附件超过 ${maxBytes} 字节上限：${id}（>${maxBytes} 字节）`,
  )
}

function streamOverflow(id: string, maxBytes: number): never {
  throw streamOverflowError(id, maxBytes)
}

/** 服务路径要的引用元数据；任一字段不够就回 `undefined`（调用方退回直接 fs，不拿半截 ref 去猜）。 */
function imageServiceRef(id: string, query: URLSearchParams): ImageAttachmentRefLike | undefined {
  const mediaType = query.get(PARAMS.attachmentMediaType)
  const bytes = positiveInt(query.get(PARAMS.attachmentBytes))
  const width = positiveInt(query.get(PARAMS.attachmentWidth))
  const height = positiveInt(query.get(PARAMS.attachmentHeight))
  if (!isImageMediaType(mediaType) || bytes === undefined || width === undefined || height === undefined)
    return undefined
  const name = query.get(PARAMS.attachmentName)
  return {
    attachmentId: id,
    mediaType,
    bytes,
    width,
    height,
    ...(name === null || name === '' ? {} : { name }),
  }
}

function fileServiceRef(id: string, query: URLSearchParams): FileAttachmentRefLike | undefined {
  const bytes = positiveInt(query.get(PARAMS.attachmentBytes))
  const name = query.get(PARAMS.attachmentName)
  // 宿主要求 `name` 是规范叶名；空/缺名是无效引用，按「元数据不够」退回直接 fs。
  if (bytes === undefined || name === null || name === '') return undefined
  return { attachmentId: id, name, bytes }
}

interface ImageServiceRef {
  readonly kind: 'image'
  readonly ref: ImageAttachmentRefLike
}

interface FileServiceRef {
  readonly kind: 'file'
  readonly ref: FileAttachmentRefLike
}

type ServiceRef = ImageServiceRef | FileServiceRef

/** 一次附件读取的归一请求：`id` / `kind` 决定寻址；`name` 只做下载名；`serviceRef` 缺席只是一种 miss。 */
interface AttachmentRequest {
  readonly id: string
  readonly kind: 'image' | 'file'
  readonly name: string | undefined
  readonly serviceRef: ServiceRef | undefined
}

function parseServiceRef(id: string, kind: 'image' | 'file', query: URLSearchParams): ServiceRef | undefined {
  if (kind === 'image') {
    const ref = imageServiceRef(id, query)
    return ref === undefined ? undefined : { kind: 'image', ref }
  }
  const ref = fileServiceRef(id, query)
  return ref === undefined ? undefined : { kind: 'file', ref }
}

/** query 只解析一次：id/kind 的 400 闸与两套引用元数据都在这里收口。 */
function parseAttachmentRequest(query: URLSearchParams): AttachmentRequest {
  const id = query.get(PARAMS.attachmentId)
  const kind = query.get(PARAMS.attachmentKind)
  if (!isAttachmentId(id)) {
    throw routeError('bad-request', 400, `附件 id 需为 sha256:<64 位小写 hex>：${String(id)}`)
  }
  if (kind !== 'image' && kind !== 'file') {
    throw routeError('bad-request', 400, `附件 kind 只认 image / file：${String(kind)}`)
  }
  const name = query.get(PARAMS.attachmentName)
  return {
    id,
    kind,
    name: name === null || name === '' ? undefined : name,
    serviceRef: parseServiceRef(id, kind, query),
  }
}

function toBufferView(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

async function readImageViaAttachments(
  deps: AttachmentReadPorts,
  ref: ImageAttachmentRefLike,
  maxBytes: number,
): Promise<BinaryResponse | undefined> {
  // 引用里的字节数先过一道闸：别为一张已知超限的图先让宿主整份读出来（读后仍按实际字节再判）。
  assertWithinLimit(ref.attachmentId, ref.bytes, maxBytes)
  let stored: StoredImageAttachmentLike
  try {
    stored = await deps.attachments.readImage(ref)
  } catch (error) {
    if (error instanceof AttachmentsUnavailableError) return undefined
    attachmentsIoError(ref.attachmentId, error)
  }
  const body = toBufferView(stored.data)
  assertWithinLimit(ref.attachmentId, body.length, maxBytes)
  return { body, contentType: stored.ref.mediaType, disposition: 'inline' }
}

/** 普通文件走宿主服务的分块读，并**流式转发**（不整份缓冲）：首块读完才决定走流（之前服务消失仍可退回 fs 路径），
 *  后续分块按需求拉取、累计超 `maxBytes` 即中断流；峰值内存降为 O(chunk)。 */
async function readFileViaAttachments(
  deps: AttachmentReadPorts,
  ref: FileAttachmentRefLike,
  maxBytes: number,
): Promise<BinaryResponse | undefined> {
  assertWithinLimit(ref.attachmentId, ref.bytes, maxBytes)
  const iterator = deps.attachments.readFileStream(ref)[Symbol.asyncIterator]()
  const closeIterator = (): void => {
    try {
      void Promise.resolve(iterator.return?.()).catch(() => undefined)
    } catch {
      // 关闭失败不影响已经落地的结论。
    }
  }
  let head: Uint8Array | undefined
  try {
    const first = await iterator.next()
    if (first.done !== true) head = first.value
  } catch (error) {
    if (error instanceof AttachmentsUnavailableError) return undefined
    attachmentsIoError(ref.attachmentId, error)
  }
  const filename = safeFilename(ref.name, shortId(ref.attachmentId))
  if (head === undefined) return downloadResponse(Buffer.alloc(0), filename)
  let total = head.byteLength
  if (total > maxBytes) {
    closeIterator()
    streamOverflow(ref.attachmentId, maxBytes)
  }
  // 后续分块超限时只能中断流（响应头已发）：错误对象先备好，`pull` 里直接交给 `controller.error`。
  const overflowError = streamOverflowError(ref.attachmentId, maxBytes)
  let headPending: Uint8Array | undefined = head
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (headPending !== undefined) {
        const chunk = headPending
        headPending = undefined
        controller.enqueue(chunk)
        return
      }
      try {
        const next = await iterator.next()
        if (next.done === true) {
          controller.close()
          return
        }
        total += next.value.byteLength
        if (total > maxBytes) {
          closeIterator()
          controller.error(overflowError)
          return
        }
        controller.enqueue(next.value)
      } catch (error) {
        closeIterator()
        controller.error(error)
      }
    },
    cancel() {
      closeIterator()
    },
  })
  return downloadResponse(stream, filename)
}

/** 服务优先的唯一入口；`undefined` = 服务缺席 / 元数据不够 / 服务中途消失，调用方退回直接 fs。 */
async function readViaAttachments(
  deps: AttachmentReadPorts,
  request: AttachmentRequest,
  maxBytes: number,
): Promise<BinaryResponse | undefined> {
  if (request.serviceRef === undefined) return undefined
  if (!deps.attachments.available()) return undefined
  const serviceRef = request.serviceRef
  return serviceRef.kind === 'image'
    ? readImageViaAttachments(deps, serviceRef.ref, maxBytes)
    : readFileViaAttachments(deps, serviceRef.ref, maxBytes)
}

/** 旧宿主 / 元数据不够：退回直接 fs（路径仍只由 id 与 kind 推导）。 */
async function readViaFs(
  deps: AttachmentReadPorts,
  request: AttachmentRequest,
  maxBytes: number,
): Promise<BinaryResponse> {
  const path = attachmentPathOf(deps.home, request.kind, request.id)
  let size: number
  try {
    size = (await deps.fs.statFile(path)).size
  } catch (error) {
    // 操作失败 ⇒ 200 + 信封：图片的 onError 拿它当"这张图没了"，不是请求不合法。
    throw verbErrorText(
      'io',
      failureText('attachment-unreadable', { id: request.id }),
      `附件不在：${request.id}（${String(error)}）`,
      error,
    )
  }
  assertWithinLimit(request.id, size, maxBytes)

  let bytes: Buffer
  try {
    // 有界头读：最多多读 1 字节用于超限判别，避免 TOCTOU 竞态文件长大引发 OOM，且读失败同收 attachment-unreadable。
    bytes = await deps.fs.readFileHead(path, maxBytes + 1)
  } catch (error) {
    throw verbErrorText(
      'io',
      failureText('attachment-unreadable', { id: request.id }),
      `读取附件失败：${request.id}（${String(error)}）`,
      error,
    )
  }
  // stat 与 readFileHead 之间文件可能长大：同一道上限，读后按实际字节再判一次。
  assertWithinLimit(request.id, bytes.length, maxBytes)

  if (request.kind === 'file') {
    return downloadResponse(bytes, safeFilename(request.name, shortId(request.id)))
  }
  const contentType = sniffImage(bytes)
  if (contentType === undefined) {
    return downloadResponse(bytes, safeFilename(request.name, `${shortId(request.id)}.bin`))
  }
  return { body: bytes, contentType, disposition: 'inline' }
}

export async function readAttachmentResponse(
  deps: AttachmentReadPorts,
  query: URLSearchParams,
): Promise<BinaryResponse> {
  const request = parseAttachmentRequest(query)
  const maxBytes = deps.config.maxAttachmentBytes
  const served = await readViaAttachments(deps, request, maxBytes)
  if (served !== undefined) return served
  return readViaFs(deps, request, maxBytes)
}

/* ---------------- 孤儿附件报告段（GET /attachment-orphans） ---------------- */
/** 报告比扫描多读一只旋钮（预览条数）；扫描本体仍只认 `maxJsonRefBytes`。 */
export interface AttachmentOrphanReportDeps extends AttachmentReadDeps {
  config: AttachmentReadDeps['config'] & Pick<SessionDeleteConfig, 'orphanPreviewLimit'>
}

export async function reportAttachmentOrphans(deps: AttachmentOrphanReportDeps): Promise<AttachmentOrphanReportWire> {
  const plan = await scanOrphanAttachments(deps)
  if (plan.skipped !== undefined)
    throw verbErrorText('io', plan.skipReasons?.[0]?.text ?? failureText('orphan-refs'), plan.skipped)
  const limit = deps.config.orphanPreviewLimit
  const report = {
    count: plan.entries.length,
    totalBytes: plan.bytes,
    items: plan.entries.slice(0, limit).map((entry) => ({
      attachmentId: entry.id,
      kind: entry.kind,
      ...(entry.name === undefined ? {} : { name: entry.name }),
      bytes: entry.bytes,
    })),
  }
  if (deps.attachmentScope === 'images') return report
  try {
    return { ...report, cache: await scanRequestImageCache(deps) }
  } catch (error) {
    const raw = `读不到请求图片缓存，无法完成检查：${String(error)}`
    throw verbErrorText('io', failureText('orphan-cache'), raw, error)
  }
}
