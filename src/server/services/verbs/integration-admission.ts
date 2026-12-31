/** 只缓存已验证的保护 id。每笔写前重取文件身份，切段或解绑不依赖浏览器刷新。 */
import { FAILURE_TEXT_DETAILS_KEY, isFailureText } from '../../../shared/failure-text.js'
import type { FilterMoveGuard } from '../../../shared/routes.js'
import { TRASH_DIR_NAME } from '../../../shared/wire.js'
import {
  bindingSources,
  integrationStamp,
  installations,
  type Installations,
} from '../../adapters/integrations/index.js'
import type { BindingProtection, CoreDeps } from '../../deps.js'
import { failureText, toRemoteFailure, verbErrorText, withRollbackFailures } from '../../errors.js'
import { bareSessionId, isDependentSession, sessionIdShapes } from '../domain/closure.js'
import { sessionDirForId, sessionIdCandidatesOfTrashDirName, trashRootOf, type TrashEntry } from '../trash/entry.js'
import { dirname } from 'node:path'
import { SafeSnapshot, statOrAbsent, UnsupportedExternalLayout } from '../../adapters/ports/safe-snapshot.js'
import { assertNoLive } from '../trash/live-admission.js'
import { hostFileStamp } from '../trash/external-log.js'
import { hostSessionFolders, readExternalSessions } from '../trash/external-sessions.js'
import { belongs, protectedSessions } from '../trash/integration-groups.js'
import { integrationSnapshot, type MigrationTarget } from '../trash/integrations.js'

export function integrationChanged() {
  return verbErrorText('io', failureText('integration-stale'), '会话来源已变化，请刷新其他会话列表')
}

/** 文件系统错误常含两个绝对路径。只返回准入理由或出错步骤，不把外部目录和底层异常交给浏览器。 */
export function migrationFailure(error: unknown) {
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

interface Protection {
  home: string
  stamp: string
  reading: Promise<Omit<BindingProtection, 'stamp'> | null>
}
const snapshots = new WeakMap<CoreDeps['host'], Protection>()
/** 同批并发写组只合并在飞的指纹探测，落定后立即清除，后续写组仍重新 lstat。 */
const inflightStamps = new Map<string, Promise<{ profiles: Installations; stamp: string }>>()

function probeStamp(home: string): Promise<{ profiles: Installations; stamp: string }> {
  const existing = inflightStamps.get(home)
  if (existing !== undefined) return existing
  const pending = (async () => {
    const profiles = await installations(home)
    const stamp = await integrationStamp(home, profiles)
    return { profiles, stamp }
  })().finally(() => {
    if (inflightStamps.get(home) === pending) inflightStamps.delete(home)
  })
  inflightStamps.set(home, pending)
  return pending
}

/** 并发写组只合并同一文件身份的解析；解析失败、换代或读不完整均不缓存。 */
async function loadProtected(deps: CoreDeps, stamp: string, profiles: Installations, wanted?: ReadonlySet<string>) {
  const ids = new Set<string>()
  const whole = new Set<string>()
  let incomplete = false
  for await (const source of bindingSources(deps.home)) {
    if (source.status !== 'ok' && profiles.status(source.provider) !== 'uninstalled') incomplete = true
    // 卸载解除绑定保护后，普通菜单、批量和 Agent 入口仍不得拆分一个已知对话。
    if (profiles.status(source.provider) === 'uninstalled') {
      for (const group of source.groups) {
        // 共享引用会撤销整段迁移资格，但仍不能绕道普通入口拆走未共享的部分。
        if (!group.conversation && !group.segmentIds?.length) continue
        // DS-Bot 的继承来源只有共享引用，没有本线程的段号。
        const owned = group.members.filter((member) =>
          group.segmentIds?.length ? member.order !== undefined : belongs(source, member),
        )
        if (owned.length < 2 && !group.segmentIds?.length) continue
        for (const member of owned) {
          const id = bareSessionId(member.sessionId)
          if (!wanted || wanted.has(id)) whole.add(id)
        }
      }
    }
    for (const id of protectedSessions([source], profiles)) {
      if (!wanted || wanted.has(id)) ids.add(id)
    }
    // 超过缓存容量只记录需按目标重查，绝不复用截断的保护集。
    if (!wanted && ids.size + whole.size > 25_000) return null
  }
  if (stamp !== (await integrationStamp(deps.home))) throw integrationChanged()
  if (incomplete && snapshots.get(deps.host)?.stamp === stamp) snapshots.delete(deps.host)
  return { ids, whole, incomplete }
}

async function readProtectionFromDisk(deps: CoreDeps, ids: readonly string[]): Promise<BindingProtection> {
  // 另一组可能在本组摘工作区或重试前就开始读索引。等它读完（忽略其瞬态失败以免传染），只合并从本次复核之后开始的探测。
  await inflightStamps.get(deps.home)?.catch(() => undefined)
  const { profiles, stamp } = await probeStamp(deps.home)
  let state = snapshots.get(deps.host)
  if (!state || state.stamp !== stamp || state.home !== deps.home) {
    const reading = loadProtected(deps, stamp, profiles)
    state = { home: deps.home, stamp, reading }
    snapshots.set(deps.host, state)
    void reading.catch(() => {
      if (snapshots.get(deps.host)?.reading === reading) snapshots.delete(deps.host)
    })
  }
  const protection =
    (await state.reading) ?? (await loadProtected(deps, stamp, profiles, new Set(ids.map(bareSessionId))))
  if (!protection) throw integrationChanged()
  return { ...protection, stamp }
}

export async function checkBindings(
  deps: CoreDeps,
  ids: readonly string[],
  operation?: 'ordinary-move',
): Promise<string> {
  if (!ids.length) return ''
  const protection = await (deps.readBindingProtection?.(deps.home, ids) ?? readProtectionFromDisk(deps, ids))
  for (const id of ids)
    if (protection.ids.has(bareSessionId(id))) {
      throw verbErrorText('live', failureText('integration-protected', { id }), `第三方插件仍在使用该会话：${id}`)
    }
  // 已命中的绑定优先给出具体原因。其余目标在仍可能运行的插件索引损坏时也不能当作无关联。
  if (protection.incomplete)
    throw verbErrorText('io', failureText('integration-unavailable'), '无法核实第三方插件的会话绑定，请检查来源')
  if (operation === 'ordinary-move' && ids.some((id) => protection.whole.has(bareSessionId(id))))
    throw verbErrorText('live', failureText('integration-whole'), '这条会话属于多段对话，请到「其他」确认整段迁移')
  return protection.stamp
}

/** 只认服务端从整段对话重算的集合。不接收旧版按行提交、缺段、夹带、替代写法或跨组重复。 */
export async function confirmMigration(deps: CoreDeps, ids: readonly string[], guard: FilterMoveGuard) {
  const groups = new Set(guard.integrationGroups)
  const selected = new Set(ids)
  const owned = new Set(guard.ownedIds)
  if (
    !guard.integrationRevision ||
    !groups.size ||
    groups.size !== guard.integrationGroups?.length ||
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

// rename 会改变目录时间和父目录内容。回滚时认原目录及两端父目录的设备与文件编号，另拒绝链接和同名占位。
async function directoryId(path: string) {
  const stat = await statOrAbsent(path)
  if (!stat || !stat.isDirectory()) throw new UnsupportedExternalLayout()
  return [stat.dev, stat.ino].join('/')
}

async function migrationReturnCheck(source: string, destination: string) {
  const parent = dirname(source)
  const trash = dirname(destination)
  const [original, container, bin] = await Promise.all([directoryId(source), directoryId(parent), directoryId(trash)])
  return async () => {
    if (
      (await directoryId(trash)) !== bin ||
      (await directoryId(destination)) !== original ||
      (await directoryId(parent)) !== container ||
      (await statOrAbsent(source))
    )
      throw new UnsupportedExternalLayout()
  }
}

/** 摘工作区与目录移动之间还有异步调用，提交 rename 前同时复查两端。 */
export async function recheckDirectory(deps: CoreDeps, target: MigrationTarget, from: string, to: string) {
  const { sessionId, projectDir, copy, fileStamp } = target
  try {
    const checkReturn = await migrationReturnCheck(from, to)
    if (!(await new SafeSnapshot().root(deps.home, TRASH_DIR_NAME)) || (await statOrAbsent(to))) throw new Error()
    if (
      copy
        ? (await copy.migrationDirectory(deps.home, false)) !== from
        : (await hostFileStamp(deps.home, projectDir, sessionId)) !== fileStamp
    )
      throw new Error()
    return checkReturn
  } catch {
    throw integrationChanged()
  }
}

export async function recheckTarget(
  deps: CoreDeps,
  target: MigrationTarget,
  workspaceId: string | undefined,
  archived: boolean,
) {
  const { sessionId, projectDir, fileStamp } = target
  if (target.copy) {
    if (
      workspaceId !== target.workspaceId ||
      archived !== target.archived ||
      (await deps.host.projectDirOf(sessionId)) !== undefined ||
      (await deps.host.workspaceOf(sessionId)) !== workspaceId
    )
      throw integrationChanged()
    return
  }
  if (
    target.workspaceId !== workspaceId ||
    target.archived !== archived ||
    (await deps.host.projectDirOf(sessionId)) !== projectDir ||
    (await deps.host.workspaceOf(sessionId)) !== workspaceId ||
    (await hostFileStamp(deps.home, projectDir, sessionId).catch(() => undefined)) !== fileStamp
  )
    throw integrationChanged()
}
