/**
 * 已知外部目录的只读快照。普通 FsPort.listDirs 有意跟随链接，不能用来探测第三方目录。
 * 这里按层 lstat，核对规范路径，再以只读句柄核对文件身份。调用方仅传登记过的根与逐层枚举的叶名。
 */
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { isAbsentPath } from '../../adapters/ports/fs-port.js'
import { readWholeSessionLog } from '../log/session-log.js'

const ENTRY_LIMIT = 16_384
const TOTAL_BYTES = 1024 * 1024 * 1024

export class UnsupportedExternalLayout extends Error {}

function identity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.mode, stat.nlink, stat.size].join('/')
}

export async function externalRootStat(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if (isAbsentPath(error)) return undefined
    throw error
  }
}

/** 保留每一层（含缺席的根）的身份，宿主扫描之后复核，防止跨目录搬移漏掉两边。 */
export class ExternalFiles {
  private readonly signal: AbortSignal | undefined
  constructor(signal?: AbortSignal) {
    this.signal = signal
  }
  private readonly observed = new Map<string, string | undefined>()
  private entries = 0
  private bytes = 0

  async root(home: string, name: string): Promise<string | undefined> {
    const path = join(home, name)
    const stat = await externalRootStat(path)
    if (stat === undefined) {
      this.observed.set(path, undefined)
      return undefined
    }
    if (!stat.isDirectory()) throw new UnsupportedExternalLayout()
    const canonical = join(await realpath(home), name)
    if (relative(canonical, await realpath(path)) !== '') throw new UnsupportedExternalLayout()
    this.observed.set(canonical, identity(stat))
    return canonical
  }

  async *children(parent: string) {
    for await (const entry of await opendir(parent)) {
      this.signal?.throwIfAborted()
      if (++this.entries > ENTRY_LIMIT) throw new UnsupportedExternalLayout()
      yield entry
    }
  }

  async observe(parent: string, name: string, kind: 'directory' | 'file'): Promise<string> {
    if (!/^[a-zA-Z0-9._~-]+$/u.test(name) || name === '.' || name === '..') throw new UnsupportedExternalLayout()
    const path = join(parent, name)
    const stat = await lstat(path, { bigint: true })
    const valid = kind === 'directory' ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n
    if (!valid || relative(path, await realpath(path)) !== '') throw new UnsupportedExternalLayout()
    if (name === 'session.lock' && kind === 'file' && stat.size !== 0n) throw new UnsupportedExternalLayout()
    this.observed.set(path, identity(stat))
    return path
  }

  stamp(path: string): string {
    const stamp = this.observed.get(path)
    if (!stamp) throw new UnsupportedExternalLayout()
    return stamp
  }

  async read(path: string, prefixBytes?: number): Promise<Buffer> {
    // 平台未提供的标志位经按位或折成 0，仍在读取前后核对 lstat 与同一句柄身份。
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const check = async (): Promise<number> => {
        const current = await handle.stat({ bigint: true })
        if (!current.isFile() || identity(current) !== this.observed.get(path)) throw new Error()
        return Number(current.size)
      }
      const size = await check()
      const read = async (length: number): Promise<Buffer> => {
        this.bytes += length
        if (this.bytes > TOTAL_BYTES) throw new UnsupportedExternalLayout()
        const raw = Buffer.allocUnsafe(length)
        for (let offset = 0; offset < length; ) {
          this.signal?.throwIfAborted()
          const { bytesRead } = await handle.read(raw, offset, length - offset, offset)
          if (bytesRead === 0) throw new Error()
          offset += bytesRead
        }
        await check()
        return raw
      }
      if (prefixBytes !== undefined) return await read(Math.min(size, prefixBytes))
      const result = await readWholeSessionLog(
        { statFile: () => Promise.resolve({ size }), readFile: () => read(size) },
        path,
      )
      if (!result.ok) throw new Error()
      return result.raw
    } finally {
      await handle.close()
    }
  }

  async verify(): Promise<void> {
    for (const [path, before] of this.observed) {
      this.signal?.throwIfAborted()
      const current = await externalRootStat(path)
      if ((current === undefined ? undefined : identity(current)) !== before) throw new Error()
    }
  }
}
