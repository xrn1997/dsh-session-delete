/**
 * 附件引用扫描：一个会话目录里的图片 / 普通文件 id、剩余引用源的 fail-closed 扫描。
 */
import type { FsReferenceScanPort, FsReferenceScanRemovalPort } from '../../adapters/ports/fs-port.js'
import type { HostCorpusPort } from '../../adapters/ports/host-port.js'
import type { SessionDeleteConfig } from '../../config.js'
import type { AttachmentScopeOption } from '../../deps.js'
import { trashRootOf } from './entry.js'
import { externalAttachmentSnapshot } from './external-sessions.js'
import { mapLimit } from '../domain/map-limit.js'
import {
  isCanonicalSessionLogName,
  MAX_SESSION_LOG_BYTES,
  pickSessionLog,
  readWholeSessionLog,
} from '../log/session-log.js'
import {
  addAttachmentRefSets,
  addEventAttachmentRefs,
  emptyAttachmentRefSets,
  scanAttachmentIdsInLog,
  type AttachmentKind,
  type AttachmentRefSets,
} from './attachment-refs.js'

export interface AttachmentReadDeps extends AttachmentScopeOption {
  fs: FsReferenceScanPort
  home: string
  config: Pick<SessionDeleteConfig, 'maxJsonRefBytes'>
  /** 只读会话语料：用于取活体会话尚未落盘的引用，以及把引用源从任意 JSON 缓存收回到会话本身。 */
  host: Pick<HostCorpusPort, 'listSessions' | 'readSession'>
}

export interface AttachmentRemovalDeps extends AttachmentReadDeps {
  fs: FsReferenceScanRemovalPort
}

/** 宿主写日志时的临时名：`session.vN.jsonl.zstd.<hash>.tmp`（内容写完后才 rename 成规范名）。
 *  出处：asar `dsh-session-persistence-jsonl` 的 `writeSyncedTempFile`。 */
const TEMP_LOG_NAME = /^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?\.[0-9a-f]+\.tmp$/u

/**
 * 宿主**格式迁移**的暂存名：`session.migration.<token>.jsonl[.zstd].tmp`。出处：asar `dsh-session-persistence-jsonl` 的 `writeSyncedTemp`
 * （`randomToken` 是十六进制；`suffix` 是 `.jsonl.zstd` 或 `.jsonl`——**不是**裸 `.zstd`）。与普通临时日志的差别决定它**可以**在有规范日志时被忽略：
 * 迁移暂存是**同一会话历史日志的完整拷贝**（header + 全部事件），而它存在的前提是历史规范日志还在原处——那份可读日志已覆盖它的全部引用。
 * 写盘临时日志（`TEMP_LOG_NAME`）相反：可能装着还没进规范日志的新记录，非空就算不可读。**没有规范日志时它仍按不可读 fail closed**。
 */
const MIGRATION_TEMP_LOG_NAME = /^session\.migration\.[0-9a-f]+\.jsonl(?:\.zstd)?\.tmp$/u

/**
 * 宿主的内核写锁：宿主以写方式打开它即截断、**从不写入内容**、释放也从不删除（POSIX 上是 `flock(2)` 的目标，Windows 上没有这个文件）——
 * 每个已实体化的会话目录、以及跟着搬进回收站的条目里，它都与日志常态并存。锁只表达"谁在写"，不承载会话记录。
 */
const LOCK_NAME = 'session.lock'

/** 规范日志之外允许并存的几类文件：更老一代的规范日志（新代包含旧代）、0 字节临时日志（没有消息），以及宿主的**格式迁移暂存**
 *  （完整拷贝，可读规范日志已覆盖其引用——判据见 {@link MIGRATION_TEMP_LOG_NAME}）。其余任何文件都可能是规范日志没覆盖到的引用
 *  （例如写入中的非空临时日志），一律按不可读处理。宿主的 `session.lock` 到不了这里——它在 `attachmentIdsOfDir` 挑名单时就按"不是会话内容"剥掉了。 */
async function unreadableExtraFile(
  deps: AttachmentReadDeps,
  dir: string,
  names: readonly string[],
): Promise<string | undefined> {
  for (const name of names) {
    if (isCanonicalSessionLogName(name)) continue
    if (MIGRATION_TEMP_LOG_NAME.test(name)) continue
    if (!TEMP_LOG_NAME.test(name)) return `${dir}: 规范日志旁还有无法确认的文件 ${name}`
    const stat = await deps.fs.statFile(`${dir}/${name}`)
    if (stat.size > 0) return `${dir}: 规范日志旁还有非空临时日志 ${name}`
  }
  return undefined
}

interface AttachmentDirRead {
  refs: AttachmentRefSets
  /** 有值 = 日志不完整（坏行 / 截断尾巴），它的引用集合不可信。 */
  unreadable?: string
  /** 本次扫描确认目录在场；缺席或探测失败都算 false，批级补跑守卫据此 fail closed。 */
  present: boolean
}

/** 一个会话目录里的附件引用；`unreadable` 有值 = 这一组不可知（调用方按"跳过它"处理）。
 *
 *  **没有规范 zstd 日志 ≠ 没有引用**：明文日志、别的版本/布局、以及子目录都可能藏着引用。**有规范日志但还有子目录也不够**：日志只覆盖本目录。
 *  **规范日志旁的文件也要过关**：老一代可并存；0 字节临时日志是空产物；迁移暂存是完整拷贝。非空临时日志、明文日志或其他文件仍 fail closed。
 *  **整本日志读取有上限**（`readWholeSessionLog`，值住 `MAX_SESSION_LOG_BYTES`）：超限与读错误都按不可读处理，不为一份读不完的引用源把整本字节压进内存，更不折成"没有引用"。
 *  **宿主的内核写锁不是会话内容**：0 字节的锁在判目录形状之前先剥掉——不然每个已实体化的会话目录都会被读成"读不懂"，整份引用扫描在真机上恒跳过；
 *  非空的锁说明我们对这个文件的理解失效，仍按不可读处理。
 */
async function attachmentIdsOfPresentDir(
  deps: AttachmentReadDeps,
  dir: string,
): Promise<Omit<AttachmentDirRead, 'present'>> {
  let names: string[]
  try {
    names = await deps.fs.listFiles(dir)
    const withoutLock: string[] = []
    for (const name of names) {
      if (name !== LOCK_NAME) {
        withoutLock.push(name)
        continue
      }
      if ((await deps.fs.statFile(`${dir}/${name}`)).size > 0) {
        return { refs: emptyAttachmentRefSets(), unreadable: `${dir}: 锁文件 ${name} 非空，无法确认里面没有引用` }
      }
    }
    names = withoutLock
  } catch (error) {
    return { refs: emptyAttachmentRefSets(), unreadable: String(error) }
  }
  const log = pickSessionLog(names)
  if (log === undefined) {
    if (names.length > 0 && names.every((name) => TEMP_LOG_NAME.test(name))) {
      let subdirs: string[]
      try {
        subdirs = await deps.fs.listDirs(dir)
        if (subdirs.length === 0) {
          let allEmpty = true
          for (const name of names) {
            const stat = await deps.fs.statFile(`${dir}/${name}`)
            if (stat.size > 0) {
              allEmpty = false
              break
            }
          }
          if (allEmpty) return { refs: emptyAttachmentRefSets() }
        }
      } catch (error) {
        return { refs: emptyAttachmentRefSets(), unreadable: String(error) }
      }
    }
    if (names.length > 0) return { refs: emptyAttachmentRefSets(), unreadable: `${dir}: 没有可读的会话日志` }
    let subdirs: string[]
    try {
      subdirs = await deps.fs.listDirs(dir)
    } catch (error) {
      return { refs: emptyAttachmentRefSets(), unreadable: String(error) }
    }
    if (subdirs.length > 0) return { refs: emptyAttachmentRefSets(), unreadable: `${dir}: 没有可读的会话日志` }
    return { refs: emptyAttachmentRefSets() }
  }
  try {
    const extra = await unreadableExtraFile(deps, dir, names)
    if (extra !== undefined) return { refs: emptyAttachmentRefSets(), unreadable: extra }
    const subdirs = await deps.fs.listDirs(dir)
    if (subdirs.length > 0) {
      return { refs: emptyAttachmentRefSets(), unreadable: `${dir}: 目录里还有子目录，规范日志覆盖不到它们` }
    }
    // 整本读取（含大小闸）归 `readWholeSessionLog`：超限与读错误都按不可读跳过（fail closed）——上限是"读不出"的判据，不是截断阈值。
    const logPath = `${dir}/${log}`
    const read = await readWholeSessionLog(deps.fs, logPath)
    if (!read.ok) {
      return {
        refs: emptyAttachmentRefSets(),
        unreadable:
          read.kind === 'too-large'
            ? `${logPath}: 日志 ${read.size} 字节超过整本读取上限 ${MAX_SESSION_LOG_BYTES} 字节，未扫描`
            : String(read.cause),
      }
    }
    const scan = scanAttachmentIdsInLog(read.raw)
    // 损坏的日志：解析出来的 id 也不可信（少读的行可能正是引用），整组按不可读处理。
    if (scan.damaged !== undefined)
      return { refs: emptyAttachmentRefSets(), unreadable: `${dir}/${log}: ${scan.damaged}` }
    return { refs: scan.refs }
  } catch (error) {
    return { refs: emptyAttachmentRefSets(), unreadable: String(error) }
  }
}

export async function attachmentIdsOfDir(deps: AttachmentReadDeps, dir: string): Promise<AttachmentDirRead> {
  let present: boolean
  try {
    present = await deps.fs.exists(dir)
  } catch (error) {
    return { refs: emptyAttachmentRefSets(), unreadable: String(error), present: false }
  }
  if (!present) return { refs: emptyAttachmentRefSets(), present: false }
  return { present: true, ...(await attachmentIdsOfPresentDir(deps, dir)) }
}

interface RemainingAttachmentRefs {
  refs: AttachmentRefSets
  unreadable: string[]
}

/** 一整本日志并发读的预算：一次 purge 的引用证明要读全部活动会话，串行时这条路是分钟级的（每条都要解压走帧）。
 *  这里读的是**整本**（上限 `MAX_SESSION_LOG_BYTES` = 256 MiB/本），4 路把最坏在飞缓冲压在 ~1 GiB，再高会把
 *  病态家庭推到 GiB 级峰值；**失败关闭**不受影响——任一条读不出仍然整趟判失败。 */
const REFERENCE_SCAN_CONCURRENCY = 4

/** 只保留活体 id。语料服务缺席才允许回退 JSON，读取失败由 remainingRefsFailClosed 收口。 */
async function liveSessionIds(deps: AttachmentReadDeps): Promise<string[] | undefined> {
  const listed = await deps.host.listSessions()
  if (!listed.available) return undefined
  const ids: string[] = []
  for (const identity of listed.value) {
    if (identity.live !== true) continue
    if (identity.sessionId.trim() === '') throw new Error('活体会话缺少 sessionId')
    ids.push(identity.sessionId)
  }
  return ids
}

/** 盘扫期间可能有活体刚刷盘退出，也可能有新活体。合并首尾名单，每个 id 只补读一次最新快照；
 *  已退出的由宿主读落盘版。若语料服务中途消失或快照不可读，整次引用证明失败。 */
async function liveSessionAttachmentRefs(
  deps: AttachmentReadDeps,
  before: readonly string[] | undefined,
): Promise<AttachmentRefSets | undefined> {
  const after = await liveSessionIds(deps)
  if (before === undefined && after === undefined) return undefined
  if (before === undefined || after === undefined) throw new Error('扫描期间会话语料服务可用性发生变化')
  const refs = emptyAttachmentRefSets()
  for (const id of new Set([...before, ...after])) {
    try {
      const snapshot = await deps.host.readSession(id)
      for (const event of snapshot.events) addEventAttachmentRefs(refs, event)
    } catch (error) {
      throw new Error(`读取活体会话快照失败（${id}）：${String(error)}`, { cause: error })
    }
  }
  return refs
}

/** 宿主项目目录名来自 `projectKey` / `_no-cwd`（`--<slug>--` / `_no-cwd`），插件回收站条目名从时间戳起头：
 *  这两处根本不会出现 `.` 开头的目录。隐藏目录是别的程序放的（dsh-go 的会话删除日志 `.dsh-go-lifecycle`、
 *  宿主的 Windows 建目录暂存 `.dsh-mkdir-*`），不是会话语料；把它们当项目 / 条目扫会把无日志的子目录读成
 *  「读不出」，整份引用证明误报失败（issue #20）。会话目录本身**不过滤**：宿主 `encodeSegment` 允许会话 id 以 `.` 开头。 */
function isHiddenDirName(name: string): boolean {
  return name.startsWith('.')
}

/** 宿主 0.4.0-rc.1 永久删除会话时先把目录 rename 成 `<段>~deleting-<12hex>` 再递归清理（`dsh-session-persistence-jsonl/src/deletion.ts`）。
 *  `encodeSegment` 只在四位大写十六进制前写 `~`（原始 `~` 编成 `~007E`），合法会话目录段不会包含 `~deleting-`；
 *  跳过残留目录，避免已删会话误保旧附件或半删目录把剩余引用扫描拖成 fail closed。 */
function isDeletionResidueDirName(name: string): boolean {
  return name.includes('~deleting-')
}

/** 读宿主和本插件回收站的剩余引用，外部来源由 remainingRefsFailClosed 在本轮扫描前后核对。 */
async function collectRemainingAttachmentRefs(
  deps: AttachmentReadDeps,
  input: {
    sessionRoot: string
    excludeDirs: readonly string[]
  },
): Promise<RemainingAttachmentRefs> {
  const exclude = new Set(input.excludeDirs)
  const dirs: string[] = []
  const liveBefore = await liveSessionIds(deps)

  if (await deps.fs.exists(input.sessionRoot)) {
    const projectDirs = (await deps.fs.listDirs(input.sessionRoot))
      .filter((project) => !isHiddenDirName(project))
      .map((project) => `${input.sessionRoot}/${project}`)
      .filter((projectDir) => !exclude.has(projectDir))
    const projectSessions = await mapLimit(projectDirs, 16, async (projectDir) => {
      const sessions = (await deps.fs.listDirs(projectDir)).filter((session) => !isDeletionResidueDirName(session))
      return sessions.map((session) => `${projectDir}/${session}`)
    })
    for (const sessionDirs of projectSessions) {
      for (const dir of sessionDirs) {
        if (!exclude.has(dir)) dirs.push(dir)
      }
    }
  }
  // 清册是缓存不是真相：`session-trash` 下每个非隐藏目录都是剩余引用源，包括没进清册的（手工拷贝/半途对账失败）。
  // 只认这一层子目录——递归会把条目内部目录当成新引用源。
  const trashRoot = trashRootOf(deps.home)
  if (await deps.fs.exists(trashRoot)) {
    for (const name of await deps.fs.listDirs(trashRoot)) {
      if (isHiddenDirName(name)) continue
      const dir = `${trashRoot}/${name}`
      if (!exclude.has(dir)) dirs.push(dir)
    }
  }

  // 目录清单先摆好，再按一份有界队列读完；合并按输入序（`mapLimit` 同序同长），所以 `unreadable[0]`
  // 与串行时是同一句——失败原文不随完成序漂。
  const uniqueDirs = [...new Set(dirs)]
  const reads = await mapLimit(uniqueDirs, REFERENCE_SCAN_CONCURRENCY, (dir) => attachmentIdsOfDir(deps, dir))
  const refs = emptyAttachmentRefSets()
  const unreadable: string[] = []
  for (const read of reads) {
    if (read.unreadable !== undefined) unreadable.push(read.unreadable)
    addAttachmentRefSets(refs, read.refs)
  }

  const live = await liveSessionAttachmentRefs(deps, liveBefore)
  if (live !== undefined) {
    addAttachmentRefSets(refs, live)
    return { refs, unreadable }
  }

  /** 宿主没有会话语料读面时的兼容回退：旧判据把所有 JSON 中的 sha256 都当引用，宁可多留。
   *  这种主机上无法区分图片与普通文件，因此两个桶都加，维持“永不误删”的保守方向。 */
  const scanJson = async (root: string): Promise<void> => {
    if (!(await deps.fs.exists(root))) return
    const maxJsonRefBytes = deps.config.maxJsonRefBytes
    const stack = [root]
    const seen = new Set<string>()
    while (stack.length > 0) {
      const dir = stack.pop() as string
      try {
        // `listDirs` 跟随软链之后，目录图不再是树：按**真实路径**去重，软链绕回祖先不会无线下潜。
        const real = await deps.fs.realpath(dir)
        if (seen.has(real)) continue
        seen.add(real)
        for (const name of await deps.fs.listDirs(dir)) stack.push(`${dir}/${name}`)
        const jsonFiles = (await deps.fs.listFiles(dir))
          .filter((name) => name.endsWith('.json'))
          .map((name) => `${dir}/${name}`)
        const scannedFiles = await mapLimit(
          jsonFiles,
          16,
          async (
            file,
          ): Promise<
            { readonly ok: true; readonly matches: string[] } | { readonly ok: false; readonly unreadable: string }
          > => {
            const stat = await deps.fs.statFile(file)
            if (stat.size > maxJsonRefBytes) {
              // 超过上限不读，但**绝不能**当成"这里没有引用"——它可能正是那个共享引用的唯一出处。
              return {
                ok: false,
                unreadable: `${file}: JSON 引用源 ${stat.size} 字节超过扫描上限 ${maxJsonRefBytes} 字节，未扫描`,
              }
            }
            const rawBytes = await deps.fs.readFileHead(file, maxJsonRefBytes + 1)
            if (rawBytes.length > maxJsonRefBytes) {
              return { ok: false, unreadable: `${file}: JSON 引用源超过扫描上限 ${maxJsonRefBytes} 字节，未扫描` }
            }
            const text = rawBytes.toString('utf8')
            const matches: string[] = []
            for (const match of text.matchAll(/sha256:[0-9a-f]{64}/gu)) {
              matches.push(match[0])
            }
            return { ok: true, matches }
          },
        )
        for (const item of scannedFiles) {
          if (!item.ok) {
            unreadable.push(item.unreadable)
          } else {
            for (const id of item.matches) {
              refs.images.add(id)
              refs.files.add(id)
            }
          }
        }
      } catch (error) {
        unreadable.push(`${dir}: ${String(error)}`)
      }
    }
  }
  await scanJson(`${deps.home}/storages`)
  await scanJson(`${deps.home}/cache`)

  return { refs, unreadable }
}

/**
 * 剩余引用扫描的 fail-closed 收口（独占计划 / 执行期复核 / 孤儿扫描三处共用同一形状）：扫描抛错或任一引用源读不出都回 `reason`，
 * 读得出才交引用集——「读不出」绝不折成「没有引用」（ADR-0020；缺席判据见 ADR-0039）。`reasonLabel` 只补前半句，后半句是读数原文。
 */
export async function remainingRefsFailClosed(
  deps: AttachmentReadDeps,
  excludeDirs: readonly string[],
  reasonLabel: string,
): Promise<{ ok: true; refs: RemainingAttachmentRefs } | { ok: false; reason: string }> {
  try {
    const verifyExternal = await externalAttachmentSnapshot(deps.home)
    const refs = await collectRemainingAttachmentRefs(deps, { sessionRoot: `${deps.home}/sessions`, excludeDirs })
    if (refs.unreadable.length > 0) {
      const more = refs.unreadable.length > 1 ? `（另有 ${refs.unreadable.length - 1} 处）` : ''
      return { ok: false, reason: `${reasonLabel}：${refs.unreadable[0]}${more}` }
    }
    addAttachmentRefSets(refs.refs, await verifyExternal())
    return { ok: true, refs }
  } catch (error) {
    return { ok: false, reason: `${reasonLabel}：${String(error)}` }
  }
}

export interface PlannedAttachmentRemoval {
  readonly kind: AttachmentKind
  readonly id: string
  readonly path: string
  readonly bytes: number
  /** 普通文件的首个文件名别名叶名；图片与没有别名时缺席。 */
  readonly name?: string
}
