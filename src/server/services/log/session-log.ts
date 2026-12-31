/**
 * 会话日志（`session.vN.jsonl.zstd`）的**逐帧读法**：帧边界交给 `zstd-frames.ts`，这一层只解码。
 * **必须逐帧**：整条日志没有宿主上限，明文不能整本驻留；帧边界不保证落在行边界，下一行的余量按**字节**跨帧带走，
 * 写一半的尾巴跳过并计数。策略（哪些 `type` 算正文、截断多少）不在这里，住 `src/server/services/trash/detail-fold.ts`。
 */
import zlib from 'node:zlib'
import type { FsPort } from '../../adapters/ports/fs-port.js'
import { MAX_READ_BYTES } from '../../adapters/ports/safe-snapshot.js'
import { iterFrameRanges } from './zstd-frames.js'

/** 一行 JSONL 的最小面：`type` / `time` 之外都留在 `data`（或记录根）上，由调用方按 `type` 自己判。 */
export interface SessionRecord {
  type?: string
  time?: number
  /** `session` 那一行把这三个成员挂在**记录根**上（不是 `data` 里），所以这里镜像出来。 */
  id?: string
  createdAt?: number
  cwd?: string
  /** `session` 头里的父会话（fork / subagent 子会话才有）；显示名兜底用它认「这是一条子会话」。 */
  parentSession?: string
  data?: unknown
}

export interface SessionLogStats {
  frames: number
  records: number
  /** 解不开 JSON 的行数（多半就是被切的那半行）。 */
  unparsedLines: number
  /** 整条日志最后一个换行之后的字节数。尾巴缺换行的**完整**记录仍会喂给回调（详情读得到），
   *  但这格有数就会让 `trash/attachment-scan.ts` 的引用扫描判整本损坏、整目录跳过（fail closed，附件红线）。
   *  宿主写盘的行尾约定确认之前不放松这条：约定若是每条记录都带尾换行，这格只在真截断时有数，
   *  完整末行的双口径不会出现。行为由 `tests/server/services/log/session-log.test.ts` 的「完整末行无尾换行」用例钉住。 */
  truncatedTailBytes: number
}

const NEWLINE = 0x0a
const BACKSLASH_U = Buffer.from('\\u', 'utf8')
const BACKSLASH_SLASH = Buffer.from('\\/', 'utf8')

/**
 * 单条会话日志**整本读取**的显式上限（256 MiB）：`readFile` 没有宿主上限，坏文件 / 巨型工具输出能撑到任意大，
 * 超过就按**读不出**处理——不截断、不猜。统一取值住 `safe-snapshot.ts` 的整本读取上限；对应物是 `readFileHead` 那种有界头读。
 */
export const MAX_SESSION_LOG_BYTES = MAX_READ_BYTES

/** 一条会话日志**整本**的读取结果。判别联合：调用方只映射落点，不必自己记得「先 stat 再 read」。 */
export type WholeSessionLogRead =
  | { readonly ok: true; readonly raw: Buffer }
  /** 超过整本或本次上限时只返回 stat 读到的字节数，不读文件内容。 */
  | { readonly ok: false; readonly kind: 'too-large'; readonly size: number }
  /** stat 或 read 抛错；`stage` 区分是哪一步（详情两条原文不同，引用扫描同判「读不出」）。 */
  | { readonly ok: false; readonly kind: 'unreadable'; readonly stage: 'stat' | 'read'; readonly cause: unknown }

/**
 * 整本读取先查大小，`maxBytes` 只能收紧全局上限，恰好达到上限时仍可读。
 * 读错误不折成缺席（ADR-0039），保留失败步骤与原始异常供调用方翻译。
 */
export async function readWholeSessionLog(
  fs: Pick<FsPort, 'statFile' | 'readFile'>,
  path: string,
  maxBytes: number = MAX_SESSION_LOG_BYTES,
): Promise<WholeSessionLogRead> {
  let size: number
  try {
    size = (await fs.statFile(path)).size
  } catch (cause) {
    return { ok: false, kind: 'unreadable', stage: 'stat', cause }
  }
  if (size > MAX_SESSION_LOG_BYTES || size > maxBytes) return { ok: false, kind: 'too-large', size }
  try {
    return { ok: true, raw: await fs.readFile(path) }
  } catch (cause) {
    return { ok: false, kind: 'unreadable', stage: 'read', cause }
  }
}

/**
 * 宿主给每一代日志的词法（取自 `@deepseek-ai/dsh-session-format@0.2.0-rc.2` 的 `CANONICAL_LOG_FILENAME`，`.zstd` 由本仓补）：
 * 裸名 `session.jsonl` 是**第 0 代**，往后是 `session.vN`；`.v0`、前导零、大写、临时名都不是规范名。
 */
const CANONICAL_ZSTD_LOG = /^session(?:\.v([1-9][0-9]*))?\.jsonl\.zstd$/u

/** 这个名字是不是规范日志（任意一代）。附件引用扫描用它区分"老一代日志"与"读不懂的旁文件"。 */
export function isCanonicalSessionLogName(name: string): boolean {
  return CANONICAL_ZSTD_LOG.test(name)
}

/**
 * 同一个会话目录里可以并存多代日志；只读版本号最大的那代（新代含旧代记录且更晚）：读旧代 = 截尾快照，拼接 = 重复计数。
 * 明文（无 `.zstd`）不在此列：本插件的读法逐帧解 zstd，明文得走另一条解码路。
 */
export function pickSessionLog(names: readonly string[]): string | undefined {
  let best: string | undefined
  let bestVersion = -1
  for (const name of names) {
    const match = CANONICAL_ZSTD_LOG.exec(name)
    if (match === null) continue
    const version = match[1] === undefined ? 0 : Number(match[1])
    if (version > bestVersion) {
      bestVersion = version
      best = name
    }
  }
  return best
}

/** 记录喂入面：逐帧 walker 的「切行 JSON.parse + 统计 + 停机」实现，
 *  `stopped` 用函数读，避免闭包写入在 TS / ESLint 眼里成了「永远为假」。 */
export interface RecordFeeder {
  readonly stats: SessionLogStats
  readonly feed: (line: string) => void
  readonly isStopped: () => boolean
}

export function createRecordFeeder(
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- 与 `walkSessionLog` 同一条回调契约。
  onRecord: (record: SessionRecord) => void | false,
): RecordFeeder {
  const stats: SessionLogStats = { frames: 0, records: 0, unparsedLines: 0, truncatedTailBytes: 0 }
  let stopped = false
  return {
    stats,
    isStopped: () => stopped,
    feed: (line: string): void => {
      if (line === '') return
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        stats.unparsedLines += 1
        return
      }
      stats.records += 1
      if (onRecord(parsed !== null && typeof parsed === 'object' ? parsed : {}) === false) stopped = true
    },
  }
}

/** 逐帧 walker 的选项：`tolerateTruncatedTail` 只给前缀读，`shouldStop` 只给可取消的检索扫描。 */
export interface WalkSessionLogOptions {
  readonly tolerateTruncatedTail?: boolean
  /** 首帧是否恰为一条带换行的非空行。读者可在首条记录前核实分帧，不影响跨帧拼行。 */
  readonly onFirstFrame?: (singleLine: boolean) => void
  /** 取消位：帧边界与每喂一行各问一次；为 `true` 时按停机处理，后面的帧不再解。 */
  readonly shouldStop?: () => boolean
  /** 累计解压明文字节上限（防 zstd RLE 炸弹 OOM）；默认 {@link MAX_SESSION_LOG_BYTES}。 */
  readonly maxDecompressedBytes?: number
  /** 字节级行预过滤（供只消费特定记录类型的热路径跳过 85% 无关 `JSON.parse` 与 UTF-8 解码）：
   *  仅当整行字节既不含任一 `lineContains` 针也不含 `\\u` / `\\/` 转义时跳过；会漏计 `records`/`unparsedLines`，故对账/详情不启用。 */
  readonly lineContains?: Buffer | readonly Buffer[]
}

function lineMatchesFilter(buf: Buffer, start: number, end: number, needles: readonly Buffer[]): boolean {
  if (end <= start) return false
  const slice = start === 0 && end === buf.length ? buf : buf.subarray(start, end)
  return (
    needles.some((needle) => slice.includes(needle)) || slice.includes(BACKSLASH_U) || slice.includes(BACKSLASH_SLASH)
  )
}

/**
 * 逐帧走一遍日志，每条记录交给回调。回调返回 `false` = **提前停机**；停机后 `stats` 只是停机前那部分，别拿来做全量对账。
 * `tolerateTruncatedTail` 只给**前缀读**用（尾巴切在帧中间时丢掉不完整的那一帧）；读整本的调用方不传——截断必须响亮失败。
 *
 * **必须逐帧解压**：`zstdDecompressSync` 对拼接的多帧只回第一帧且不报错（Node 26.4 实测），
 * 所以这里不按「相邻帧拼一批一次解」做优化——那条路会静默少读数据。
 */
export function walkSessionLog(
  raw: Buffer,
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- 回调契约是「不关心返回值 / 返回 false 停机」：`void | false` 是它的准确形状，改成 boolean 会逼所有回调显式 return。
  onRecord: (record: SessionRecord) => void | false,
  options: WalkSessionLogOptions = {},
): SessionLogStats {
  const { stats, feed, isStopped } = createRecordFeeder(onRecord)
  const halted = (): boolean => isStopped() || options.shouldStop?.() === true
  const maxDecompressed = options.maxDecompressedBytes ?? MAX_SESSION_LOG_BYTES
  const lineFilter = options.lineContains
  const lineContains = lineFilter === undefined ? undefined : Buffer.isBuffer(lineFilter) ? [lineFilter] : lineFilter
  let decompressedTotal = 0

  /** 上几帧没闭合的那一行片段。只保留小余量副本（不拿 `subarray` 钉住整块多 MB 解压帧），避免 O(K^2) 拼接与 GC 滞留。 */
  let carryChunks: Buffer[] = []
  let carryLength = 0
  for (const { start, end } of iterFrameRanges(raw, options)) {
    if (halted()) break
    stats.frames += 1
    const remainingBudget = maxDecompressed - decompressedTotal
    if (remainingBudget <= 0) {
      throw new Error(`回收站日志第 ${stats.frames} 帧解压超过上限（${maxDecompressed} 字节）`)
    }
    let plain: Buffer
    try {
      plain = zlib.zstdDecompressSync(raw.subarray(start, end), { maxOutputLength: remainingBudget })
    } catch (error) {
      throw new Error(`回收站日志第 ${stats.frames} 帧解压失败：${String(error)}`, { cause: error })
    }
    decompressedTotal += plain.length
    if (decompressedTotal > maxDecompressed) {
      throw new Error(`回收站日志第 ${stats.frames} 帧解压超过上限（${maxDecompressed} 字节）`)
    }
    const firstNewline = plain.indexOf(NEWLINE)
    if (stats.frames === 1) options.onFirstFrame?.(firstNewline > 0 && firstNewline === plain.length - 1)
    if (firstNewline === -1) {
      if (plain.length > 0) {
        // 整帧无换行：记成小块数组，等真正见到换行时一次 Buffer.concat，避免 O(K^2)。
        carryChunks.push(plain)
        carryLength += plain.length
      }
      continue
    }

    const lastNewline = plain.lastIndexOf(NEWLINE)
    // 第一行可能跨帧续接 carryChunks
    if (carryLength > 0) {
      carryChunks.push(plain.subarray(0, firstNewline))
      const bridged = Buffer.concat(carryChunks, carryLength + firstNewline)
      carryChunks = []
      carryLength = 0
      if (lineContains === undefined || lineMatchesFilter(bridged, 0, bridged.length, lineContains)) {
        feed(bridged.toString('utf8'))
      }
    } else if (firstNewline > 0) {
      if (lineContains === undefined || lineMatchesFilter(plain, 0, firstNewline, lineContains)) {
        feed(plain.toString('utf8', 0, firstNewline))
      }
    }

    let pos = firstNewline + 1
    while (pos <= lastNewline && !halted()) {
      const nextNewline = plain.indexOf(NEWLINE, pos)
      const lineEnd = nextNewline === -1 ? lastNewline : nextNewline
      if (lineEnd > pos) {
        if (lineContains === undefined || lineMatchesFilter(plain, pos, lineEnd, lineContains)) {
          feed(plain.toString('utf8', pos, lineEnd))
        }
      }
      pos = lineEnd + 1
    }

    if (lastNewline + 1 < plain.length) {
      const tail = Buffer.from(plain.subarray(lastNewline + 1))
      carryChunks = [tail]
      carryLength = tail.length
    }
  }

  stats.truncatedTailBytes = carryLength
  if (carryLength > 0 && !halted()) {
    const [only] = carryChunks
    const tail = carryChunks.length === 1 && only !== undefined ? only : Buffer.concat(carryChunks, carryLength)
    if (lineContains === undefined || lineMatchesFilter(tail, 0, tail.length, lineContains)) {
      feed(tail.toString('utf8'))
    }
  }
  return stats
}

/**
 * 日志的 **header**：第一行即 header（`type: 'session'`，含 `id` 与 `cwd`）。实测逐字：
 * `{"type":"session","version":4,"id":…,"createdAt":…,"cwd":"…"}`。按 `type` 找**第一条**并停机——
 * 坏一行前缀不该让整条日志判不出身份；找不到回 `undefined`，帧坏了照抛（读不出来 ≠ 没有 header）。
 */
export function readSessionHeader(
  raw: Buffer,
  options: { readonly tolerateTruncatedTail?: boolean } = {},
): SessionRecord | undefined {
  let header: SessionRecord | undefined
  walkSessionLog(
    raw,
    (record) => {
      if (record.type !== 'session') return
      header = record
      return false
    },
    options,
  )
  return header
}
