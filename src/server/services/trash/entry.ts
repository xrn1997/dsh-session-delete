import { createHash } from 'node:crypto'
import { TRASH_DIR_NAME, type TrashEntryWire } from '../../../shared/wire.js'
import { decodeSessionSegment, encodeSessionSegment } from '../../../shared/session-path.js'
import { trashEmpty } from '../../errors.js'

/** 回收站的一条记录。`id` 由 `makeEntryId` 生成（`<删除时刻>-<宿主编码后的会话目录段>`）——**不是随手起的键**：回收站目录名就是它，
 *  恢复也按它把原目录段原地放回（`ARCHITECTURE.md` §7 的「条目」条），所以 id 的形状有契约意义。原目录段是宿主 `encodeSegment` 的产物
 *  （只含 `[A-Za-z0-9._~-]`），不是原始 session id；编码之前写下的**存量条目**里还可能有空白/引号，id 照原样带着它们（往返契约压倒 HTML 合法性）。 */
export interface TrashEntry {
  id: string
  /** 目录名精确到秒，离站后可被复用。每次移入、从目录重建均换代，原有清册行允许缺省。 */
  generation?: string
  /** 仅供中断恢复时识别原件，不投影给客户端。存量清册允许缺省。 */
  directoryIdentity?: string
  sessionId: string
  projectDir: string
  /** 删除时它所属的工作区；**空串 = 删除时就没有账目**（「未分组」的会话），恢复时据此跳过 `attach`。 */
  workspaceId: string
  /** 删除前的归档态，只作事实记录：删除不再改变归档，恢复也不按它还原可见性。旧条目迁移用它区分“删除时被我们归档的”与“用户删前自己归档的”。 */
  wasArchived: boolean
  deletedAt: number
  /** 删除时**尽力**取的**显示名**（与工作中同名：子会话取 `subagent` 投影的 label，其余取 `title`；判据住 `src/server/adapters/ports/host-identity-port.ts` 的 `titleOf`（实现住 `host-adapter.ts`））。
   *  取不到存空串，绝不因此让删除失败；存量条目的读时兜底（父日志 catalog / 子会话自己的日志）不回写这一格，见 `src/server/services/trash/detail.ts`。 */
  title: string
  /** 删除时用 `fs.sizeOfDir` 量到的会话目录字节数。 */
  sizeBytes: number
  /** **组语义**：这一条是跟着父一起进回收站的子会话 ⇒ 记父那一行的 `id`；缺席 = 这一行是父（或它自己就是被单独删掉的）。
   *  清册被清后由目录重建出来的行没有这个字段（文件侧没有它的副本，与 `workspaceId`/`wasArchived`/`title` 同一类降级），那一趟各占一行。 */
  parentEntryId?: string
}

/**
 * 清册里**每条记录都必须有**的那几格（`TrashEntry` 的非可选字段）——运行期校验器与「文件里真有的事实」共用这一份清单。
 * **可选字段不在这里**：`parentEntryId` 缺席是合法的（老行没有它，缺了就是"没有父"）；校验器只管这几格的类型，其余键**原样带走**。
 * 键集与接口由 `tests/integration/server/contract/routes.test.ts` 双向钉住：接口加一个必填字段而这里没跟 ⇒ 测试红。
 */
export const REQUIRED_ENTRY_FIELDS = {
  id: 'string',
  sessionId: 'string',
  projectDir: 'string',
  workspaceId: 'string',
  wasArchived: 'boolean',
  deletedAt: 'number',
  title: 'string',
  sizeBytes: 'number',
} as const

/** 按 id 从一份清册快照取行；不在快照里就是「回收站里没有这一条」。详情 / 子会话打开共用这一裁决。 */
export function trashEntryOf(rows: readonly TrashEntry[], entryId: string): TrashEntry {
  const record = rows.find((entry) => entry.id === entryId)
  if (record === undefined) throw trashEmpty(entryId)
  return record
}

/** 清册行 → 线上清册行形状（ADR-0003）。**显式字面量、不用 `...row`**：线上多一格必填时这里编译不过；`/list` 与详情的子会话摘要共用这一份（否则会有两份会漂移的投影）。 */
export function entryWire(row: TrashEntry): TrashEntryWire {
  return {
    id: row.id,
    sessionId: row.sessionId,
    projectDir: row.projectDir,
    workspaceId: row.workspaceId,
    wasArchived: row.wasArchived,
    deletedAt: row.deletedAt,
    title: row.title,
    sizeBytes: row.sizeBytes,
    ...(row.parentEntryId === undefined ? {} : { parentEntryId: row.parentEntryId }),
  }
}

/** 撤销只认这次实际移入的父子组；同一秒内再次移入时条目 id 可以相同。 */
export function undoRevision(group: readonly TrashEntry[]): string {
  const members = group.map(({ id, generation }) => JSON.stringify([id, generation])).sort()
  return createHash('sha256').update(JSON.stringify(members)).digest('base64url')
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')

/** 条目 id = 删除时刻 + **已编码的会话目录段**（不是原始 session id）。调用方拿段的方式归 {@link sessionDirSegmentOf}。 */
export function makeEntryId(deletedAt: number, encodedSessionDirName: string): string {
  const d = new Date(deletedAt)
  const stamp =
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  return `${stamp}-${encodedSessionDirName}`
}

const ENTRY_ID_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-(.+)$/

/** `makeEntryId` 的逆。交回的 `sessionDirName` 是**已编码目录段**：恢复拿它原地放回，不再解码回 session id。
 *  时间戳按 UTC 拆字段再 `Date.UTC` 合回——不交给 `Date.parse` 去猜（`20260930T130500Z` 不是任何被承认的日期格式，猜出来的是 NaN）。 */
export function parseEntryId(id: string): { deletedAt: number; sessionDirName: string } {
  const m = ENTRY_ID_RE.exec(id)
  if (!m) throw new Error(`bad entry id: ${id}`)
  const [, y, mo, d, h, mi, s, sessionDirName] = m
  // 捕获组整组判齐全：不齐与没匹配上是同一个裁决（坏 id），绝不逐位折成空串冒充合法日期。
  if (
    y === undefined ||
    mo === undefined ||
    d === undefined ||
    h === undefined ||
    mi === undefined ||
    s === undefined ||
    sessionDirName === undefined
  ) {
    throw new Error(`bad entry id: ${id}`)
  }
  const year = +y
  const month = +mo
  const day = +d
  const hour = +h
  const minute = +mi
  const second = +s
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new Error(`bad entry id: ${id}`)
  }
  const deletedAt = Date.UTC(year, month - 1, day, hour, minute, second)
  const check = new Date(deletedAt)
  if (
    !Number.isFinite(deletedAt) ||
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    throw new Error(`bad entry id: ${id}`)
  }
  return { deletedAt, sessionDirName }
}

/** 路径里的每一段都必须是**单段**：这一层不信宿主的 `header.id` 与清册，破坏性动词直接删目录；`/`、`\`、`.`、`..` 与 NUL 都能把递归删除带出界。 */
export function isSinglePathSegment(value: string): boolean {
  return value !== '' && value !== '.' && value !== '..' && !/[\\/\0]/u.test(value)
}

/** 回收站目录名（条目 id）→ 保护面候选会话 id：**原始目录段**与**解码后的 id** 都算候选。
 *  目录段编码之前的存量条目目录名就是原始会话 id；从名字无法判断是哪一代（如 `session-a~0041`：
 *  旧版原始 id 就是它，新版编码段解码为 `session-aA`），清理保护（投影缓存 / 孤儿会话扫描）把两者都当父会话。
 *  只用于清理保护，不用于会话身份解析与恢复。认不出的名字回空表（外人目录对账也不认，保护面跳过）。 */
export function sessionIdCandidatesOfTrashDirName(name: string): string[] {
  try {
    const { sessionDirName } = parseEntryId(name)
    if (!isSinglePathSegment(sessionDirName)) return []
    const candidates = new Set<string>([sessionDirName, decodeSessionSegment(sessionDirName)])
    candidates.delete('')
    return [...candidates]
  } catch {
    return []
  }
}

function assertSingleSegment(value: string, label: string, allowEmpty = false): void {
  if (value === '') {
    if (allowEmpty) return
    throw new Error(`${label} 不能为空`)
  }
  if (!isSinglePathSegment(value)) {
    throw new Error(`${label} 不是单段路径：${value}`)
  }
}

/** sessionId → 宿主会话目录 `sessions/<projectDir>/` 下那一段（`encodeSegment` 的**唯一调用点**）：删除写条目 id 与 `sessionDirForId` 都从这里拿段。 */
export function sessionDirSegmentOf(sessionId: string): string {
  return encodeSessionSegment(sessionId)
}

/** `sessionDirName` 是**已编码目录段**（不是原始 session id）。允许空串：恢复的预检用它取**项目根**（`sessions/<projectDir>`），不是会话目录。 */
export function sessionDirOf(projectDir: string, sessionDirName: string, home: string): string {
  assertSingleSegment(projectDir, '项目目录名')
  assertSingleSegment(sessionDirName, '会话目录名', true)
  return `${home}/sessions/${projectDir}/${sessionDirName}`
}

/** 放回哪儿：用 entryId 里移入回收站时写下的**已编码目录段**原地回放，不从 sessionId 现编——宿主换编码算法也不影响旧条目回家
 *  （编码唯一实现住 `src/shared/session-path.ts`；正常恢复与崩溃对账共用这一处）。 */
export function restoreTargetDir(entry: Pick<TrashEntry, 'id' | 'projectDir'>, home: string): string {
  return sessionDirOf(entry.projectDir, parseEntryId(entry.id).sessionDirName, home)
}

/** 原始 sessionId 的直接落点：先编成宿主目录段，再拼路径。需要同时拿路径与条目 id 的调用方先取段、再分别交给 `sessionDirOf` / `makeEntryId`。 */
export function sessionDirForId(projectDir: string, sessionId: string, home: string): string {
  return sessionDirOf(projectDir, sessionDirSegmentOf(sessionId), home)
}

/** 回收站根（`$DSH_HOME/session-trash`）：**与 `sessions/` 同卷**是搬移靠 `rename` 的前提。
 *  拼路径只住这里——`ensureDir`、对账、引用扫描、孤儿缓存扫描都走它，卷关系才有名字。 */
export function trashRootOf(home: string): string {
  return `${home}/${TRASH_DIR_NAME}`
}

export function trashDirOf(entryId: string, home: string): string {
  assertSingleSegment(entryId, '回收站条目 id')
  return `${trashRootOf(home)}/${entryId}`
}
