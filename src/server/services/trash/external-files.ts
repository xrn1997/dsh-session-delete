/**
 * 已知外部目录的只读快照。普通 FsPort.listDirs 有意跟随链接，不能用来探测第三方目录。
 * 这里按层 lstat，核对规范路径，再以只读句柄核对文件身份。调用方仅传登记过的根与逐层枚举的叶名。
 */
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { decodeSessionSegment } from '../../../shared/session-path.js'
import { isAbsentPath } from '../../adapters/ports/fs-port.js'
import { bareSessionId } from '../domain/closure.js'
import { mapLimit } from '../domain/map-limit.js'
import { readWholeSessionLog } from '../log/session-log.js'

const ENTRY_LIMIT = 16_384
export const HOST_ENTRY_LIMIT = 200_000
const TOTAL_BYTES = 1024 * 1024 * 1024

export class UnsupportedExternalLayout extends Error {}

/** 宿主清册可能尚未收录刚恢复的目录或跳过损坏的日志。迁移和摘要清理都须核对实际目录。
 *  与附件扫描同口径（#20）：`sessions/` 根下 `.` 开头的隐藏目录属于其他程序的暂存/日志，跳过。 */
export async function hostSessionFolders(home: string, files: ExternalFiles) {
  const present = new Set<string>()
  const root = await files.root(home, 'sessions')
  if (root) {
    for await (const project of files.children(root, HOST_ENTRY_LIMIT)) {
      if (project.name.startsWith('.')) continue
      if (project.isSymbolicLink()) throw new UnsupportedExternalLayout()
      if (!project.isDirectory()) continue
      const dir = await files.childDir(root, project.name)
      for await (const entry of files.children(dir, HOST_ENTRY_LIMIT)) {
        present.add(bareSessionId(entry.name).toLowerCase())
        present.add(bareSessionId(decodeSessionSegment(entry.name)).toLowerCase())
      }
    }
  }
  return present
}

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

// rename 会改变目录时间和父目录内容。回滚时认原目录及两端父目录的设备与文件编号，另拒绝链接和同名占位。
async function directoryId(path: string) {
  const stat = await lstat(path, { bigint: true })
  if (!stat.isDirectory()) throw new UnsupportedExternalLayout()
  return [stat.dev, stat.ino].join('/')
}

export async function migrationReturnCheck(source: string, destination: string) {
  const parent = dirname(source)
  const trash = dirname(destination)
  const [original, container, bin] = await Promise.all([directoryId(source), directoryId(parent), directoryId(trash)])
  return async () => {
    if (
      (await directoryId(trash)) !== bin ||
      (await directoryId(destination)) !== original ||
      (await directoryId(parent)) !== container ||
      (await externalRootStat(source))
    )
      throw new UnsupportedExternalLayout()
  }
}

/** 保留每一层（含缺席的根）的身份，宿主扫描之后复核，防止跨目录搬移漏掉两边。 */
export class ExternalFiles {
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
    const stat = await externalRootStat(path)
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
    const stat = await externalRootStat(path)
    if (!stat || !stat.isDirectory() || relative(path, await realpath(path)) !== '')
      throw new UnsupportedExternalLayout()
    const id = identity(stat)
    this.observed.set(path, id)
    this.containers.set(path, id)
    return path
  }

  async *children(parent: string, limit = ENTRY_LIMIT) {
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

  private async verifyMap(entries: ReadonlyMap<string, string | undefined>): Promise<void> {
    await mapLimit([...entries], 16, async ([path, before]) => {
      this.signal?.throwIfAborted()
      const current = await externalRootStat(path)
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
