import { NotDirectoryError, removalStorage, type RemovalScope } from './removal-residue.js'
export { NotDirectoryError }
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { attachFailureText, failureText } from '../../../shared/failure-text.js'
import { mapLimit } from '../../services/domain/map-limit.js'

/**
 * **缺席**只认 ENOENT 与 ENOTDIR（"路径中间有一截不是目录"与"不存在"同一种回答）。EACCES / EIO / ELOOP / 断挂载**不是缺席**——
 * 这些读数说明"我们看不见"，不是"那里没有"；破坏性动作据此做决定，把读不出折成没有就是数据消失（ADR-0039）。
 */
export function isAbsentPath(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export interface FsPort {
  /** 全部成员写成属性声明：端口方法会被**解构出来单独调**（见下方模块级递归的注释），实现体一律不读 `this`；
   *  方法简写的隐式 `this: FsPort` 会让 `unbound-method` 把这种正常用法报成可疑。 */
  /** 路径在不在。**只有 ENOENT / ENOTDIR 回 `false`**；其余读错误照抛——读不出必须是失败，不是"没有"（ADR-0039）。 */
  exists: (p: string) => Promise<boolean>
  /** 目录身份跨重命名稳定。同名重建要能区分，只有路径确实缺席才返回 undefined。 */
  dirIdentity: (p: string) => Promise<string | undefined>
  /** 建目录（含中间层）。首删时 `~/.dsh/session-trash/` 还不存在，而 `rename` 不建父目录。 */
  ensureDir: (p: string) => Promise<void>
  /** 搬目录：**目标已存在一律失败**，跨卷（EXDEV）也失败并说清楚——不替换、也不偷偷改成复制
   *  （Linux 会静默替代空目录而 Windows 不会，这个差别不能交给操作系统决定）。 */
  rename: (from: string, to: string) => Promise<void>
  removeDir: (p: string, scope: RemovalScope) => Promise<void>
  sweepRemovals?: (home: string, names: readonly string[]) => Promise<void>
  sizeOfDir: (p: string) => Promise<number>
  /** 目录下的条目名（**不递归**）。回收站详情要用它在那条目录里挑 `*.jsonl.zstd`。 */
  listFiles: (p: string) => Promise<string[]>
  /** 目录下的**子目录**名（不递归；**跟随软链**）：对账用它找出"清单里还没有行"的条目目录——
   *  与 `listFiles` 分开是为了让"拒收文件"发生在挑选阶段（回收站根里落进来的杂散文件当外人）。 */
  listDirs: (p: string) => Promise<string[]>
  /** 解析符号链接后的真实路径。递归走目录时防环用：跟随软链之后，目录图不再是树。 */
  realpath: (p: string) => Promise<string>
  /** 整个文件读进内存。**内存口径由逐帧解压把住**（见 `src/server/services/log/session-log.ts`）；本方法不做任何上限判断，整本读取走 `readWholeSessionLog`。 */
  readFile: (p: string) => Promise<Buffer>
  /** **有界头读**：只读文件开头至多 `maxBytes` 字节。对账只为读日志 header，不必为一行付整本内存；只做字节切取，
   *  不保证落在帧边界——需要的调用方按自己的容忍度判（对账丢掉最后那个不完整帧，见 `src/server/services/trash/ledger.ts`）。 */
  readFileHead: (p: string, maxBytes: number) => Promise<Buffer>
  /** 单个文件或目录的读数。引用扫描复核版本时排除读取本身会改变的访问时间。 */
  statFile: (p: string) => Promise<{ size: number; version?: string }>
  /** 别名必须是对象的硬链接，或是内容摘要相同的普通文件（如对象已缺席的残留）。 */
  verifyFileAlias: (alias: string, object: string, sha256: string) => Promise<void>
  /** 删单个文件（不是目录）。危险能力，只挂到 `RemovalDeps` 上。 */
  removeFile: (p: string) => Promise<void>
}

/** 动词的基础面：读与搬移都有，**不拿删除**。名单是运行期收窄的**唯一依据**：`src/server/routes/dispatch.ts` 的
 *  `coreDepsOf` 按它挑方法，所以「基础面不含删除」既在类型上、也在运行期成立。 */
export const FS_CORE_METHODS = [
  'exists',
  'dirIdentity',
  'ensureDir',
  'rename',
  'sizeOfDir',
  'listFiles',
  'listDirs',
  'realpath',
  'readFile',
  'readFileHead',
  'statFile',
  'verifyFileAlias',
] as const

/** 删除能力（目录 / 单文件）：只挂在 `RemovalDeps` 与孤儿附件清理段上。 */
export const FS_REMOVAL_METHODS = ['removeDir', 'removeFile'] as const

export type CoreFsPort = Pick<FsPort, (typeof FS_CORE_METHODS)[number]>
export type RemovalFsPort = CoreFsPort & Pick<FsPort, (typeof FS_REMOVAL_METHODS)[number]>
/** 附件渲染：读一个文件的大小与有界头字节。 */
export type FsAttachmentPort = Pick<FsPort, 'statFile' | 'readFile' | 'readFileHead'>
/** 详情读取：目录在不在、挑日志文件、读日志（整本读取经 `readWholeSessionLog`，stat / 上限的顺序不在这里判）。 */
export type FsDetailPort = Pick<FsPort, 'exists' | 'listFiles' | 'readFile' | 'statFile'>
/** 对账：目录存在性、枚举、有界头读、量尺寸。**不读整本日志**——只要 header，`readFileHead` 就是为它长出来的口径。 */
export type FsReconcilePort = Pick<
  FsPort,
  'sweepRemovals' | 'dirIdentity' | 'exists' | 'listDirs' | 'listFiles' | 'readFileHead' | 'sizeOfDir'
>
export type FsReferenceScanPort = Pick<
  FsPort,
  'exists' | 'listFiles' | 'listDirs' | 'readFile' | 'readFileHead' | 'statFile' | 'realpath' | 'verifyFileAlias'
>
export type FsReferenceScanRemovalPort = FsReferenceScanPort & Pick<FsPort, 'removeFile'>

/** 按名单从全量端口切一片（复制方法引用；端口方法都是属性、不读 `this`）。**运行期真的只带这些方法**（收窄
 *  不是类型投影）；入参按 **K 的键集**收窄，`RemovalDeps` 那样已切过一片的面不必先长回全量面才能再切。 */
export function fsSlice<const K extends readonly (keyof FsPort)[]>(
  port: Pick<FsPort, K[number]>,
  keys: K,
): Pick<FsPort, K[number]> {
  // 入参只是 K 的投影：按 `Partial<FsPort>` 取键，名单里的键由 K 约束、由调用方保证存在。
  const source: Partial<FsPort> = port
  return Object.fromEntries(keys.map((key) => [key, source[key]])) as Pick<FsPort, K[number]>
}

const FS_CONCURRENCY = 16

/** 模块级递归：端口方法**解构出来单独调**也不能靠 `this`（`{ sizeOfDir } = port` 会让方法体的 `this` 变成 undefined）；
 *  所以端口只做转发，递归在模块作用域里自调。 */
async function sizeOfDir(p: string): Promise<number> {
  const entries = await readdir(p, { withFileTypes: true })
  const sizes = await mapLimit(entries, FS_CONCURRENCY, async (e) => {
    const child = join(p, e.name)
    return e.isDirectory() ? sizeOfDir(child) : (await lstat(child)).size
  })
  let total = 0
  for (const s of sizes) total += s
  return total
}

/** 路径在不在：只有缺席两种错误回 `false`，其余读错误照抛。`exists` 跟随软链，用于判断目标内容是否存在。 */
async function pathPresent(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch (error) {
    if (isAbsentPath(error)) return false
    throw error
  }
}

/** `rename` 目标检查使用 `lstat`：断链也占着目标路径，同样按 `move-refused` 拒收而非放进底层 rename。 */
async function destinationPresent(p: string): Promise<boolean> {
  try {
    await lstat(p)
    return true
  } catch (error) {
    if (isAbsentPath(error)) return false
    throw error
  }
}

async function dirIdentity(p: string) {
  try {
    const info = await lstat(p, { bigint: true })
    if (!info.isDirectory()) throw new NotDirectoryError(p)
    return [info.dev, info.ino, info.birthtimeNs].join('/')
  } catch (error) {
    if (isAbsentPath(error)) return undefined
    throw error
  }
}

export function createFsPort(erase?: (path: string) => Promise<void>): FsPort {
  return {
    exists: pathPresent,
    dirIdentity,
    ...removalStorage(dirIdentity, erase),
    async ensureDir(p) {
      await mkdir(p, { recursive: true })
    },
    async rename(from, to) {
      // 目标已存在一律失败：Linux 的 rename 会静默替代**空目录**，Windows 不会——被替代 = 数据消失，把两个平台钉成同一个。
      // 检查与 rename 之间仍有一个窗口（Linux 上恰好此时长出空目录会被覆盖）；本机可信部署接受这一残余竞态，不加锁
      // ——加锁会把一次本地搬移变成跨进程协议。目标**读不出**也不搬：读不出不是"没有"（ADR-0039），抛错比冒险覆盖安全。
      if (await destinationPresent(to)) {
        throw attachFailureText(new Error(`目标已存在，拒绝覆盖：${to}`), failureText('move-refused', { cause: to }))
      }
      try {
        await rename(from, to)
      } catch (error) {
        // 跨卷（sessions 与 session-trash 被挂到不同挂载点）：不在这里改成"复制 + 删源"——那会把一次原子搬移
        // 换成一次可能半途而废的复制；明说，让调用方按 journal 回滚。
        if ((error as NodeJS.ErrnoException).code === 'EXDEV') {
          throw attachFailureText(
            new Error(`跨文件系统搬不动（sessions 与 session-trash 需在同一卷）：${from} → ${to}`, { cause: error }),
            failureText('move-refused', { cause: `${from} → ${to}` }),
          )
        }
        throw error
      }
    },
    sizeOfDir: (p) => sizeOfDir(p),
    // readdir 返回的既可能是字符串也可能是 Dirent（取决于 encoding），这里不传 withFileTypes ⇒ 名字串
    async listFiles(p) {
      return readdir(p)
    },
    async listDirs(p) {
      const entries = await readdir(p, { withFileTypes: true })
      const resolved = await mapLimit(entries, FS_CONCURRENCY, async (entry): Promise<string | undefined> => {
        if (entry.isDirectory()) return entry.name
        // Dirent **不跟随**符号链接：Linux 上被软链的项目/会话目录会在这里隐身，引用扫描当成
        // "不存在" ⇒ 独占判断把还在用的副本误删。**只有断链才当它不存在**；权限/IO 读不出照抛，
        // 不许折成"这里没有目录"（ADR-0039）。
        if (!entry.isSymbolicLink()) return undefined
        try {
          return (await stat(join(p, entry.name))).isDirectory() ? entry.name : undefined
        } catch (error) {
          if (!isAbsentPath(error)) throw error
          return undefined
        }
      })
      return resolved.filter((name): name is string => name !== undefined)
    },
    async realpath(p) {
      return realpath(p)
    },
    async readFile(p) {
      return readFile(p)
    },
    /** 有界头读：开一次句柄、只读开头 `maxBytes` 字节（文件更短时 `read` 自己少给）。`maxBytes` 非正数按 0 处理——
     *  "读 0 字节"是合法请求，不是参数错误；路径不在时 `open` 照 ENOENT 抛（缺席与读错误的判据仍归调用方 / `exists`）。
     *  分配按 `handle.stat()` 的实际大小起步（文件变长时倍增续读、上限仍是 `maxBytes`），返回值是紧致 Buffer——
     *  不预分配上限、也不把整块大 ArrayBuffer 钉在 subarray 上（大上限小文件不再付百倍内存）。 */
    async readFileHead(p, maxBytes) {
      const handle = await open(p, 'r')
      try {
        const cap = Math.max(0, Math.floor(maxBytes))
        if (cap === 0) return Buffer.alloc(0)
        const { size } = await handle.stat()
        let buffer = Buffer.allocUnsafe(Math.min(cap, Math.max(1, size)))
        let offset = 0
        for (;;) {
          if (offset === buffer.length) {
            if (offset >= cap) break
            const next = Buffer.allocUnsafe(Math.min(cap, Math.max(buffer.length * 2, offset + 1)))
            buffer.copy(next, 0, 0, offset)
            buffer = next
          }
          const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
          if (bytesRead === 0) break
          offset += bytesRead
        }
        // 读满自己那块：直接交回（已是精确长度）；短读（stat 偏大或文件变短）才拷一份紧致的。
        return offset === buffer.length ? buffer : Buffer.from(buffer.subarray(0, offset))
      } finally {
        await handle.close()
      }
    },
    async statFile(p) {
      const info = await stat(p, { bigint: true })
      return {
        size: Number(info.size),
        version: [info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size].join('/'),
      }
    },
    async verifyFileAlias(alias, object, sha256) {
      const leaf = await lstat(alias, { bigint: true })
      if (!leaf.isFile()) throw new Error(`附件别名不是普通文件：${alias}`)
      try {
        const source = await lstat(object, { bigint: true })
        if (!source.isFile()) throw new Error(`附件对象不是普通文件：${object}`)
        if (source.dev === leaf.dev && source.ino === leaf.ino && leaf.ino !== 0n) return
      } catch (error) {
        if (!isAbsentPath(error)) throw error
      }
      // 宿主允许同内容的既有别名。没有硬链接可证时才流式校验，避免整份大附件进内存。
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(alias)) {
        if (!Buffer.isBuffer(chunk)) throw new Error(`附件别名读取失败：${alias}`)
        hash.update(chunk)
      }
      if (hash.digest('hex') !== sha256) throw new Error(`附件别名与对象摘要不符：${alias}`)
    },
    async removeFile(p) {
      await rm(p, { force: true })
    },
  }
}
