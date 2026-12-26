/** 列表、正文和附件证明共用同一条日志识别与解码规则。只把定位键交给浏览器。 */
import { createHash } from 'node:crypto'
import zlib from 'node:zlib'
import { z } from 'zod'
import { sessionId as externalSessionId } from '../../adapters/integrations/index.js'
import { createRecordFeeder, walkSessionLog, type SessionRecord } from '../log/session-log.js'
import { sessionDirSegmentOf } from './entry.js'
import { ExternalFiles, UnsupportedExternalLayout } from './external-files.js'

const PREFIX_BYTES = 64 * 1024
const MAX_HEADER_BYTES = 1024 * 1024
const HEADER = z.object({ type: z.literal('session'), version: z.literal(4), id: externalSessionId })

export async function sessionLogIn(files: ExternalFiles, dir: string, onExtraFile: () => void) {
  let log: string | undefined
  for await (const entry of files.children(dir)) {
    if (!entry.isFile()) throw new UnsupportedExternalLayout()
    const { name } = entry
    // 额外元数据和旧代日志不用于预览。证明完整性时调用方拒绝这类目录。
    if (!name.startsWith('session.') || /^session(?:\.v[1-3])?\.jsonl(?:\.zstd)?$/u.test(name)) {
      onExtraFile()
      continue
    }
    const path = await files.observe(dir, name, 'file')
    if (name === 'session.lock') continue
    if (log !== undefined || !/^session\.v4\.jsonl(?:\.zstd)?$/u.test(name)) throw new UnsupportedExternalLayout()
    log = path
  }
  if (log === undefined) throw new UnsupportedExternalLayout()
  return log
}

/** 名称、版本和日志头三者一致才接受；目录段不是可直接信任的会话 id。 */
export function readRecords(
  raw: Buffer,
  segment: string,
  compressed: boolean,
  sink?: { purpose: 'preview' | 'proof'; consume: (record: SessionRecord) => void },
): string {
  const consume = sink?.consume
  const requireTerminator = sink?.purpose === 'proof'
  let sessionId: string | undefined
  const visit = (record: SessionRecord): false | undefined => {
    if (sessionId === undefined) {
      const header = HEADER.safeParse(record)
      if (!header.success || sessionDirSegmentOf(header.data.id) !== segment) throw new UnsupportedExternalLayout()
      sessionId = header.data.id
      if (!consume) return false
      consume(record)
      return
    }
    if (typeof record.type !== 'string' || record.type === 'session') throw new UnsupportedExternalLayout()
    consume?.(record)
    return undefined
  }
  const headerOnly = !consume
  if (compressed) {
    const stats = walkSessionLog(
      raw,
      visit,
      headerOnly ? { tolerateTruncatedTail: true, maxDecompressedBytes: MAX_HEADER_BYTES } : {},
    )
    // 完整但没有换行的最后一条 JSON 可用于展示，附件证明仍要求所有事件闭合。
    if (stats.unparsedLines > 0 || (requireTerminator && stats.truncatedTailBytes > 0)) throw new Error()
  } else {
    const feeder = createRecordFeeder(visit)
    for (let start = 0; start < raw.length && !feeder.isStopped(); ) {
      const end = raw.indexOf(10, start)
      if (end === -1) {
        if (requireTerminator) throw new Error()
        feeder.feed(raw.toString('utf8', start))
        break
      }
      feeder.feed(raw.toString('utf8', start, end))
      start = end + 1
    }
    if (feeder.stats.unparsedLines > 0) throw new Error()
  }
  if (sessionId === undefined) throw new Error()
  return sessionId
}

/** 压缩帧大于探测窗口或单帧解压超限时，只取第一条完整记录。不能用这个结果证明附件引用完整。 */
async function firstLine(raw: Buffer): Promise<Buffer | undefined> {
  const decoder = zlib.createZstdDecompress({
    finishFlush: zlib.constants.ZSTD_e_continue,
    params: { [zlib.constants.ZSTD_d_windowLogMax]: 25 },
  })
  const parts: Buffer[] = []
  let size = 0
  decoder.end(raw)
  for await (const chunk of decoder) {
    if (!Buffer.isBuffer(chunk)) throw new Error()
    const end = chunk.indexOf(10)
    const part = end === -1 ? chunk : chunk.subarray(0, end + 1)
    size += part.length
    if (size > MAX_HEADER_BYTES) throw new UnsupportedExternalLayout()
    parts.push(part)
    if (end !== -1) return Buffer.concat(parts, size)
  }
  return undefined
}

export async function readSessionHeaderId(
  files: ExternalFiles,
  path: string,
  segment: string,
  mode: 'report' | 'presence',
) {
  const compressed = path.endsWith('.zstd')
  const raw = await files.read(path, PREFIX_BYTES)
  try {
    return readRecords(raw, segment, compressed)
  } catch (error) {
    if (error instanceof UnsupportedExternalLayout) throw error
    const overflow =
      error instanceof Error && (error.cause as NodeJS.ErrnoException | undefined)?.code === 'ERR_BUFFER_TOO_LARGE'
    if (raw.length < PREFIX_BYTES && !overflow) throw error
    // 维护时不能把截断帧当成依据。大首帧改走有大小上限的完整性校验，损坏时仍拒绝清理。
    if (mode === 'presence')
      return readRecords(await files.read(path), segment, compressed, { purpose: 'proof', consume: () => undefined })
    // 常规多帧日志走上面的同步快路。只有首行还没解出时才扩展一次输入窗口。
    const line = compressed ? await firstLine(raw) : undefined
    if (line) return readRecords(line, segment, false)
    if (raw.length < PREFIX_BYTES) throw error
    const more = await files.read(path, MAX_HEADER_BYTES + (compressed ? 128 * 1024 : 0))
    const head = compressed ? await firstLine(more) : more
    if (!head || head.indexOf(10) < 0) throw error
    return readRecords(head, segment, false)
  }
}

export class ChangedSessionFile extends Error {}

interface SessionFileLocation {
  root: string
  parent: string | undefined
  sessionId: string
  stamp?: string | undefined
}

/** 只在已登记的根、可选的父目录和编码后的会话段内定位。 */
async function resolveFile(files: ExternalFiles, home: string, location: SessionFileLocation) {
  const root = await files.root(home, location.root)
  if (!root) throw new ChangedSessionFile()
  const parent = location.parent === undefined ? root : await files.observe(root, location.parent, 'directory')
  const segment = sessionDirSegmentOf(location.sessionId)
  const directory = await files.observe(parent, segment, 'directory')
  const file = await sessionLogIn(files, directory, () => undefined)
  if (location.stamp !== undefined && files.stamp(file) !== location.stamp) throw new ChangedSessionFile()
  return { file, segment }
}

/** 清册无法给出创建时间时只记文件身份，不读取正文。 */
export async function hostFileStamp(home: string, projectDir: string, sessionId: string, signal?: AbortSignal) {
  const files = new ExternalFiles(signal)
  const { file } = await resolveFile(files, home, { root: 'sessions', parent: projectDir, sessionId })
  return files.stamp(file)
}

export async function readSessionFile(
  home: string,
  location: SessionFileLocation,
  consume: (record: SessionRecord) => void,
  signal: AbortSignal,
) {
  const files = new ExternalFiles(signal)
  const { file, segment } = await resolveFile(files, home, location)
  const raw = await files.read(file)
  signal.throwIfAborted()
  const id = readRecords(raw, segment, file.endsWith('.zstd'), {
    purpose: 'preview',
    consume,
  })
  if (id !== location.sessionId) throw new ChangedSessionFile()
  await files.verify()
}

/** 一份已核过头的物理副本。按原目录复核；不搜索同名会话，也不缓存文件句柄和原文。 */
export class ExternalLog {
  readonly source = 'external'
  readonly sessionId: string
  readonly readKey: string
  readonly #location: SessionFileLocation

  constructor(sessionId: string, root: string, parent: string | undefined, stamp: string) {
    this.sessionId = sessionId
    this.#location = { root, parent, sessionId, stamp }
    this.readKey = createHash('sha256')
      .update(JSON.stringify([this.source, root, parent, sessionId, stamp]))
      .digest('hex')
  }

  /** 同 ID 的副本按所在分组稳定排序。更新文件时读取键会变，序号不应跟着变化。 */
  static readonly compare = (a: ExternalLog, b: ExternalLog) => {
    if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId ? -1 : 1
    const left = a.#location.parent ?? ''
    const right = b.#location.parent ?? ''
    return left < right ? -1 : left > right ? 1 : 0
  }

  read({ home }: { home: string }, consume: (record: SessionRecord) => void, signal: AbortSignal) {
    return readSessionFile(home, this.#location, consume, signal)
  }
}
