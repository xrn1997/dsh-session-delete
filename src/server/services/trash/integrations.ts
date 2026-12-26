/**
 * 外部只提供关联线索。实际可操作身份一律取自宿主语料或回收站，不以第三方提供的 id 拼路径。
 * 归档是独立的宿主标志。相同 bare id 在不同位置出现时保留冲突，不猜应当操作哪份。
 */
import { createHash } from 'node:crypto'
import { INTEGRATION_PROVIDERS } from '../../../shared/integration-catalog.js'
import type { IntegrationsWire, IntegrationRowWire } from '../../../shared/wire.js'
import {
  integrationStamp,
  probeIntegrations,
  readIntegrations,
  type IntegrationMember,
  type IntegrationSource,
} from '../../adapters/integrations/index.js'
import type { SessionIdentity } from '../../adapters/ports/host-port.js'
import type { CoreDeps } from '../../deps.js'
import { bareSessionId, isDependentSession, sessionIdShapes } from '../domain/closure.js'
import { mapLimit } from '../domain/map-limit.js'
import { sessionDirForId, trashDirOf, type TrashEntry } from './entry.js'
import { hostFileStamp, type ExternalLog } from './external-log.js'
import { probeExternalSessions, readExternalSessions } from './external-sessions.js'
import { listTrashDirSessionIds } from './ledger.js'

export async function detectedIntegrations(home: string) {
  const signals = await Promise.allSettled([probeIntegrations(home), probeExternalSessions(home)])
  const ids = new Set(signals.flatMap((signal) => (signal.status === 'fulfilled' ? signal.value : [])))
  return INTEGRATION_PROVIDERS.filter((id) => ids.has(id))
}

export function protectedSessions(sources: IntegrationSource[]): Set<string> {
  const ids = new Set<string>()
  for (const source of sources)
    for (const group of source.groups)
      for (const member of group.members) {
        if (member.role === 'current' || member.role === 'shared' || member.role === 'binding')
          ids.add(bareSessionId(member.sessionId))
      }
  return ids
}

function byIdentity<T extends { sessionId: string }>(items: readonly T[], wanted?: Pick<ReadonlySet<string>, 'has'>) {
  const rows = new Map<string, T[]>()
  for (const item of items) {
    const id = bareSessionId(item.sessionId)
    if (wanted && !wanted.has(id)) continue
    const group = rows.get(id)
    if (group) group.push(item)
    else rows.set(id, [item])
  }
  return rows
}

type Link = IntegrationMember | { sessionId: string; role: 'external'; log: ExternalLog; order?: number }
export interface LocatedHost extends SessionIdentity {
  readonly fileStamp?: string
}
type Preview =
  | { row: IntegrationRowWire; log: ExternalLog }
  | { row: IntegrationRowWire; indexId: string; current: () => Promise<boolean>; identity: LocatedHost }

function externalMembers(logs: readonly ExternalLog[]): Link[] {
  let ordinal = 0
  return logs.map((log, i) => {
    const { sessionId } = log
    ordinal = logs[i - 1]?.sessionId === sessionId ? ordinal + 1 : 1
    const numbered = ordinal > 1 || logs[i + 1]?.sessionId === sessionId
    return { sessionId, role: 'external', log, ...(numbered ? { order: ordinal } : {}) }
  })
}

type Location = Pick<IntegrationRowWire, 'sessionId' | 'location' | 'archived' | 'title' | 'entryId' | 'reason'>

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
  const before = await integrationStamp(deps.home)
  const [sources, external] = await Promise.all([
    readIntegrations(deps.home, signal),
    readExternalSessions(deps.home, signal),
  ])
  const copies = byIdentity(external.flatMap((source) => source.logs))
  const all = [
    ...sources,
    ...external.map(({ id, label, status, logs }) => ({
      id,
      provider: id,
      label,
      status,
      groups: [
        {
          id,
          label,
          members: externalMembers(logs),
        },
      ],
    })),
  ]
  const history = new Set<string>()
  const wanted = new Map<string, Link>()
  for (const source of all)
    for (const group of source.groups)
      for (const member of group.members) {
        const key = bareSessionId(member.sessionId)
        if (!wanted.has(key) || member.role !== 'external') wanted.set(key, member)
        if (member.role === 'history') history.add(key)
      }
  signal?.throwIfAborted()
  const [corpus, archiveIds, dirIds, after] = await Promise.all([
    deps.host
      .listSessions(options.mode === 'list' ? { titleFor: (id) => wanted.has(bareSessionId(id)) } : undefined)
      .catch(() => undefined),
    deps.host.archivedSessionIds().catch(() => undefined),
    listTrashDirSessionIds(deps.fs, deps.home).catch(() => undefined),
    integrationStamp(deps.home),
  ])
  const incomplete =
    !corpus?.available ||
    !archiveIds ||
    !dirIds ||
    !entries ||
    all.some((source) => source.status !== 'ok') ||
    before !== after
  const records = corpus?.available ? corpus.value : []
  const sessions = byIdentity(records, wanted)
  const trash = byIdentity(entries ?? [], wanted)
  const dependent = new Set<string>()
  for (const record of records)
    if (isDependentSession(record)) {
      dependent.add(bareSessionId(record.sessionId))
      if (record.parentSessionId) dependent.add(bareSessionId(record.parentSessionId))
    }
  const exactArchives = new Set(archiveIds)
  const archived = new Set(archiveIds?.map(bareSessionId))
  const trashDirs = new Set(dirIds?.map(bareSessionId))
  const protectedIds = protectedSessions(sources)
  const targets = new Map<
    string,
    { projectDir: string; workspaceId: string | undefined; fileStamp: string | undefined }
  >()
  const facts = new Map<string, Located>()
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
      if (!host || host.live || host.createdAt !== undefined || (options.mode === 'admission' && !history.has(key)))
        return match
      // 无创建时间时用同一份文件身份定位正文、核对移入版本。取不到仍可由宿主回放。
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
      const { row: fact, host: identity } = location
      if (protectedIds.has(key)) fact.reason = 'protected'
      else if (incomplete || fact.reason) fact.reason = 'incomplete'
      else if (dependent.has(key)) fact.reason = 'dependent'
      else if (fact.location !== 'session' || identity?.live || !exactArchives.has(fact.sessionId))
        fact.reason = 'unavailable'
      else if (history.has(key) && identity?.createdAt === undefined && !identity?.fileStamp) fact.reason = 'incomplete'
      if (!fact.reason && identity && history.has(key)) {
        try {
          targets.set(fact.sessionId, {
            projectDir: identity.projectDir,
            workspaceId: await deps.host.workspaceOf(fact.sessionId),
            fileStamp: identity.fileStamp,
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
      ...(link.order === undefined ? {} : { order: link.order }),
      movable: link.role === 'history' && targets.has(fact.sessionId),
    }
    if (options.mode === 'list') {
      const log = link.role === 'external' ? link.log : copy
      if (log) previews.push({ row, log })
      else if (host && source.current)
        previews.push({ row, indexId: source.id, current: source.current, identity: host })
    }
    return row
  }
  const rows = all.map((source) => ({
    id: source.id,
    label: source.label,
    provider: source.provider,
    status: source.status,
    groups: source.groups.map((group) => ({ ...group, members: group.members.map((link) => project(link, source)) })),
  }))
  // 只用于检测预览过期，不作为授权。服务端还会逐个核对勾选的宿主 id。
  const revision = createHash('sha256')
    .update(
      JSON.stringify([
        [...targets].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        rows,
        records
          .filter((r) => wanted.has(bareSessionId(r.sessionId)))
          .map((r) => [r.sessionId, r.projectDir, r.createdAt])
          .sort(),
      ]),
    )
    .digest('hex')
  const report: IntegrationsWire = { sources: rows, revision }
  return { report, targets, stamp: after, previews }
}
