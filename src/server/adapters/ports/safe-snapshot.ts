/**
 * 只读安全快照：数据根可跟随宿主配置的符号链接或目录联接，根下逐层 lstat 拒绝链接；
 * 文件身份按句柄与路径双重核对，读取前后都不接受替换。第三方索引与外部会话目录共用这一套口径。
 */
import { type BigIntStats, constants, type Dirent } from 'node:fs'
import { lstat, open, opendir, realpath, stat, type FileHandle } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { mapLimit } from '../../services/domain/map-limit.js'
import { isAbsentPath } from './fs-port.js'

export const MAX_INDEX_BYTES = 16 * 1024 * 1024
/** 单文件整本读取上限；会话日志与外部文件共用同一档。 */
export const MAX_READ_BYTES = 256 * 1024 * 1024
const MAX_INSTANCES = 128
const ENTRY_LIMIT = 16_384
export const HOST_ENTRY_LIMIT = 200_000
const TOTAL_BYTES = 1024 * 1024 * 1024

export class UnsupportedExternalLayout extends Error {}

function identity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.mode, stat.nlink, stat.size].join('/')
}

// 平台未提供的标志位经按位或折成 0，仍在读取前后核对 lstat 与同一句柄身份。
const OPEN_FLAGS =
  process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

// 字节数限制挡不住由短值组成的巨大数组。解析前限制结构规模，跳过引号内的标点，
// 避免 JSON.parse 分配过多节点或校验器一次构造数百万个字段错误。
function parseIndex(bytes: Buffer): unknown {
  let depth = 0
  let budget = 150_000
  let quoted = false
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]
    if (byte === 0x22) quoted = !quoted
    else if (quoted) {
      if (byte === 0x5c) i++
    } else if (byte === 0x7b || byte === 0x5b) {
      if (++depth > 96 || --budget < 0) throw new Error()
    } else if (byte === 0x7d || byte === 0x5d) depth--
    else if (byte === 0x2c && --budget < 0) throw new Error()
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes), (key, value: unknown) => {
    if (key === '__proto__') throw new Error()
    return value
  })
}

export type DirectoryLookup = (parts: readonly string[]) => Promise<string>

// 数据根跟随宿主配置的软链或联接，根下的索引路径逐层拒绝链接。只枚举白名单内的一层实例目录，
// 目录名来自 Dirent；不接受 HTTP 字段、第三方配置或索引里的任何路径。
export function directoryLookup(home: string): DirectoryLookup {
  let canonicalHome: Promise<string> | undefined
  // 仅单趟探测共享父目录结果，尤其是多个渠道共同缺席的 integrations/。
  // 读后复核和下一次写前复查各自新建，绝不跨请求缓存。
  const checked = new Map<string, Promise<string>>()
  const root = () =>
    (canonicalHome ??= realpath(home).then(async (canonical) => {
      if (!(await stat(canonical, { bigint: true })).isDirectory()) throw new Error()
      return canonical
    }))
  return (parts) => {
    let current = root()
    for (const part of parts) {
      current = current.then(async (parent) => {
        const path = join(parent, part)
        const cached = checked.get(path)
        if (cached) return cached
        const pending = (async () => {
          if (!(await lstat(path, { bigint: true })).isDirectory()) throw new Error()
          if (relative(path, await realpath(path)) !== '') throw new Error()
          return path
        })()
        checked.set(path, pending)
        return pending
      })
    }
    return current
  }
}

export async function instances(directory: DirectoryLookup, parts: readonly string[]): Promise<string[] | undefined> {
  let parent: string
  try {
    parent = await directory(parts)
  } catch (error) {
    return isAbsentPath(error) ? [] : undefined
  }
  try {
    const result: string[] = []
    let count = 0
    for await (const item of await opendir(parent)) {
      if (++count > MAX_INSTANCES) return undefined
      if (!item.isDirectory() && !item.isSymbolicLink()) continue
      if (!/^[^\\/:]+$/.test(item.name) || item.name === '.' || item.name === '..') return undefined
      result.push(item.name)
    }
    return result.sort()
  } catch {
    return undefined
  }
}

export interface FileStamp {
  readonly path: string
  readonly stamp: string
  readonly size: number
}

export async function statIndex(
  directory: DirectoryLookup,
  parts: readonly string[],
  file: string,
): Promise<FileStamp | 'missing' | 'unreadable'> {
  try {
    const path = join(await directory(parts), file)
    const stat = await lstat(path, { bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error()
    return { path, stamp: identity(stat), size: Number(stat.size) }
  } catch (error) {
    return isAbsentPath(error) ? 'missing' : 'unreadable'
  }
}

async function openVerified(path: string, expected: string): Promise<{ handle: FileHandle; size: number }> {
  const handle = await open(path, OPEN_FLAGS)
  try {
    const current = await handle.stat({ bigint: true })
    if (!current.isFile() || identity(current) !== expected) throw new Error()
    return { handle, size: Number(current.size) }
  } catch (error) {
    await handle.close()
    throw error
  }
}

async function readExact(handle: FileHandle, length: number, signal?: AbortSignal): Promise<Buffer> {
  const raw = Buffer.allocUnsafe(length)
  for (let offset = 0; offset < length; ) {
    signal?.throwIfAborted()
    const { bytesRead } = await handle.read(raw, offset, length - offset, offset)
    if (bytesRead === 0) throw new Error()
    offset += bytesRead
  }
  return raw
}

// 只读探测与批量复核不打开文件。读快照时校验打开的文件和最终路径，
// 另一进程在其间原子发布或原地改写都丢弃整份快照，不返回半份关系。
export async function readIndex(
  home: string,
  parts: readonly string[],
  file: string,
  index: FileStamp,
): Promise<unknown> {
  if (index.size > MAX_INDEX_BYTES) throw new Error()
  const check = async () => {
    const current = await statIndex(directoryLookup(home), parts, file)
    if (typeof current === 'string' || current.stamp !== index.stamp) throw new Error()
  }
  const { handle, size } = await openVerified(index.path, index.stamp)
  try {
    await check()
    if (size !== index.size) throw new Error()
    const bytes = await readExact(handle, index.size)
    const after = await handle.stat({ bigint: true })
    if (!after.isFile() || identity(after) !== index.stamp) throw new Error()
    await check()
    if (file.endsWith('.jsonl')) return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return parseIndex(bytes)
  } finally {
    await handle.close()
  }
}

export async function statOrAbsent(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if (isAbsentPath(error)) return undefined
    throw error
  }
}

/** 状态化只读快照：记录已观察路径的身份，读取按句柄与路径双重核对，结束后整批 verify。 */
export class SafeSnapshot {
  readonly signal: AbortSignal | undefined
  constructor(signal?: AbortSignal) {
    this.signal = signal
  }
  private readonly observed = new Map<string, string | undefined>()
  /** 仅记录外层容器目录（根、项目、工作区/指纹父目录），供逐份清理时的轻量结构变更复核。 */
  private readonly containers = new Map<string, string | undefined>()
  private readonly sizes = new Map<string, number>()
  private entries = 0
  private bytes = 0

  async root(home: string, name: string): Promise<string | undefined> {
    const path = join(home, name)
    const stat = await statOrAbsent(path)
    if (stat === undefined) {
      this.observed.set(path, undefined)
      this.containers.set(path, undefined)
      return undefined
    }
    if (!stat.isDirectory()) throw new UnsupportedExternalLayout()
    const canonical = join(await realpath(home), name)
    if (relative(canonical, await realpath(path)) !== '') throw new UnsupportedExternalLayout()
    const id = identity(stat)
    this.observed.set(canonical, id)
    this.containers.set(canonical, id)
    return canonical
  }

  async childDir(canonicalParent: string, name: string): Promise<string> {
    const path = join(canonicalParent, name)
    const stat = await statOrAbsent(path)
    if (!stat || !stat.isDirectory() || relative(path, await realpath(path)) !== '')
      throw new UnsupportedExternalLayout()
    const id = identity(stat)
    this.observed.set(path, id)
    this.containers.set(path, id)
    return path
  }

  async *children(parent: string, limit = ENTRY_LIMIT): AsyncGenerator<Dirent> {
    for await (const entry of await opendir(parent)) {
      this.signal?.throwIfAborted()
      if (++this.entries > limit) throw new UnsupportedExternalLayout()
      yield entry
    }
  }

  async observe(parent: string, name: string, kind: 'directory' | 'file', container = false): Promise<string> {
    if (!/^[a-zA-Z0-9._~-]+$/u.test(name) || name === '.' || name === '..') throw new UnsupportedExternalLayout()
    const path = join(parent, name)
    const stat = await lstat(path, { bigint: true })
    const valid = kind === 'directory' ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n
    if (!valid || relative(path, await realpath(path)) !== '') throw new UnsupportedExternalLayout()
    if (name === 'session.lock' && kind === 'file' && stat.size !== 0n) throw new UnsupportedExternalLayout()
    const id = identity(stat)
    this.observed.set(path, id)
    if (container && kind === 'directory') this.containers.set(path, id)
    if (kind === 'file') this.sizes.set(path, Number(stat.size))
    return path
  }

  size(path: string): number {
    const size = this.sizes.get(path)
    if (size === undefined) throw new UnsupportedExternalLayout()
    return size
  }

  stamp(path: string): string {
    const stamp = this.observed.get(path)
    if (!stamp) throw new UnsupportedExternalLayout()
    return stamp
  }

  async read(path: string, prefixBytes?: number): Promise<Buffer> {
    const expected = this.observed.get(path)
    if (expected === undefined) throw new Error()
    const { handle, size } = await openVerified(path, expected)
    try {
      const verifyPath = async () => {
        const current = await statOrAbsent(path)
        if (current === undefined || identity(current) !== expected) throw new Error()
      }
      await verifyPath()
      const read = async (length: number): Promise<Buffer> => {
        this.bytes += length
        if (this.bytes > TOTAL_BYTES) throw new UnsupportedExternalLayout()
        const raw = await readExact(handle, length, this.signal)
        const after = await handle.stat({ bigint: true })
        if (!after.isFile() || identity(after) !== expected) throw new Error()
        await verifyPath()
        return raw
      }
      if (prefixBytes !== undefined) return await read(Math.min(size, prefixBytes))
      if (size > MAX_READ_BYTES) throw new Error()
      return await read(size)
    } finally {
      await handle.close()
    }
  }

  private async verifyMap(entries: ReadonlyMap<string, string | undefined>): Promise<void> {
    await mapLimit([...entries], 16, async ([path, before]) => {
      this.signal?.throwIfAborted()
      const current = await statOrAbsent(path)
      if ((current === undefined ? undefined : identity(current)) !== before) throw new Error()
    })
  }

  async verify(): Promise<void> {
    await this.verifyMap(this.observed)
  }

  /** 只复核外层容器目录（根、项目、工作区/指纹父目录），用于已通过全量核实后的逐份结构变更监测。 */
  async verifyContainers(): Promise<void> {
    await this.verifyMap(this.containers)
  }
}
