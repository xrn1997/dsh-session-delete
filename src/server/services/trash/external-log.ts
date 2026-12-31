/** 列表、正文和附件证明共用同一条日志识别与解码规则。只把定位键交给浏览器。 */
import { createHash } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import zlib from 'node:zlib'
import { z } from 'zod'
import { projectDirOfCwd } from '../../adapters/ports/host-port.js'
import { isDependentOrigin, sessionIdShapes } from '../domain/closure.js'
import { sessionId as externalSessionId } from '../../adapters/integrations/index.js'
import { createRecordFeeder, walkSessionLog, type SessionRecord } from '../log/session-log.js'
import { sessionDirSegmentOf } from './entry.js'
import { SafeSnapshot, statOrAbsent, UnsupportedExternalLayout } from '../../adapters/ports/safe-snapshot.js'

const PREFIX_BYTES = 64 * 1024
const MAX_HEADER_BYTES = 1024 * 1024
const HEADER = z.object({ type: z.literal('session'), version: z.literal(4), id: externalSessionId })

export interface ExternalHeader {
  readonly record: SessionRecord
  readonly independentFrame: boolean
}

type HeaderVisitor = (record: SessionRecord, independentFrame: boolean) => void

export async function sessionLogIn(files: SafeSnapshot, dir: string, onExtraFile: () => void) {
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
  sink?: { purpose: 'preview' | 'proof' | 'migration'; consume: (record: SessionRecord) => void },
  onHeader?: HeaderVisitor,
): string {
  const consume = sink?.consume
  const requireTerminator = sink?.purpose === 'proof' || sink?.purpose === 'migration'
  // DSH 恢复后先独立解首帧读头。明文、仅从流中截出的首行、跨帧拼出的头都不能证明这一点。
  let independentFrame = false
  let sessionId: string | undefined
  const visit = (record: SessionRecord): false | undefined => {
    if (sessionId === undefined) {
      if (sink?.purpose === 'migration' && !independentFrame) throw new UnrestorableLog()
      const header = HEADER.safeParse(record)
      if (!header.success || sessionDirSegmentOf(header.data.id) !== segment) throw new UnsupportedExternalLayout()
      sessionId = header.data.id
      onHeader?.(record, independentFrame)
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
    const stats = walkSessionLog(raw, visit, {
      ...(headerOnly ? { tolerateTruncatedTail: true, maxDecompressedBytes: MAX_HEADER_BYTES } : {}),
      onFirstFrame(singleLine) {
        independentFrame = singleLine
      },
    })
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
async function firstLine(raw: Buffer) {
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
    if (end !== -1) return { line: Buffer.concat(parts, size), hasMore: end + 1 < chunk.length }
  }
  return undefined
}

export async function readSessionHeaderId(
  files: SafeSnapshot,
  path: string,
  segment: string,
  mode: 'report' | 'presence',
  onHeader?: HeaderVisitor,
) {
  const compressed = path.endsWith('.zstd')
  const raw = await files.read(path, PREFIX_BYTES)
  try {
    return readRecords(raw, segment, compressed, undefined, onHeader)
  } catch (error) {
    if (error instanceof UnsupportedExternalLayout) throw error
    const overflow =
      error instanceof Error && (error.cause as NodeJS.ErrnoException | undefined)?.code === 'ERR_BUFFER_TOO_LARGE'
    if (raw.length < PREFIX_BYTES && !overflow) throw error
    // 维护时不能把截断帧当成依据。大首帧改走有大小上限的完整性校验，损坏时仍拒绝清理。
    if (mode === 'presence')
      return readRecords(await files.read(path), segment, compressed, { purpose: 'proof', consume: () => undefined })
    // 首行后还有数据或解压已越界，首帧就不可能是合规的独立头。只保留预览，避免为大合帧再读一遍。
    const first = compressed ? await firstLine(raw) : undefined
    if (first && (first.hasMore || overflow)) return readRecords(first.line, segment, false, undefined, onHeader)
    if (raw.length < PREFIX_BYTES) throw error
    const more = await files.read(path, MAX_HEADER_BYTES + (compressed ? 128 * 1024 : 0))
    // 窗口可能截在会话头、校验和或下一帧 magic 中间。扩窗后先核实帧边界，再退到仅供预览的首行。
    if (compressed) {
      try {
        return readRecords(more, segment, true, undefined, onHeader)
      } catch (cause) {
        if (cause instanceof UnsupportedExternalLayout) throw cause
      }
    }
    const head = compressed ? (first ?? (await firstLine(more)))?.line : more
    if (!head || head.indexOf(10) < 0) throw error
    return readRecords(head, segment, false, undefined, onHeader)
  }
}

export class ChangedSessionFile extends Error {}

interface SessionFileLocation {
  root: string
  parent: string
  sessionId: string
  stamp?: string | undefined
}

/** 只在已登记的根、父目录和编码后的会话段内定位。 */
async function resolveFile(files: SafeSnapshot, home: string, location: SessionFileLocation, strict = false) {
  const root = await files.root(home, location.root)
  if (!root) throw new ChangedSessionFile()
  const parent = await files.observe(root, location.parent, 'directory')
  const segment = sessionDirSegmentOf(location.sessionId)
  const directory = await files.observe(parent, segment, 'directory')
  const file = await sessionLogIn(files, directory, () => {
    if (strict) throw new UnsupportedExternalLayout()
  })
  if (location.stamp !== undefined && files.stamp(file) !== location.stamp) throw new ChangedSessionFile()
  return { file, segment, directory }
}

/** 清册无法给出创建时间时只记文件身份，不读取正文。 */
export async function hostFileStamp(home: string, projectDir: string, sessionId: string, signal?: AbortSignal) {
  const files = new SafeSnapshot(signal)
  const { file } = await resolveFile(files, home, { root: 'sessions', parent: projectDir, sessionId })
  return files.stamp(file)
}

export async function readSessionFile(
  home: string,
  location: SessionFileLocation,
  consume: (record: SessionRecord) => void,
  signal: AbortSignal,
) {
  const files = new SafeSnapshot(signal)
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

const origin = z.object({
  origin: z.string().optional(),
  parentSession: externalSessionId.optional(),
})

// 对齐宿主 dsh-session-persistence-jsonl v4 的可列举头。旧日志仍可预览，恢复时宿主必须认得原文件。
const count = z
  .int()
  .nonnegative()
  .refine((value) => !Object.is(value, -0))
const restorableHeader = z.strictObject({
  ...HEADER.shape,
  createdAt: count,
  isSeeded: z.boolean(),
  delegationDepth: count,
  cwd: z.string().max(32768).refine(isAbsolute).optional(),
  origin: z.enum(['subagent', 'side', 'rewind']).optional(),
  parentSession: externalSessionId.optional(),
  agentPreset: z.string().optional(),
})

// dsh-session-format-v3-to-v4 沿用 v2 行信封，dsh-session 还会校验消息身份。
// 只在确认迁入前检查结构，避免展示或附件扫描依赖宿主回放。插件自定义事件内容不在这里解释。
const eventEnvelope = z.strictObject({
  type: z.string().min(1),
  seq: count,
  time: z.int(),
  data: z.unknown(),
  surfaceOp: z.unknown().optional(),
  sourceEventSeqs: z.unknown().optional(),
  ignorable: z.literal(true).optional(),
})
const operation = z.union([
  z.literal('append'),
  z.strictObject({ op: z.literal('replace'), startSeq: count, endSeq: count }),
])
const message = z.object({
  id: z.string().min(1),
  role: z.string(),
  source: z.object({ kind: z.string().min(1) }),
  content: z.unknown().refine(Array.isArray),
})
const wrappedMessage = z.object({ message })
const inherited = z.object({ inherited: z.boolean().optional() })
const roles = new Map([
  ['user/message', 'user'],
  ['developer/message', 'developer'],
  ['system/message', 'system'],
  ['assistant/message', 'assistant'],
  ['tool/result', 'tool'],
])

export class UnrestorableLog extends Error {}

function verifyMigrationLog(raw: Buffer, segment: string) {
  const state = { next: 0, seeded: false, endSeed: false }
  function consume(record: SessionRecord) {
    if (record.type === 'session') {
      state.seeded = restorableHeader.parse(record).isSeeded
      return
    }
    const row = eventEnvelope.parse(record)
    if (row.seq !== state.next++ || row.data === undefined) throw new UnrestorableLog()
    if (row.type === 'session/end-seed' && inherited.parse(row.data).inherited) state.endSeed = true
    const role = roles.get(row.type)
    if (!role) return
    const op = operation.parse(row.surfaceOp)
    if (op !== 'append' && (op.startSeq > op.endSeq || op.endSeq >= row.seq)) throw new UnrestorableLog()
    const item = role === 'user' ? message.parse(row.data) : wrappedMessage.parse(row.data).message
    if (item.role !== role) throw new UnrestorableLog()
  }
  try {
    const id = readRecords(raw, segment, true, { purpose: 'migration', consume })
    if (state.seeded !== state.endSeed) throw new UnrestorableLog()
    return id
  } catch {
    throw new UnrestorableLog()
  }
}

/** 一份已核过头的物理副本。按原目录复核；不搜索同名会话，也不缓存文件句柄和原文。 */
export class ExternalLog {
  readonly source = 'external'
  readonly sessionId: string
  readonly readKey: string
  readonly #location: SessionFileLocation
  readonly #directoryStamp: string
  readonly projectDir: string | undefined
  readonly dependent: boolean
  readonly parentId: string | undefined
  readonly sizeBytes: number

  constructor(
    sessionId: string,
    root: string,
    parent: string,
    files: SafeSnapshot,
    dir: string,
    file: string,
    header: ExternalHeader | undefined,
    matchProject: boolean,
  ) {
    const stamp = files.stamp(file)
    this.sizeBytes = files.size(file)
    this.#directoryStamp = files.stamp(dir)
    const parsed = origin.safeParse(header?.record)
    this.dependent = parsed.success && isDependentOrigin(parsed.data.origin)
    this.parentId = this.dependent ? parsed.data?.parentSession : undefined
    // 回收站回放和崩溃恢复均只认规范 zstd 日志。项目只从已验头推导，不用外部清单给的路径。
    const restorable = restorableHeader.safeParse(header?.record)
    if (restorable.success && header?.independentFrame) {
      const project = projectDirOfCwd(restorable.data.cwd)
      if (!matchProject || project === parent) this.projectDir = project
    }
    this.sessionId = sessionId
    this.#location = { root, parent, sessionId, stamp }
    this.readKey = createHash('sha256')
      .update(JSON.stringify([this.source, root, parent, sessionId, stamp, this.#directoryStamp]))
      .digest('hex')
  }

  /** 唯一可移入的外部来源路径。只从已核实的白名单根重建，不消费外部清册或客户端路径。 */
  async migrationDirectory(home: string, full: boolean): Promise<string> {
    if (!this.projectDir || this.dependent) throw new UnsupportedExternalLayout()
    const files = new SafeSnapshot()
    const { file, segment, directory } = await resolveFile(files, home, this.#location, true)
    if (files.stamp(directory) !== this.#directoryStamp) throw new ChangedSessionFile()
    const root = await files.root(home, 'sessions')
    if (!root) throw new ChangedSessionFile()
    const project = await files.observe(root, this.projectDir, 'directory')
    for (const id of sessionIdShapes(this.sessionId)) {
      if (await statOrAbsent(join(project, sessionDirSegmentOf(id)))) throw new ChangedSessionFile()
    }
    if (full) {
      const id = verifyMigrationLog(await files.read(file), segment)
      if (id !== this.sessionId) throw new ChangedSessionFile()
    }
    await files.verify()
    return directory
  }

  /** 同 ID 的副本按所在分组稳定排序。更新文件时读取键会变，序号不应跟着变化。 */
  static readonly compare = (a: ExternalLog, b: ExternalLog) => {
    if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId ? -1 : 1
    const left = a.#location.parent
    const right = b.#location.parent
    return left < right ? -1 : left > right ? 1 : 0
  }

  read({ home }: { home: string }, consume: (record: SessionRecord) => void, signal: AbortSignal) {
    return readSessionFile(home, this.#location, consume, signal)
  }
}
