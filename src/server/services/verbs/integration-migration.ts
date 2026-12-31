/**
 * 第三方对话的整段迁移：核对服务端重算的确认范围、整组搬入回收站、末段移走后复核在场事实。
 * 与普通移入解耦：只共用单条目搬入原语与清册回执形状；守卫由共享契约判别为整段迁移。
 */
import type { IntegrationMoveGuard } from '../../../shared/routes.js'
import { FAILURE_TEXT_DETAILS_KEY, isFailureText } from '../../../shared/failure-text.js'
import { TRASH_DIR_NAME, type ApplyOutcome } from '../../../shared/wire.js'
import { SafeSnapshot } from '../../adapters/ports/safe-snapshot.js'
import type { CoreDeps, DeleteSessionDeps } from '../../deps.js'
import { failureText, toRemoteFailure, verbErrorText, withRollbackFailures } from '../../errors.js'
import { bareSessionId, isDependentSession, sessionIdShapes } from '../domain/closure.js'
import { sessionDirForId, sessionIdCandidatesOfTrashDirName, trashRootOf, type TrashEntry } from '../trash/entry.js'
import { UnrestorableLog } from '../trash/external-log.js'
import { hostSessionFolders, readExternalSessions } from '../trash/external-sessions.js'
import { belongs } from '../trash/integration-groups.js'
import { integrationChanged } from '../trash/integration-changed.js'
import { integrationSnapshot, type MigrationTarget } from '../trash/integrations.js'
import { assertNoLive } from '../trash/live-admission.js'
import { entryReceipts, failure, type EntrySlot } from './batch-shared.js'
import { prepareDeleteGroups } from './delete-groups.js'
import { checkBindings } from './integration-admission.js'
import { attempt, ledgerFailure, moveEntryToTrash, moveGroup, rollbackJournals, type Journal } from './member-move.js'

/** 文件系统错误常含两个绝对路径。只返回准入理由或出错步骤，不把外部目录和底层异常交给浏览器。 */
function migrationFailure(error: unknown) {
  const { details } = toRemoteFailure(error)
  const text = details?.[FAILURE_TEXT_DETAILS_KEY]
  const rollback = details?.rollbackFailures
  const failed = verbErrorText('io', failureText('integration-move'), '迁移失败，请检查目录权限和磁盘空间')
  if (Array.isArray(rollback) && rollback.length) {
    const stages = rollback.map((reason: unknown) =>
      typeof reason === 'string' && reason.includes('：') ? reason.slice(0, reason.indexOf('：')) : '会话还原失败',
    )
    return withRollbackFailures(failed, stages)
  }
  if (
    isFailureText(text) &&
    [
      'integration-stale',
      'integration-protected',
      'integration-unavailable',
      'integration-unreadable',
      'session-running',
    ].includes(text.code)
  )
    return error
  return failed
}

/** 只认服务端从整段对话重算的集合。不接收旧版按行提交、缺段、夹带、替代写法或跨组重复。 */
async function confirmMigration(deps: CoreDeps, ids: readonly string[], guard: IntegrationMoveGuard) {
  const groups = new Set(guard.integrationGroups)
  const selected = new Set(ids)
  const owned = new Set(guard.ownedIds)
  if (
    !groups.size ||
    groups.size !== guard.integrationGroups.length ||
    guard.extraIds.length ||
    owned.size !== guard.ownedIds.length ||
    owned.size !== selected.size ||
    ids.some((id) => !owned.has(id))
  )
    throw integrationChanged()
  const { report, stamp, targets } = await integrationSnapshot(deps, await deps.ledger.raw(), { mode: 'admission' })
  if (report.revision !== guard.integrationRevision) throw integrationChanged()
  const plan: MigrationTarget[] = []
  const expected = new Map<string, string | undefined>()
  const members: string[] = []
  for (const source of report.sources) {
    for (const group of source.groups) {
      if (!groups.delete(group.id)) continue
      if (source.installation !== 'uninstalled' || group.blocked) throw integrationChanged()
      for (const row of group.members) {
        if (belongs(source, row)) {
          expected.set(bareSessionId(row.sessionId), row.entryId)
          members.push(...sessionIdShapes(row.sessionId))
        }
        if (!row.movable) continue
        const target = targets.get(row.sessionId)
        if (!target || !selected.delete(row.sessionId)) throw integrationChanged()
        plan.push(target)
      }
    }
  }
  if (selected.size || groups.size || !plan.length) throw integrationChanged()
  await assertNoLive(deps.host, members)
  return {
    plan,
    stamp,
    verify: async (entries: readonly TrashEntry[]) => {
      for (const entry of entries) expected.set(bareSessionId(entry.sessionId), entry.id)
      await assertNoLive(deps.host, members)
      await verifyLocations(deps, expected)
      if ((await checkBindings(deps, ids)) !== stamp) throw integrationChanged()
    },
  }
}

/** 末段移走后检查整组，包括原来缺失和已入站的段。新出现的原件、副本或依赖不能被静默漏掉。 */
async function verifyLocations(deps: CoreDeps, expected: ReadonlyMap<string, string | undefined>) {
  const files = new SafeSnapshot()
  if (!(await files.root(deps.home, TRASH_DIR_NAME))) throw integrationChanged()
  const [sessions, external, dirs, folders] = await Promise.all([
    deps.host.listSessions(),
    readExternalSessions(deps.home),
    deps.fs.listDirs(trashRootOf(deps.home)),
    hostSessionFolders(deps.home, files),
  ])
  for (const id of expected.keys()) if (folders.has(id.toLowerCase())) throw integrationChanged()
  await files.verify()
  if (!sessions.available) throw integrationChanged()
  for (const record of sessions.value) {
    if (isDependentSession(record) && record.parentSessionId && expected.has(bareSessionId(record.parentSessionId)))
      throw integrationChanged()
    if (
      expected.has(bareSessionId(record.sessionId)) &&
      (record.live || (await deps.fs.exists(sessionDirForId(record.projectDir, record.sessionId, deps.home))))
    )
      throw integrationChanged()
  }
  for (const source of external) {
    if (source.status !== 'ok') throw integrationChanged()
    for (const log of source.logs) {
      if (expected.has(bareSessionId(log.sessionId)) || (log.parentId && expected.has(bareSessionId(log.parentId))))
        throw integrationChanged()
    }
  }
  const present = new Set(dirs)
  for (const id of expected.values()) if (id && !present.has(id)) throw integrationChanged()
  for (const dir of dirs)
    for (const id of sessionIdCandidatesOfTrashDirName(dir)) {
      const key = bareSessionId(id)
      if (expected.has(key) && expected.get(key) !== dir) throw integrationChanged()
    }
}

/**
 * 一次确认是一笔可回滚的迁移。按服务端对话顺序搬，不进入普通批处理的并发和逐条容错。
 * 每段仍是独立宿主会话，不伪造父子关系。已经入站的段保留原清册行，缺失段不创建占位文件。
 */
async function migrateConversations(deps: DeleteSessionDeps, ids: string[], guard: IntegrationMoveGuard) {
  const { plan, stamp, verify } = await confirmMigration(deps, ids, guard)
  const entries: TrashEntry[] = []
  const [root, ...followers] = plan
  if (!root) throw integrationChanged()
  const { scan, prefetchedRows } = await prepareDeleteGroups(deps, ids, true)
  for (const target of plan) {
    const { sessionId, projectDir } = target
    const cached = prefetchedRows?.get(sessionId)
    if (scan.kidsByParent?.get(sessionId)?.length !== 0 || (cached && cached.projectDir !== projectDir))
      throw integrationChanged()
  }
  await assertNoLive(deps.host, ids)
  // 外部正文逐本完整校验。只收可原样恢复的目录，不复制、改写或带入附属文件。
  const externalDirs = new Map<string, string>()
  for (const member of plan) {
    if (member.copy) {
      try {
        externalDirs.set(member.sessionId, await member.copy.migrationDirectory(deps.home, true))
      } catch (error) {
        if (error instanceof UnrestorableLog)
          throw verbErrorText('io', failureText('integration-unreadable'), '外部日志不符合宿主的回放格式')
        throw integrationChanged()
      }
    }
  }
  const journals: Journal[] = []
  const slots = new Map<number, EntrySlot>()
  const positions = new Map(ids.map((id, i) => [id, i]))
  const deferred = { gone: new Set<string>(), back: new Set<string>() }
  const restored: string[] = []
  const manifestBatch = deps.ledger.beginBatch()
  const deletedAt = deps.now()
  try {
    try {
      await moveGroup<MigrationTarget, TrashEntry>({
        journals,
        root,
        followers,
        move: async (member, rootEntry) => {
          const id = member.sessionId
          const index = positions.get(id)
          if (index === undefined) throw integrationChanged()
          const recheckIds = rootEntry ? [id] : ids
          const externalDir = externalDirs.get(id)
          const move = await moveEntryToTrash(
            deps,
            deps.presence,
            {
              kind: 'migration',
              member,
              deletedAt,
              recheckIds,
              stamp,
              ...(externalDir === undefined ? {} : { sourceDir: externalDir }),
            },
            { manifestBatch, deferred, restored },
          )
          entries.push(move.entry)
          slots.set(index, { kind: 'done', entry: move.entry, group: [move.entry] })
          return { result: move.entry, journal: move.journal }
        },
      })
      try {
        await verify(entries)
        await manifestBatch.flush().catch((error: unknown) => {
          throw ledgerFailure(error)
        })
      } catch (error) {
        return await rollbackJournals(journals, error)
      }
      return entryReceipts('delete', ids, slots)
    } catch (error) {
      if (restored.length > 0) {
        const failures = await attempt('清册行摘除失败', () => manifestBatch.discardMany(restored))
        if (failures.length > 0) throw withRollbackFailures(error, failures)
      }
      throw error
    }
  } finally {
    if (deferred.gone.size) await deps.presence.announceRemovedMany(deferred.gone)
    if (deferred.back.size) await deps.presence.announceRestored([...deferred.back])
  }
}

/** 整段迁移的入口：失败统一映射为逐条失败回执，不把目录与底层异常交给浏览器。 */
export async function applyIntegrationMigration(
  deps: DeleteSessionDeps,
  ids: readonly string[],
  guard: IntegrationMoveGuard,
): Promise<ApplyOutcome[]> {
  try {
    return await migrateConversations(deps, [...ids], guard)
  } catch (error) {
    const reason = migrationFailure(error)
    return ids.map((id) => failure(id, 'delete', reason))
  }
}
