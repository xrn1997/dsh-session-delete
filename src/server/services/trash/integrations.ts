/**
 * 外部只提供关联线索。实际可操作身份一律取自宿主语料或回收站，不以第三方提供的 id 拼路径。
 * 归档是独立的宿主标志。相同 bare id 在不同位置出现时保留冲突，不猜应当操作哪份。
 */
import { createHash } from 'node:crypto'
import { INTEGRATION_PROVIDERS } from '../../../shared/integration-catalog.js'
import {
  TRASH_DIR_NAME,
  type IntegrationsWire,
  type IntegrationRowWire,
  type IntegrationSourceWire,
} from '../../../shared/wire.js'
import {
  integrationStamp,
  installations,
  probeIntegrations,
  readIntegrations,
  type IntegrationSource,
} from '../../adapters/integrations/index.js'
import type { SessionIdentity } from '../../adapters/ports/host-port.js'
import { SafeSnapshot } from '../../adapters/ports/safe-snapshot.js'
import type { CoreDeps } from '../../deps.js'
import { bareSessionId, isDependentSession, sessionIdShapes } from '../domain/closure.js'
import { mapLimit } from '../domain/map-limit.js'
import { sessionDirForId, trashDirOf, type TrashEntry } from './entry.js'
import { hostFileStamp, type ExternalLog } from './external-log.js'
import { hostSessionFolders, probeExternalSessions, readExternalSessions } from './external-sessions.js'
import {
  byIdentity,
  belongs,
  integrationGroups,
  protectedSessions,
  type Link,
  type Group,
  type Source,
} from './integration-groups.js'
import { visibleGroups } from './groups.js'
import { HostLog, type LocatedHost, type LocatedLog } from './integration-log.js'
import { listTrashDirSessionIds } from './ledger.js'
import { projectSegmentNotes } from './segment-notes.js'

export async function detectedIntegrations(home: string) {
  const signals = await Promise.allSettled([probeIntegrations(home), probeExternalSessions(home)])
  const ids = new Set(signals.flatMap((signal) => (signal.status === 'fulfilled' ? signal.value : [])))
  return INTEGRATION_PROVIDERS.filter((id) => ids.has(id))
}

type ReportGroup = IntegrationSourceWire['groups'][number]

export interface MigrationTarget {
  readonly sessionId: string
  readonly projectDir: string
  readonly workspaceId: string | undefined
  readonly archived: boolean
  readonly fileStamp: string
  readonly copy?: ExternalLog
  readonly title?: string
}

type Preview =
  | { row: IntegrationRowWire; log: ExternalLog }
  | { row: IntegrationRowWire; indexId: string; current: () => Promise<boolean>; identity: LocatedHost }

type Location = Pick<
  IntegrationRowWire,
  'projectDir' | 'sizeBytes' | 'sessionId' | 'location' | 'archived' | 'title' | 'entryId' | 'reason'
>

interface Located {
  readonly row: Location
  readonly host?: LocatedHost
  readonly copy?: ExternalLog
}

/** 老宿主无清册接口时只按第三方索引查公开的会话头，不枚举项目目录，不用于写入准入。 */
async function indexedHosts(deps: CoreDeps, id: string) {
  const matches: SessionIdentity[] = []
  for (const sessionId of sessionIdShapes(id)) {
    const projectDir = await deps.host.projectDirOf(sessionId)
    if (projectDir !== undefined && (await deps.fs.exists(sessionDirForId(projectDir, sessionId, deps.home))))
      matches.push({ sessionId, projectDir, subagent: false })
  }
  return matches
}

async function locate(
  deps: CoreDeps,
  sessionId: string,
  archived: boolean,
  sessions: SessionIdentity[],
  trash: TrashEntry[],
  copies: readonly ExternalLog[],
  trashOnDisk: boolean,
): Promise<Located> {
  const host = sessions[0]
  const entry = trash[0]
  const base = { sessionId, archived }
  const inSessions =
    host && (host.live || (await deps.fs.exists(sessionDirForId(host.projectDir, host.sessionId, deps.home))))
  const inTrash = entry && (await deps.fs.exists(trashDirOf(entry.id, deps.home)))
  const conflict: Located = { row: { ...base, location: 'conflict' } }
  if (sessions.length > 1 || trash.length > 1 || (entry && !inTrash) || (!entry && trashOnDisk)) return conflict
  if (inTrash) {
    if (inSessions || copies.length) return conflict
    return { row: { sessionId: entry.sessionId, archived, location: 'trash', entryId: entry.id, title: entry.title } }
  }
  // 索引可明确指向宿主原件，插件目录也有同名副本。两份分开预览，写入仍按位置冲突处理。
  if (inSessions)
    return { row: { sessionId: host.sessionId, archived, location: copies.length ? 'conflict' : 'session' }, host }
  if (copies.length > 1) return conflict
  const copy = copies[0]
  if (copy) return { row: { sessionId: copy.sessionId, archived, location: 'external' }, copy }
  return { row: { ...base, location: 'missing' } }
}

/** 只有 report 可以过线。目标所在项目、工作区和索引身份仅供写前复核。 */
export async function integrationSnapshot(
  deps: CoreDeps,
  entries: readonly TrashEntry[] | undefined,
  options: { mode: 'list' | 'admission'; signal?: AbortSignal },
) {
  const { signal } = options
  signal?.throwIfAborted()
  const profiles = await installations(deps.home)
  const before = await integrationStamp(deps.home, profiles)
  const [sources, external] = await Promise.all([
    readIntegrations(deps.home, signal),
    readExternalSessions(deps.home, signal),
  ])
  const { copies, titles, all, claims, wanted } = integrationGroups(sources, external)
  signal?.throwIfAborted()
  const [corpus, archiveIds, dirIds, after] = await Promise.all([
    deps.host
      .listSessions(options.mode === 'list' ? { titleFor: (id) => wanted.has(bareSessionId(id)) } : undefined)
      .catch(() => undefined),
    deps.host.archivedSessionIds().catch(() => undefined),
    new SafeSnapshot(signal)
      .root(deps.home, TRASH_DIR_NAME)
      .then(() => listTrashDirSessionIds(deps.fs, deps.home))
      .catch(() => undefined),
    integrationStamp(deps.home),
  ])
  const incomplete =
    !corpus?.available ||
    !archiveIds ||
    !dirIds ||
    !entries ||
    all.some((source) => !source.annotationOnly && source.status !== 'ok') ||
    before !== after
  const records = corpus?.available ? corpus.value : []
  const sessions = byIdentity(records, wanted)
  const trash = byIdentity(entries ?? [], wanted)
  const independent = new Set(
    visibleGroups(entries ?? [])
      .filter(({ kids }) => !kids.length)
      .map(({ root }) => root.id),
  )
  const dependent = new Set<string>()
  for (const record of records)
    if (isDependentSession(record)) {
      dependent.add(bareSessionId(record.sessionId))
      if (record.parentSessionId) dependent.add(bareSessionId(record.parentSessionId))
    }
  const exactArchives = new Set(archiveIds)
  const archived = new Set(archiveIds?.map(bareSessionId))
  const trashDirs = new Set(dirIds?.map(bareSessionId))
  const protectedIds = protectedSessions(sources, profiles)
  for (const source of external) {
    for (const log of source.logs) {
      const key = bareSessionId(log.sessionId)
      if (profiles.status(source.id) !== 'uninstalled') protectedIds.add(key)
      if (log.dependent) dependent.add(key)
      if (log.parentId) dependent.add(bareSessionId(log.parentId))
    }
  }
  const targets = new Map<string, MigrationTarget>()
  const facts = new Map<string, Located>()
  // 宿主可能跳过损坏的日志。只有需要按原件缺席来迁移时才枚举一次项目，末段搬完后仍独立复核。
  let folders: Promise<Set<string>> | undefined
  async function localFolders() {
    const files = new SafeSnapshot(signal)
    const present = await hostSessionFolders(deps.home, files)
    await files.verify()
    return present
  }
  async function resolve(key: string, { sessionId: id, role }: Link): Promise<Located> {
    const isArchived = archived.has(key)
    const unresolved = (): Located => ({
      row: { sessionId: id, location: 'conflict', archived: isArchived, reason: 'incomplete' },
    })
    // 查询故障无法证明宿主原件缺席，禁止索引行借用同 ID 的独立副本。
    if (!corpus && role !== 'external') return unresolved()
    try {
      const candidates =
        options.mode === 'list' && corpus?.available === false && role !== 'external'
          ? await indexedHosts(deps, id)
          : (sessions.get(key) ?? [])
      const match = await locate(
        deps,
        id,
        isArchived,
        candidates,
        trash.get(key) ?? [],
        copies.get(key) ?? [],
        trashDirs.has(key),
      )
      const host = match.host
      if (
        !host &&
        !incomplete &&
        !protectedIds.has(key) &&
        (claims.has(key) || match.copy) &&
        (await (folders ??= localFolders())).has(key.toLowerCase())
      )
        return unresolved()
      if (!host || host.live) return match
      // 迁移即使有创建时间也校验日志身份，避免同一会话在确认前续写。只看详情时仍可走宿主回放。
      if (host.createdAt !== undefined && (protectedIds.has(key) || !claims.has(key))) return match
      const fileStamp = await hostFileStamp(deps.home, host.projectDir, host.sessionId, signal).catch(() => undefined)
      return fileStamp ? { ...match, host: { ...host, fileStamp } } : match
    } catch {
      return unresolved()
    }
  }

  await mapLimit(
    [...wanted],
    12,
    async ([key, link]) => {
      const location = await resolve(key, link)
      const { row: fact, host: identity, copy } = location
      if (copy && titles.has(copy)) fact.title = titles.get(copy) ?? ''
      if (copy && incomplete) fact.reason = 'incomplete'
      else if (protectedIds.has(key)) fact.reason = 'protected'
      else if (incomplete || fact.reason) fact.reason = 'incomplete'
      else if (dependent.has(key)) fact.reason = 'dependent'
      else if (identity?.live || (fact.location !== 'session' && fact.location !== 'external'))
        fact.reason = 'unavailable'
      else if (exactArchives.has(fact.sessionId) !== fact.archived) fact.reason = 'incomplete'
      else if (claims.has(key) || copy) {
        try {
          const sessionId = fact.sessionId
          const projectDir = identity?.projectDir ?? copy?.projectDir
          const fileStamp = identity?.fileStamp ?? copy?.readKey
          if (!fileStamp || !projectDir) throw Error()
          if (copy) {
            await copy.migrationDirectory(deps.home, false)
            fact.sizeBytes = copy.sizeBytes
          }
          const workspaceId = await deps.host.workspaceOf(sessionId)
          fact.projectDir = projectDir
          targets.set(sessionId, {
            sessionId,
            projectDir,
            workspaceId,
            fileStamp,
            archived: fact.archived,
            ...(copy ? { copy, title: fact.title ?? '' } : {}),
          })
        } catch {
          fact.reason = 'incomplete'
        }
      }
      facts.set(key, location)
    },
    signal ? { signal } : undefined,
  )
  signal?.throwIfAborted()
  // 按真实关联记录定位依据。行排序、分组或过滤都不影响副本的归属，预览键不参与写入版本。
  const previews: Preview[] = []
  function project(link: Link, source: Pick<IntegrationSource, 'id' | 'current'>): IntegrationRowWire {
    const match = facts.get(bareSessionId(link.sessionId))
    if (!match) throw Error('Missing integration identity')
    const { row: fact, host, copy } = match
    const row: IntegrationRowWire = {
      ...fact,
      sessionId: link.role === 'external' ? link.sessionId : fact.sessionId,
      role: link.role,
      ...(link.role === 'binding' && link.modes ? { modes: link.modes } : {}),
      ...(link.order === undefined ? {} : { order: link.order }),
      movable: false,
    }
    if (options.mode === 'list') {
      const log = link.role === 'external' ? link.log : copy
      if (log) previews.push({ row, log })
      else if (host && source.current)
        previews.push({ row, indexId: source.id, current: source.current, identity: host })
    }
    return row
  }
  // 先对话后成员。只允许缺失段和已入站段留在原处，冲突、共享或不可核实的成员使整段只读。
  function conversation(source: Source, group: Group): ReportGroup {
    const members = group.members.map((link) => project(link, source))
    const result: ReportGroup = { id: group.id, label: group.label, members }
    if (!group.conversation)
      return { ...result, blocked: members.some((row) => row.role === 'shared') ? 'shared' : 'reference' }
    if (profiles.status(source.provider) !== 'uninstalled') return { ...result, blocked: 'protected' }
    if (incomplete) return { ...result, blocked: 'incomplete' }
    const pending = []
    const trashEntryIds: string[] = []
    for (const row of members) {
      if (!belongs(source, row)) continue
      const key = bareSessionId(row.sessionId)
      if (row.reason === 'protected') return { ...result, blocked: 'protected' }
      // 同一日志若属于有索引的会话，外部目录只提供物理位置，不能成为拆段入口。
      if (row.role === 'external' && claims.has(key)) return { ...result, blocked: 'reference' }
      if (row.role === 'shared' || (claims.get(key)?.size ?? 0) > 1) return { ...result, blocked: 'shared' }
      if (row.location === 'conflict') return { ...result, blocked: 'conflict' }
      if (dependent.has(key)) return { ...result, blocked: 'dependent' }
      if (row.location === 'missing') continue
      if (row.location === 'trash') {
        if (!row.entryId || !independent.has(row.entryId)) return { ...result, blocked: 'dependent' }
        trashEntryIds.push(row.entryId)
        continue
      }
      if (facts.get(key)?.host?.live) return { ...result, blocked: 'live' }
      if (row.reason || !targets.has(row.sessionId)) return { ...result, blocked: row.reason ?? 'incomplete' }
      pending.push(row)
    }
    if (!pending.length) {
      if (trashEntryIds.length) result.trashEntryIds = trashEntryIds
      return { ...result, blocked: 'empty' }
    }
    for (const row of pending) row.movable = true
    return result
  }
  const rows: IntegrationSourceWire[] = all.map((source) => ({
    id: source.id,
    label: source.label,
    provider: source.provider,
    status: source.status,
    installation: profiles.status(source.provider),
    groups: source.groups.filter((group) => !group.hidden).map((group) => conversation(source, group)),
  }))
  // 清单展示投影在快照内一次封口：调用方拿到即完整，不再改写行对象。
  // readKey / readSource / 宿主标题只用于定位与展示；revision 只覆盖身份与归属，二者互不影响。
  const locatedLogs = new Map<string, LocatedLog>()
  for (const preview of previews) {
    const { row } = preview
    const log = 'log' in preview ? preview.log : new HostLog(preview.indexId, preview.current, preview.identity)
    if (log.sessionId !== row.sessionId) continue
    if ('identity' in preview && preview.identity.title) row.title = preview.identity.title
    row.readKey = log.readKey
    row.readSource = log.source
    locatedLogs.set(log.readKey, log)
  }
  // 摘要标记与预览同属清单展示投影；它们不参与迁移版本（移入、撤销与恢复都不读写这些文件）。
  if (options.mode === 'list') await projectSegmentNotes(deps.home, all, rows, after, signal)
  // 版本只检测过期，不是授权。服务端在写队列重新解析对话与完整成员集合。
  const revision = createHash('sha256')
    .update(
      JSON.stringify([
        after,
        [...targets].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        revisionRows(rows),
        records
          .filter((r) => wanted.has(bareSessionId(r.sessionId)))
          .map((r) => [r.sessionId, r.projectDir, r.createdAt])
          .sort(),
      ]),
    )
    .digest('hex')
  const report: IntegrationsWire = { sources: rows, revision }
  return { report, targets, stamp: after, locatedLogs }
}

/** revision 只认稳定身份与归属：清单展示字段（标题、定位键与摘要预览）不参与过期判定。 */
function revisionRows(rows: readonly IntegrationSourceWire[]) {
  return rows.map((source) => ({
    ...source,
    groups: source.groups.map((group) => {
      const sealed = { ...group }
      delete sealed.segmentNotes
      return { ...sealed, members: sealed.members.map(sealMember) }
    }),
  }))
}

function sealMember(member: IntegrationSourceWire['groups'][number]['members'][number]) {
  const sealed = { ...member }
  delete sealed.title
  delete sealed.readKey
  delete sealed.readSource
  delete sealed.hasSegmentNote
  return sealed
}
