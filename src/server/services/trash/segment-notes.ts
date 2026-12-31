/**
 * DS-Bot 交接摘要（`bot/segment-notes/`）的完整生命周期：按索引原始 ID 定位、只投影计数与版本、
 * 写前重算归属与文件身份、逐份复核后只删独占的普通摘要文件。
 * 清理与删除回执直读 DS-Bot，并用绑定快照复核跨来源归属，不重建全量清单。
 */
import { createHash } from 'node:crypto'
import { opendir } from 'node:fs/promises'
import {
  TRASH_DIR_NAME,
  type IntegrationSourceWire,
  type SegmentNoteCleanupWire,
  type SegmentNotesWire,
} from '../../../shared/wire.js'
import { installations, readDsBotIndex, integrationStamp, privacyStamp } from '../../adapters/integrations/index.js'
import { directoryLookup, HOST_ENTRY_LIMIT, SafeSnapshot, statIndex } from '../../adapters/ports/safe-snapshot.js'
import type { CoreDeps, RemovalDeps } from '../../deps.js'
import { bareSessionId, isDependentSession, sessionIdShapes } from '../domain/closure.js'
import { mapLimit } from '../domain/map-limit.js'
import { sessionDirForId, sessionIdCandidatesOfTrashDirName, type TrashEntry } from './entry.js'
import { readExternalSessions, externalPresenceMonitor, hostSessionFolders } from './external-sessions.js'
import { createBindingProtectionCache } from './binding-protection.js'
import { byIdentity, type Source } from './integration-groups.js'
import { integrationChanged } from './integration-changed.js'
import { listTrashDirSessionIds } from './ledger.js'
import { assertNoLive } from './live-admission.js'

const FOLDER = ['bot', 'segment-notes'] as const

// DS-Bot 把交接摘要独立存放。文件名按上游原始 ID 推导，不能套用宿主目录编码或去掉 session-。
// https://github.com/Fei-Craft/DS-Bot/blob/e818174f1d48b06150989ee21239c2ed5bf05e66/ds-bot/src/host/store.js#L45-L59
function noteName(id: string) {
  if (/^[a-z0-9_-]{1,120}$/u.test(id) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/u.test(id)) return id + '.md'
  return 'h.' + createHash('sha256').update(id).digest('hex').slice(0, 32) + '.md'
}

interface SegmentNote {
  readonly id: string
  readonly path: string
  readonly stamp: string
  readonly size: number
}

interface NotePlan {
  readonly stamp: string
  preview: SegmentNotesWire
  members: string[]
  files: SegmentNote[]
  verifyLocal: () => Promise<void>
}

/** 普通彻底删除没有摘要目录时不需要读第三方索引。 */
async function hasNotesDirectory(home: string) {
  return directoryLookup(home)(FOLDER).then(
    () => true,
    () => false,
  )
}

/** 只在已知目录的一层内匹配精确文件名，不找旧别名，不读正文。枚举保证在大小写不敏感的系统上也不会命中同名变体。
 * 缺席的文件不入表，null 表示有同名条目但无法证明安全，整组不能给出清理预览。 */
async function readSegmentNotes(
  home: string,
  ids: readonly string[],
  { signal, selected }: { signal?: AbortSignal | undefined; selected?: ReadonlySet<string> },
) {
  const notes = new Map<string, SegmentNote | null>()
  if (!ids.length) return notes
  const directory = directoryLookup(home)
  const names = new Map(ids.map((id) => [noteName(id), id]))
  if (names.size !== ids.length) return notes
  try {
    const found: string[] = []
    for await (const item of await opendir(await directory(FOLDER))) {
      signal?.throwIfAborted()
      const id = names.get(item.name)
      if (id !== undefined && (!selected || selected.has(id))) found.push(id)
    }
    await mapLimit(
      found,
      12,
      async (id) => {
        const file = await statIndex(directory, FOLDER, noteName(id))
        notes.set(id, typeof file === 'string' ? null : { id, ...file })
      },
      signal ? { signal } : undefined,
    )
  } catch {
    signal?.throwIfAborted()
    notes.clear()
  }
  return notes
}

/** 每次删单文件前重走父目录、文件类型、独占链接和文件身份检查。 */
async function verifySegmentNote(home: string, note: SegmentNote) {
  const file = await statIndex(directoryLookup(home), FOLDER, noteName(note.id))
  return typeof file === 'object' && file.path === note.path && file.stamp === note.stamp
}

// 宿主清册可能尚未收录刚恢复的目录，也可能跳过了损坏的日志。连目录都不在才允许清理摘要。
// 外层会话目录或任意项目下有增删时，后续写入必须重新确认。
async function localSessions(home: string, signal?: AbortSignal) {
  const files = new SafeSnapshot(signal)
  const present = await hostSessionFolders(home, files)
  const trash = await files.root(home, TRASH_DIR_NAME)
  if (trash) {
    for await (const entry of files.children(trash, HOST_ENTRY_LIMIT)) {
      if (entry.name.startsWith('.')) continue
      for (const id of sessionIdCandidatesOfTrashDirName(entry.name)) present.add(bareSessionId(id).toLowerCase())
    }
  }
  await files.verify()
  return { present, verifyLocal: () => files.verify() }
}

function buildPreview(
  stamp: string,
  groupId: string,
  label: string,
  members: readonly string[],
  files: readonly SegmentNote[],
): SegmentNotesWire {
  const revision = createHash('sha256')
    .update(JSON.stringify([stamp, groupId, members, files.map((file) => [file.id, file.stamp])]))
    .digest('hex')
  return {
    groupId,
    label,
    revision,
    count: files.length,
    bytes: files.reduce((sum, file) => sum + file.size, 0),
  }
}

/** 清单路径的摘要投影：复用本次清单已解析的 DS-Bot 来源与在场事实，只补摘要计数与清理预览。 */
export async function projectSegmentNotes(
  home: string,
  all: readonly Source[],
  rows: readonly IntegrationSourceWire[],
  stamp: string,
  signal?: AbortSignal,
): Promise<void> {
  const bot = all.find((source) => source.provider === 'ds-bot' && source.status === 'ok')
  if (!bot) return
  const segments = new Map<string, { ids: string[]; members: string[] }>()
  for (const group of bot.groups)
    if (group.conversation && !group.hidden && group.segmentIds)
      segments.set(group.id, { ids: group.segmentIds, members: group.members.map((member) => member.sessionId) })
  const notes = await readSegmentNotes(
    home,
    [...segments.values()].flatMap(({ ids }) => ids),
    { signal },
  )
  if (!notes.size) return
  const source = rows.find((row) => row.id === bot.id)
  if (!source) return
  let local: Awaited<ReturnType<typeof localSessions>> | undefined
  for (const group of source.groups) {
    const thread = segments.get(group.id)
    if (!thread) continue
    // 文件名与确认版本都用 DS-Bot 原始身份。展示行可能已被其他来源改成另一代拼写。
    const { ids, members } = thread
    const files: SegmentNote[] = []
    for (const [i, id] of ids.entries()) {
      const note = notes.get(id)
      const member = group.members[i]
      if (note && member) {
        member.hasSegmentNote = true
        files.push(note)
      }
    }
    if (
      !files.length ||
      source.installation !== 'uninstalled' ||
      group.blocked !== 'empty' ||
      group.members.some((row) => row.location !== 'missing') ||
      ids.some((id) => notes.get(id) === null)
    )
      continue
    if (!local) {
      try {
        local = await localSessions(home, signal)
      } catch {
        signal?.throwIfAborted()
        return
      }
    }
    const { present } = local
    if (members.some((id) => present.has(bareSessionId(id).toLowerCase()))) continue
    group.segmentNotes = buildPreview(stamp, group.id, group.label, members, files)
  }
}

type NoteTarget = Pick<SegmentNotesWire, 'groupId'> | { readonly deleted: ReadonlySet<string> }

/** 清理按确认组定位，删除回执要求全批属于同组。两条路径最多核对一组摘要。 */
async function directSegmentNotePlan(deps: CoreDeps, target: NoteTarget): Promise<NotePlan | undefined> {
  const dsBot = await readDsBotIndex(deps.home)
  if (dsBot.status !== 'ok') return undefined
  const groups = dsBot.groups.filter((group) => group.conversation && !group.hidden && group.segmentIds)
  const group = groups.find((candidate) => {
    if ('groupId' in target) return candidate.id === target.groupId
    if (candidate.members.length < target.deleted.size) return false
    const matched = new Set(
      candidate.members.map((member) => bareSessionId(member.sessionId)).filter((id) => target.deleted.has(id)),
    )
    return matched.size === target.deleted.size
  })
  if (!group?.segmentIds) return undefined
  const profiles = await installations(deps.home)
  if (profiles.status('ds-bot') !== 'uninstalled') return undefined
  // 文件名冲突仍按全部对话判断，文件身份只读目标组。
  const ids = group.segmentIds
  const notes = await readSegmentNotes(
    deps.home,
    groups.flatMap((item) => item.segmentIds ?? []),
    { selected: new Set(ids) },
  )
  if (!notes.size || ids.some((id) => notes.get(id) === null)) return undefined
  const files = ids.flatMap((id, i) => {
    const note = notes.get(id)
    return note && group.members[i] ? [note] : []
  })
  if (!files.length) return undefined
  const members = group.members.map((member) => member.sessionId)
  const wanted = new Set(members.map(bareSessionId))
  const cache = deps.bindingCache ?? createBindingProtectionCache()
  const { stamp, ids: protectedIds, otherClaims } = await cache.read(deps, members)
  if (otherClaims === null || dsBot.stamp !== (await privacyStamp(deps.home))) return undefined
  if (
    group.members.some((member) => {
      const key = bareSessionId(member.sessionId)
      return member.role === 'shared' || protectedIds.has(key) || otherClaims.has(key)
    })
  )
    return undefined
  const [corpus, archiveIds, entries, dirIds, external] = await Promise.all([
    deps.host.listSessions().catch(() => undefined),
    deps.host.archivedSessionIds().catch(() => undefined),
    deps.ledger.raw(),
    new SafeSnapshot()
      .root(deps.home, TRASH_DIR_NAME)
      .then(() => listTrashDirSessionIds(deps.fs, deps.home))
      .catch(() => undefined),
    readExternalSessions(deps.home),
  ])
  if (!corpus?.available || !archiveIds || !dirIds || external.some((source) => source.status !== 'ok'))
    return undefined
  if (stamp !== (await integrationStamp(deps.home, profiles))) return undefined
  const records = corpus.value
  const sessions = byIdentity(records, wanted)
  const trash = byIdentity(entries, wanted)
  const copies = byIdentity(
    external.flatMap((source) => source.logs),
    wanted,
  )
  const dependent = new Set<string>()
  for (const record of records)
    if (isDependentSession(record)) {
      dependent.add(bareSessionId(record.sessionId))
      if (record.parentSessionId) dependent.add(bareSessionId(record.parentSessionId))
    }
  for (const source of external)
    for (const log of source.logs) {
      const key = bareSessionId(log.sessionId)
      if (log.dependent) dependent.add(key)
      if (log.parentId) dependent.add(bareSessionId(log.parentId))
    }
  // 与清单的 missing 行一致，归档标记可能残留，不能据其拼写判断会话在场。
  const trashDirs = new Set(dirIds.map(bareSessionId))
  // 宿主清册是否收录和会话目录是否仍在是两件事：清单残留但目录已删的 id 不算在场。
  const presentOnHost = new Map<string, boolean>()
  await mapLimit([...wanted], 12, async (key) => {
    const rows = sessions.get(key) ?? []
    let present = rows.length > 1
    if (!present)
      for (const record of rows)
        if (record.live || (await deps.fs.exists(sessionDirForId(record.projectDir, record.sessionId, deps.home)))) {
          present = true
          break
        }
    presentOnHost.set(key, present)
  })
  for (const member of group.members) {
    const key = bareSessionId(member.sessionId)
    if (presentOnHost.get(key) || dependent.has(key) || trash.has(key) || trashDirs.has(key) || copies.has(key))
      return undefined
  }
  const local = await localSessions(deps.home).catch(() => undefined)
  if (!local || members.some((id) => local.present.has(bareSessionId(id).toLowerCase()))) return undefined
  const preview = buildPreview(stamp, group.id, group.label, members, files)
  return { stamp, preview, members, files, verifyLocal: local.verifyLocal }
}

/** 仅当这批已成功删除的条目同属一段对话，且其他段确实缺席时，在回执里提示一次。
 * 读不到预览不改变会话删除结果。跨对话批量和清空后的残留仍能在「其他」逐组确认。 */
export async function remainingSegmentNotes(deps: CoreDeps, rows: readonly TrashEntry[], ids: readonly string[]) {
  if (!ids.length || !(await hasNotesDirectory(deps.home))) return
  const wanted = new Set(ids)
  const deleted = new Set(rows.filter((row) => wanted.has(row.id)).map((row) => bareSessionId(row.sessionId)))
  if (deleted.size !== wanted.size) return
  return (await directSegmentNotePlan(deps, { deleted }))?.preview
}

/** 彻底删除只附上可选预览。只有另行确认的请求能执行清理，两次操作均在分发器写队列中。 */
export async function cleanSegmentNotes(
  deps: RemovalDeps,
  target: Pick<SegmentNotesWire, 'groupId' | 'revision'>,
): Promise<SegmentNoteCleanupWire> {
  const external = await externalPresenceMonitor(deps.home)
  const plan = await directSegmentNotePlan(deps, target)
  if (!plan || plan.preview.revision !== target.revision) throw integrationChanged()
  const members = new Set(plan.members.map(bareSessionId))
  if ((await external.verify()).some((id) => members.has(bareSessionId(id)))) throw integrationChanged()
  const liveIds = plan.members.flatMap(sessionIdShapes)
  await assertNoLive(deps.host, liveIds)

  // 中途换索引、重装、会话重新出现或文件变化就停。已删文件不能回滚，回执只计实际完成的部分。
  // 已在循环前通过全量外部身份复核，逐份循环只复核外部容器目录结构变化，避免对无关外部日志做 O(N×M) lstat。
  const result = { removed: 0, freedBytes: 0 }
  for (const note of plan.files) {
    try {
      await Promise.all([
        plan.verifyLocal(),
        external.verifyContainers(),
        result.removed ? assertNoLive(deps.host, liveIds) : Promise.resolve(),
      ])
      // 等耗时的活动与目录复核结束再检查绑定，最后核对即将删除的文件，防止同名替换。
      if ((await integrationStamp(deps.home)) !== plan.stamp || !(await verifySegmentNote(deps.home, note))) break
      await deps.fs.removeFile(note.path)
      result.removed++
      result.freedBytes += note.size
    } catch {
      break
    }
  }
  return result
}
