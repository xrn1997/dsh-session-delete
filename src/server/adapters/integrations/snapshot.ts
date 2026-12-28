import { type BigIntStats, constants } from 'node:fs'
import { lstat, open, opendir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isAbsentPath } from '../ports/fs-port.js'

export const MAX_INDEX_BYTES = 16 * 1024 * 1024
const MAX_INSTANCES = 128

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

// 数据根跟随宿主配置的软链或联接，根下的第三方索引路径逐层拒绝链接。只枚举白名单内的一层实例目录，
// 目录名来自 Dirent；不接受 HTTP 字段、第三方配置或索引里的任何路径。
export function directoryLookup(home: string) {
  // 仅单趟探测共享父目录结果，尤其是多个渠道共同缺席的 integrations/。
  // 读后复核和下一次写前复查各自新建，绝不跨请求缓存。
  const checked = new Map<string, Promise<boolean>>()
  return async (parts: string[]) => {
    let path = home
    for (const part of ['', ...parts]) {
      if (part) path = join(path, part)
      const inspect = path === home ? stat : lstat
      const present = checked.get(path) ?? inspect(path).then((s) => s.isDirectory())
      checked.set(path, present)
      if (!(await present)) throw new Error()
    }
    return path
  }
}

type DirectoryLookup = ReturnType<typeof directoryLookup>

export async function instances(directory: DirectoryLookup, parts: string[]): Promise<string[] | undefined> {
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

function identity(s: BigIntStats): string {
  if (!s.isFile() || s.nlink !== 1n) throw new Error()
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
}

export async function statIndex(directory: DirectoryLookup, parts: string[], file: string) {
  try {
    const path = join(await directory(parts), file)
    const stat = await lstat(path, { bigint: true })
    return { path, stamp: identity(stat), size: Number(stat.size) }
  } catch (error) {
    return isAbsentPath(error) ? ('missing' as const) : ('unreadable' as const)
  }
}

// 只读探测与批量复核不打开文件。读快照时校验打开的文件和最终路径，
// 另一进程在其间原子发布或原地改写都丢弃整份快照，不返回半份关系。
export async function readIndex(
  home: string,
  parts: string[],
  file: string,
  index: { path: string; stamp: string; size: number },
): Promise<unknown> {
  if (index.size > MAX_INDEX_BYTES) throw new Error()
  // Windows 不提供 O_NOFOLLOW，打开后先比对句柄与 lstat 捕获的文件身份，再读首字节。
  const flags =
    process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const handle = await open(index.path, flags)
  try {
    const before = await statIndex(directoryLookup(home), parts, file)
    if (
      typeof before === 'string' ||
      before.stamp !== index.stamp ||
      identity(await handle.stat({ bigint: true })) !== index.stamp
    )
      throw new Error()
    const bytes = Buffer.alloc(index.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new Error()
      offset += bytesRead
    }
    const after = await statIndex(directoryLookup(home), parts, file)
    if (
      typeof after === 'string' ||
      after.stamp !== index.stamp ||
      identity(await handle.stat({ bigint: true })) !== index.stamp
    )
      throw new Error()
    if (file.endsWith('.jsonl')) return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return parseIndex(bytes)
  } finally {
    await handle.close()
  }
}
