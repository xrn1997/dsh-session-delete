/**
 * 清册：**真相读（先对账）与 raw 索引**，外加把清单修回一致的**对账**——三件事同一个家，因为它们共用一套口径。
 *
 * 外部事实源是 `session-trash/` 里的目录；`manifest.list()` 只是 raw 索引。写动作与真相读用 `list()`；
 * `/orphans`、`/detail` 声明为 pure，只许 `raw()`——一次 pure 读顺手对账就等于把写动作带到到达序链之外。
 * `/projection-clean` 虽是 chained 写动作也用 `raw()`：要保住目录不在的幽灵行，先对账会把行摘掉（ADR-0062）。
 * **它不是 `ManifestPort`**：同名 `list()` 的语义已换成真相读，拿它当 raw 端口用会漏对账或递归对账。
 *
 * 对账的五条口径（都不是口味）：
 * ① **每次真相读都对账**：挂载、刷新、别处动过后的自动重读全走这条；pure 读面对账会写行，必须排在到达序链上，所以走 `raw()`。
 *    代价 = 每次真相读多一次目录枚举；**零漂移零写入**。
 * ② **回收站根不在 ⇒ 整套跳过、一个字节都不动**：那不是"回收站空了"，照常对账会把全部行的元数据一次判没。
 * ③ 同进程补记失败的原行优先重试。失去原行时**只按文件重建**：`id` = 目录名、`sessionId`/`cwd` 读日志 header、`projectDir` 由 `cwd` 经 `projectKey` 反推、
 *    `deletedAt` 从目录名时间戳解、`sizeBytes` 现场量。**文件侧没有副本的三件**按缺省落：`workspaceId: ''`、`wasArchived: false`、`title: ''`。
 * ④ **认不出 / 读不出的目录：不动、不列**（各跳过各的）：header 走有界头读，窗口里切不出完整帧同样算认不出；跳过即静默。
 * ⑤ **幂等**：再跑一遍零写入；崩在任何一步，下一次读清单接着把它修完。
 *
 * 与三个写动词的**串行化不在这里**（传输层的事，见 `src/server/routes/dispatch.ts` 的到达序链）：交错跑会互相踩。
 */
import { randomUUID } from 'node:crypto'
import { NotDirectoryError, type FsPort, type FsReconcilePort } from '../../adapters/ports/fs-port.js'
import { projectDirOfCwd } from '../../adapters/ports/host-port.js'
import { failureText, verbErrorText } from '../../errors.js'
import { mapLimit } from '../domain/map-limit.js'
import type { TrashEntry } from './entry.js'
import {
  isSinglePathSegment,
  parseEntryId,
  restoreTargetDir,
  sessionIdCandidatesOfTrashDirName,
  trashDirOf,
  trashRootOf,
} from './entry.js'
import type { ManifestPort } from './manifest.js'
import { pickSessionLog, readSessionHeader } from '../log/session-log.js'
import { decodeSessionSegment } from '../../../shared/session-path.js'

/** 对账只为读 header：**有界头读**的窗口（1 MiB）。header 是第一帧里的第一行（实测远小于 1 KiB），这个数是"不为一行把整本日志读进内存"的读取预算，
 *  不是"日志大小上限"。窗口切在帧中间时按前缀读的容忍口径丢掉最后那个不完整帧——header 在第一个完整帧里，照样读得到；不在窗口里才算"认不出"。 */
const HEADER_READ_BYTES = 1024 * 1024

export interface ReconcileRestoreHooks {
  /** 中断恢复的目录已回 sessions/，先补挂缺失的工作区归属，成功后再摘清册行。 */
  readonly recover: (entry: TrashEntry) => Promise<void>
  /** 补完并摘行成功后的批量在场通告（摘行先于通告，一次批量发完避免逐条扫宿主全表）。 */
  readonly announce?: (sessionIds: readonly string[]) => Promise<void>
}

export interface ReconcileDeps {
  fs: FsReconcilePort
  manifest: ManifestPort
  home: string
  /** 恢复半途崩溃的补完与摘行后通告钩子。 */
  restore?: ReconcileRestoreHooks
  /** 对账摘行成功后的离场通知钩子（同进程内供清单码与待批准操作失效）。 */
  onRemoved?: (ids: readonly string[]) => void
}

export interface TrashLedger extends Pick<ManifestPort, 'add' | 'addMany' | 'remove' | 'removeMany' | 'beginBatch'> {
  /** 展示可保留暂时无法核实的恢复线索。写入只能使用对账成功的行。 */
  list(intent?: 'write'): Promise<TrashEntry[]>
  /** 区分首次使用与站点离线。已落盘或待补记的行都能证明根目录本应存在。 */
  rootPresent(): Promise<boolean>
  /** 只读已落盘的索引，不对账，不包含待补记行。 */
  raw(): Promise<TrashEntry[]>
  /** 订阅清册行离场事件（恢复、永久删除、清空、批摘与对账摘行在落盘后都会通知）；返回取消订阅函数。 */
  onRemoved?(listener: (ids: readonly string[]) => void): () => void
}

/** 目录名是不是一条条目 id（形状契约在 `entry.ts`）：段是宿主 `encodeSegment` 的产物（存量条目也可能还是原始目录名），无论哪种都必须能安全拼回磁盘路径——
 *  带分隔符的名字仍按"外人"跳过，不让一次对账读崩。 */
function isEntryId(name: string): boolean {
  try {
    return isSinglePathSegment(parseEntryId(name).sessionDirName)
  } catch {
    return false
  }
}

/** 回收站根下每个条目目录对应的保护面候选会话 id（原始目录段与解码后的 id 都算，去重；认不出的外人目录跳过）。
 *  **目录是外部真相**：手工搬入、崩溃半途或对账认不出的条目还没有清册行，保护面仍要按目录名认这条会话；
 *  历史目录名有歧义时保守多保护一个候选（见 `sessionIdCandidatesOfTrashDirName`）。读不出照抛，由调用方折成自己的失败面。 */
export async function listTrashDirSessionIds(fs: Pick<FsPort, 'exists' | 'listDirs'>, home: string): Promise<string[]> {
  const root = trashRootOf(home)
  if (!(await fs.exists(root))) return []
  const ids = new Set<string>()
  for (const name of await fs.listDirs(root)) {
    for (const sessionId of sessionIdCandidatesOfTrashDirName(name)) ids.add(sessionId)
  }
  return [...ids]
}

/** 重建条目和组内排序只读首帧。没有可信头时不推断额外的父子关系。 */
export async function trashHeader(fs: Pick<FsPort, 'listFiles' | 'readFileHead'>, dir: string) {
  let logName: string | undefined
  try {
    logName = pickSessionLog(await fs.listFiles(dir))
  } catch {
    return undefined
  }
  if (logName === undefined) return undefined

  let raw: Buffer
  try {
    // 有界头读：header 在文件开头，读到 1 MiB 还没读到就是"认不出"（下面 ④ 的跳过口径）。
    raw = await fs.readFileHead(`${dir}/${logName}`, HEADER_READ_BYTES)
  } catch {
    return undefined
  }

  try {
    return readSessionHeader(raw, { tolerateTruncatedTail: true })
  } catch {
    return undefined
  }
}

/**
 * 从一个手工放进回收站的目录重建清单行。**任一件事实拿不到就整体放弃这一条**（回 `undefined`）：半截行比"不列"更坏——恢复会照它把目录搬去错的地方。
 * `sessionId` 取日志 header 的 `id`（恢复之后宿主按日志 header 建索引，那才是会话身份）；header 缺席这个字段才回落到目录段——反解回原始 id。
 */
async function buildEntry(deps: ReconcileDeps, id: string): Promise<TrashEntry | undefined> {
  const dir = trashDirOf(id, deps.home)

  const header = await trashHeader(deps.fs, dir)
  if (header === undefined) return undefined

  let sizeBytes: number
  try {
    sizeBytes = await deps.fs.sizeOfDir(dir)
  } catch {
    return undefined
  }

  const identity = await deps.fs.dirIdentity(dir).catch(() => undefined)
  const { deletedAt, sessionDirName } = parseEntryId(id)
  // 判据与删除计划、会话列表投影**同一支**（`src/server/adapters/ports/host-identity-port.ts` 的 `projectDirOfCwd`）：只有 header 里没有 cwd 才落 `_no-cwd`，
  // 空串照常编码。同一条会话在删除、恢复与孤儿扫描里不能指向两个目录。
  const cwd = typeof header.cwd === 'string' ? header.cwd : undefined
  return {
    id,
    generation: randomUUID(),
    ...(identity === undefined ? {} : { directoryIdentity: identity }),
    sessionId: typeof header.id === 'string' && header.id !== '' ? header.id : decodeSessionSegment(sessionDirName),
    projectDir: projectDirOfCwd(cwd),
    workspaceId: '',
    wasArchived: false,
    deletedAt,
    title: '',
    sizeBytes,
  }
}

/** 首次使用可以没有根目录。已有清册时，缺席不能当作空站，也不能原地建一个替代根。 */
async function trashRootPresent(
  fs: Pick<FsPort, 'exists'>,
  home: string,
  hasEntries?: () => boolean | Promise<boolean>,
): Promise<boolean> {
  if (await fs.exists(trashRootOf(home))) return true
  if (hasEntries && (await hasEntries()))
    throw verbErrorText('io', failureText('trash-dir-missing'), '回收站根目录不可见，无法核实清册')
  return false
}

/** 对账并回清单——**返回的就是修好之后的那份**（与 `manifest.list()` 同序：最近删除在前）。 */
export async function reconcileTrash(
  deps: ReconcileDeps,
  retry?: Map<string, TrashEntry>,
  intent?: 'write',
): Promise<TrashEntry[]> {
  const rows = await deps.manifest.list()
  const hasEntries = () => rows.length > 0 || Boolean(retry?.size)
  if (!(await trashRootPresent(deps.fs, deps.home, intent === 'write' ? hasEntries : undefined))) return rows

  const root = trashRootOf(deps.home)
  const dirIds = new Set<string>()
  const names = await deps.fs.listDirs(root)
  await deps.fs.sweepRemovals?.(deps.home, names)
  for (const name of names) {
    if (isEntryId(name)) dirIds.add(name)
  }
  const rowIds = new Set(rows.map((row) => row.id))

  const missingDirRows = rows.filter((row) => !dirIds.has(row.id))
  // 先完成全部目录检查与待补行读取，再触发任何宿主补挂或清册写：第二行读盘出错时第一行不能已改写宿主。
  const toRecover: TrashEntry[] = []
  if (deps.restore !== undefined) {
    for (const row of missingDirRows) {
      let sessionDir: string | undefined
      try {
        sessionDir = restoreTargetDir(row, deps.home)
      } catch {
        // 不可解析的旧行按原来的幽灵行口径摘掉。
      }
      if (sessionDir !== undefined && (await deps.fs.exists(sessionDir))) {
        // 永久删除改名与清册摘行之间也可能崩溃。原路径的新目录、文件或链接不能继承旧工作区。
        if (row.directoryIdentity !== undefined) {
          let currentIdentity: string | undefined
          try {
            currentIdentity = await deps.fs.dirIdentity(sessionDir)
          } catch (error) {
            if (error instanceof NotDirectoryError) continue
            throw error
          }
          if (currentIdentity !== row.directoryIdentity) continue
        }
        toRecover.push(row)
      }
    }
  }
  const missingIds = [...dirIds].filter((id) => !rowIds.has(id))
  // 只补仍在盘上、清册缺行的目录。保留原工作区、归档和组关系，目录本身无法推断这些字段。
  const rebuiltEntries = await mapLimit(missingIds, 8, async (id) => retry?.get(id) ?? (await buildEntry(deps, id)))
  const rebuilds: TrashEntry[] = []
  for (const entry of rebuiltEntries) {
    if (entry !== undefined) rebuilds.push(entry)
  }
  const recoveredSessionIds: string[] = []
  if (deps.restore !== undefined) {
    for (const row of toRecover) {
      await deps.restore.recover(row)
      recoveredSessionIds.push(row.sessionId)
    }
  }
  const drops = missingDirRows
  const changed = drops.length > 0 || rebuilds.length > 0
  if (changed) {
    // 一次批删 + 一次批加：逐条写会把"手工动过回收站"的对账拖成 O(n) 次 fsync。
    const dropIds = drops.map((row) => row.id)
    await deps.manifest.removeMany(dropIds)
    if (dropIds.length > 0) deps.onRemoved?.(dropIds)
    if (recoveredSessionIds.length > 0 && deps.restore?.announce !== undefined) {
      try {
        await deps.restore.announce(recoveredSessionIds)
      } catch {
        // 恢复通告是收尾：失败不阻断清册重算，也不回滚已经摘除的行。
      }
    }
    await deps.manifest.addMany(rebuilds)
  }
  // 真相读和写动作同队列。根目录缺席或中途抛错不消费原行，下一次对账再试。
  retry?.clear()
  return changed ? deps.manifest.list() : rows
}

export function createTrashLedger(
  raw: ManifestPort,
  fs: FsPort,
  home: string,
  restore?: ReconcileRestoreHooks,
): TrashLedger {
  // 每个清册实例独有，进程退出后仍按原有目录重建策略恢复。raw 始终只读已经落盘的行。
  const retry = new Map<string, TrashEntry>()
  const removedListeners = new Set<(ids: readonly string[]) => void>()
  const notifyRemoved = (ids: readonly string[]): void => {
    if (ids.length === 0 || removedListeners.size === 0) return
    for (const listener of removedListeners) listener(ids)
  }
  const reconcile = (intent?: 'write'): Promise<TrashEntry[]> =>
    reconcileTrash(
      { fs, manifest: raw, home, ...(restore === undefined ? {} : { restore }), onRemoved: notifyRemoved },
      retry,
      intent,
    )
  return {
    list: reconcile,
    rootPresent: () => trashRootPresent(fs, home, async () => retry.size > 0 || (await raw.list()).length > 0),
    raw: () => raw.list(),
    onRemoved(listener) {
      removedListeners.add(listener)
      return () => {
        removedListeners.delete(listener)
      }
    },
    async add(entry) {
      try {
        await raw.add(entry)
        retry.delete(entry.id)
      } catch (error) {
        retry.set(entry.id, entry)
        throw error
      }
    },
    async addMany(entries) {
      await raw.addMany(entries)
      for (const entry of entries) retry.delete(entry.id)
    },
    async remove(id) {
      await raw.remove(id)
      retry.delete(id)
      notifyRemoved([id])
    },
    async removeMany(ids) {
      await raw.removeMany(ids)
      for (const id of ids) retry.delete(id)
      notifyRemoved(ids)
    },
    beginBatch(options) {
      const batch = raw.beginBatch({
        onCommittedRemoves(ids) {
          for (const id of ids) retry.delete(id)
          notifyRemoved(ids)
          options?.onCommittedRemoves?.(ids)
        },
      })
      return {
        add: (entry, onFailure) => batch.add(entry, onFailure),
        remove: (id, onFailure) => batch.remove(id, onFailure),
        cancelRemove: (id) => batch.cancelRemove(id),
        async discard(id, mode) {
          await batch.discard(id, mode)
          if (mode !== 'pending-only') {
            retry.delete(id)
            notifyRemoved([id])
          }
        },
        async discardMany(ids) {
          if (ids.length === 0) return
          await batch.discardMany(ids)
          for (const id of ids) retry.delete(id)
          notifyRemoved(ids)
        },
        flush: () => batch.flush(),
        takeCommittedRemoves: () => batch.takeCommittedRemoves(),
      }
    },
  }
}
