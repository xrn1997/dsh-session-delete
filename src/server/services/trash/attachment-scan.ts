/**
 * 附件引用扫描：一个会话目录里的图片 / 普通文件 id、剩余引用源的 fail-closed 扫描。
 */
import { basename, dirname, relative } from 'node:path'
import type { FsReferenceScanPort, FsReferenceScanRemovalPort } from '../../adapters/ports/fs-port.js'
import type { HostCorpusPort } from '../../adapters/ports/host-port.js'
import type { SessionDeleteConfig } from '../../config.js'
import type { AttachmentScopeOption } from '../../deps.js'
import type { TrashLedger } from './ledger.js'
import { sessionDirForId, sessionDirSegmentOf, sessionIdCandidatesOfTrashDirName, trashRootOf } from './entry.js'
import { externalAttachmentSnapshot } from './external-sessions.js'
import { mapLimit } from '../domain/map-limit.js'
import { isCanonicalSessionLogName, MAX_SESSION_LOG_BYTES, readWholeSessionLog } from '../log/session-log.js'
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
  ledger: Pick<TrashLedger, 'rootPresent'>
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

interface AttachmentDirRead {
  refs: AttachmentRefSets
  /** 有值 = 日志不完整（坏行 / 截断尾巴），它的引用集合不可信。 */
  unreadable?: string
  /** 本次扫描确认目录在场；缺席或探测失败都算 false，批级补跑守卫据此 fail closed。 */
  present: boolean
  /** 只有读到规范日志才能证明扫描覆盖了宿主登记的这一代。 */
  createdAt?: number
}

/** 宿主目录用编码段。回收站还要兼容旧版原始段，非条目名的手工副本只能按各代日志头相互核实。 */
function belongsToDir(home: string, dir: string, sessionId: string): boolean {
  const segment = basename(dir)
  if (relative(trashRootOf(home), dirname(dir)) !== '') return sessionDirSegmentOf(sessionId) === segment
  const candidates = sessionIdCandidatesOfTrashDirName(segment)
  return candidates.length === 0 || candidates.includes(sessionId)
}

/** 只允许零字节锁、空写入临时文件和伴随规范日志的迁移副本。空目录无引用，子目录与其他文件均无法证明。 */
async function logsOfDir(fs: FsReferenceScanPort, dir: string): Promise<string[]> {
  const names = await fs.listFiles(dir)
  const logs = names.filter(isCanonicalSessionLogName)
  if ((await fs.listDirs(dir)).length > 0)
    throw new Error(logs.length === 0 ? '没有可读的会话日志' : '目录里还有子目录，规范日志覆盖不到它们')
  for (const name of names) {
    if (isCanonicalSessionLogName(name)) continue
    if (logs.length > 0 && MIGRATION_TEMP_LOG_NAME.test(name)) continue
    if (name === LOCK_NAME || TEMP_LOG_NAME.test(name)) {
      if ((await fs.statFile(`${dir}/${name}`)).size === 0) continue
      throw new Error(`锁文件或临时日志 ${name} 非空，无法确认里面没有引用`)
    }
    throw new Error(logs.length === 0 ? '没有可读的会话日志' : `规范日志旁还有无法确认的文件 ${name}`)
  }
  return logs
}

/** 详情只选最新代，独占证明要保护全部仍在盘上的代次。逐本读取，任一本不可信就舍弃整组结果。 */
export async function attachmentIdsOfDir(deps: AttachmentReadDeps, dir: string): Promise<AttachmentDirRead> {
  let present = false
  try {
    present = await deps.fs.exists(dir)
    const refs = emptyAttachmentRefSets()
    if (!present) return { refs, present }
    const logs = await logsOfDir(deps.fs, dir)
    let first: { id: string; createdAt: number } | undefined
    for (const log of logs) {
      const read = await readWholeSessionLog(deps.fs, `${dir}/${log}`)
      if (!read.ok) {
        if (read.kind === 'unreadable') throw read.cause
        throw new Error(`${log}: 日志 ${read.size} 字节超过整本读取上限 ${MAX_SESSION_LOG_BYTES} 字节，未扫描`)
      }
      const scan = scanAttachmentIdsInLog(read.raw)
      if (scan.damaged !== undefined) throw new Error(`${log}: ${scan.damaged}`)
      const { version, id, createdAt } = scan.header
      const expected = version === 0 ? 'session.jsonl.zstd' : `session.v${version}.jsonl.zstd`
      if (log !== expected) throw new Error(`${log}: 会话头与日志代次不符`)
      first ??= scan.header
      if (first.id !== id || first.createdAt !== createdAt || !belongsToDir(deps.home, dir, id))
        throw new Error(`${log}: 会话头与目录或其他代次身份不符`)
      addAttachmentRefSets(refs, scan.refs)
    }
    return { refs, present, ...(first && { createdAt: first.createdAt }) }
  } catch (error) {
    return { refs: emptyAttachmentRefSets(), unreadable: `${dir}: ${String(error)}`, present }
  }
}

interface RemainingAttachmentRefs {
  refs: AttachmentRefSets
  unreadable: string[]
}

/** 限制同时解压的整本日志数。原始字节每本最多 256 MiB，解码与解析另占内存。 */
const REFERENCE_SCAN_CONCURRENCY = 4

/** 保留每次枚举当时的身份，不持有宿主随后可能改写的列表或行。 */
async function sessionInventory(deps: AttachmentReadDeps) {
  const listed = await deps.host.listSessions()
  if (!listed.available) return undefined
  const members = new Map<string, { id: string; dir: string; createdAt: number | undefined }>()
  const live = new Set<string>()
  for (const { sessionId, projectDir, createdAt, live: active } of listed.value) {
    if (sessionId.trim() === '') throw new Error('会话缺少 sessionId')
    members.set(JSON.stringify([sessionId, projectDir, createdAt]), {
      id: sessionId,
      createdAt,
      dir: sessionDirForId(projectDir, sessionId, deps.home),
    })
    if (active) live.add(sessionId)
  }
  return { members, live }
}

type SessionInventory = Awaited<ReturnType<typeof sessionInventory>>

/** 补读首尾活体、换代会话，以及清单有登记但本轮未读到目录的会话。计划内排除的目录另有独占检查。 */
async function addSessionSnapshots(
  deps: AttachmentReadDeps,
  refs: AttachmentRefSets,
  before: SessionInventory,
  after: SessionInventory,
  covered: ReadonlyMap<string, number>,
  exclude: ReadonlySet<string>,
): Promise<void> {
  if (before === undefined && after === undefined) return
  if (before === undefined || after === undefined) throw new Error('扫描期间会话语料服务可用性发生变化')
  const ids = new Set([...before.live, ...after.live])
  for (const [key, { id }] of before.members) if (!after.members.has(key)) ids.add(id)
  for (const [key, { id, dir, createdAt }] of after.members) {
    const scanned = covered.get(dir)
    const matches = scanned !== undefined && (createdAt === undefined || scanned === createdAt)
    if (!before.members.has(key) || (!matches && !exclude.has(dir))) ids.add(id)
  }
  for (const id of ids) {
    try {
      const snapshot = await deps.host.readSession(id)
      for (const event of snapshot.events) addEventAttachmentRefs(refs, event)
    } catch (error) {
      throw new Error(`读取会话快照失败（${id}）：${String(error)}`, { cause: error })
    }
  }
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

async function remainingDirs(deps: AttachmentReadDeps, exclude: ReadonlySet<string>): Promise<string[]> {
  const sessionRoot = `${deps.home}/sessions`
  const dirs: string[] = []

  if (await deps.fs.exists(sessionRoot)) {
    const projectDirs = (await deps.fs.listDirs(sessionRoot))
      .filter((project) => !isHiddenDirName(project))
      .map((project) => `${sessionRoot}/${project}`)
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
  if (await deps.ledger.rootPresent()) {
    for (const name of await deps.fs.listDirs(trashRoot)) {
      if (isHiddenDirName(name)) continue
      const dir = `${trashRoot}/${name}`
      if (!exclude.has(dir)) dirs.push(dir)
    }
  }

  return [...new Set(dirs)]
}

/** 枚举前记目录版本，文件复用大小闸的 stat。只保存元数据，不跨目录缓存原始字节。 */
function observeVersions(fs: FsReferenceScanPort, root: string) {
  const versions = new Map<string, Awaited<ReturnType<FsReferenceScanPort['statFile']>>>()
  const statFile = async (path: string) => {
    const stat = await fs.statFile(path)
    if (!versions.has(path)) versions.set(path, stat)
    return stat
  }
  const current = async () => {
    if (versions.size === 0) return !(await fs.exists(root))
    for (const [path, before] of versions) {
      const after = await fs.statFile(path)
      if (after.version !== before.version || after.size !== before.size) return false
    }
    return true
  }
  const watch = (list: FsReferenceScanPort['listFiles']) => async (path: string) => {
    if (!versions.has(path)) await statFile(path)
    return list(path)
  }
  return {
    current,
    fs: { ...fs, statFile, listFiles: watch(fs.listFiles), listDirs: watch(fs.listDirs) },
  }
}

/** 扫描期间的改写只补读一次变动目录。旧引用也保留，防止会话恰好在两处之间搬移。 */
async function collectRemainingAttachmentRefs(
  deps: AttachmentReadDeps,
  excludeDirs: readonly string[],
): Promise<RemainingAttachmentRefs> {
  const exclude = new Set(excludeDirs)
  const covered = new Map<string, number>()
  let before = await sessionInventory(deps)
  let pending = await remainingDirs(deps, exclude)
  const refs = emptyAttachmentRefSets()
  const unreadable: string[] = []
  const checks = new Map<string, () => Promise<boolean>>()
  const legacyChecks: Array<() => Promise<boolean>> = []
  for (let attempt = 0; ; attempt++) {
    const reads = await mapLimit(pending, REFERENCE_SCAN_CONCURRENCY, async (dir) => {
      const { fs, current } = observeVersions(deps.fs, dir)
      return { dir, current, read: await attachmentIdsOfDir({ ...deps, fs }, dir) }
    })
    for (const { dir, read, current } of reads) {
      if (read.unreadable !== undefined) unreadable.push(read.unreadable)
      addAttachmentRefSets(refs, read.refs)
      checks.set(dir, current)
      if (read.createdAt === undefined) covered.delete(dir)
      else covered.set(dir, read.createdAt)
    }
    if (before === undefined && attempt === 0 && unreadable.length === 0) {
      for (const root of [`${deps.home}/storages`, `${deps.home}/cache`]) {
        const { fs, current } = observeVersions(deps.fs, root)
        await scanLegacyJson({ ...deps, fs }, root, { refs, unreadable })
        legacyChecks.push(current)
      }
    }
    if (unreadable.length > 0) return { refs, unreadable }
    const after = await sessionInventory(deps)
    await addSessionSnapshots(deps, refs, before, after, covered, exclude)
    const dirs = await remainingDirs(deps, exclude)
    const stable = await mapLimit(dirs, 16, async (dir) => checks.get(dir)?.())
    pending = dirs.filter((_, i) => !stable[i])
    if (pending.length === 0) {
      for (const current of legacyChecks) {
        if (!(await current())) throw new Error('扫描期间 JSON 引用源发生变化，请稍后重试')
      }
      return { refs, unreadable }
    }
    if (attempt > 0) throw new Error('扫描期间会话日志持续变化，请稍后重试')
    before = after
  }
}

/** 宿主没有会话语料读面时的兼容回退：旧判据把所有 JSON 中的 sha256 都当引用，宁可多留。
 *  这种主机上无法区分图片与普通文件，因此两个桶都加，维持“永不误删”的保守方向。 */
async function scanLegacyJson(
  deps: AttachmentReadDeps,
  root: string,
  { refs, unreadable }: RemainingAttachmentRefs,
): Promise<void> {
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
    const refs = await collectRemainingAttachmentRefs(deps, excludeDirs)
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
