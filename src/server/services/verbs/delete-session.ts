import {
  makeEntryId,
  sessionDirForId,
  sessionDirOf,
  sessionDirSegmentOf,
  trashDirOf,
  trashRootOf,
  type TrashEntry,
} from '../trash/entry.js'
import type { CoreDeps, DeleteSessionDeps } from '../../deps.js'
import { failureText, verbErrorText, withRollbackFailures } from '../../errors.js'
import { bareSessionId } from '../domain/closure.js'
import { mapLimit } from '../domain/map-limit.js'
import {
  attempt,
  createJournal,
  moveDirectoryWithRetry,
  moveGroup,
  rollbackJournals,
  stepUndo,
  withPresenceTail,
  type Journal,
  type JournalStep,
} from './member-move.js'
import { assertNoLive } from './live-admission.js'
import { UnrestorableLog } from '../trash/external-log.js'
import type { MigrationTarget } from '../trash/integrations.js'
import {
  checkBindings,
  confirmMigration,
  migrationFailure,
  recheckTarget,
  recheckDirectory,
  integrationChanged,
} from './integration-admission.js'
import type { PresenceCapability } from '../../adapters/ports/presence-port.js'
import type { SubagentMember } from '../../adapters/ports/host-port.js'
import { writeProgress } from './write-progress.js'
import type { ManifestBatch } from '../trash/manifest.js'
import {
  confirmedMove,
  filterChanged,
  prepareDeleteGroups,
  type FilterMoveChecks,
  type VerifiedDeleteScope,
} from './delete-groups.js'
import type { FilterMoveGuard } from '../../../shared/routes.js'
import { verbCodeOf, type ApplyOutcome } from '../../../shared/wire.js'
import {
  BATCH_RUN_CONCURRENCY,
  chainsOf,
  createSessionCarried,
  entryReceipts,
  failure,
  preAdjudicateSession,
  runWave,
  unique,
  type EntrySlot,
} from './batch-shared.js'

export interface DeleteResult {
  readonly entry: TrashEntry
  /** 这一次真的搬进回收站的成员（父 + 盘上存在的孩子）；批量层用它建同批已带走集。 */
  readonly movedSessionIds: readonly string[]
}

export interface ApplyDeleteOptions {
  readonly filterGuard?: FilterMoveGuard
  readonly verifiedScope?: VerifiedDeleteScope
}

/** 批尾撤销时交回实际搬回去的清册 id。仍留在回收站的目录必须保留其登记（模块私有）。 */
type CommitRollback = (restored: string[]) => Promise<never>

/** 模块私有的批级搬移上下文：单条 `deleteSession` 传空对象，外部不再暴露 10 格双向事务包。 */
interface MoveExecution {
  readonly kids?: readonly SubagentMember[]
  /** 键存在即表示已核对（值为 `undefined` = 已核对为缺失，不再回查宿主）；消除 `projectDirVerified` 与重复标题字段。 */
  readonly projects?: ReadonlyMap<string, string | undefined>
  readonly titles?: ReadonlyMap<string, string>
  readonly ensureTrashRoot?: () => Promise<void>
  readonly manifestBatch?: ManifestBatch
  readonly onCommitFailure?: (rollback: CommitRollback) => void
  readonly confirm?: FilterMoveChecks
  readonly deferred?: { gone: Set<string>; back: Set<string> }
}

/** 组里的一个成员（父自己也是一个成员）。 */
interface Member {
  sessionId: string
  /** 父的由宿主的项目目录面给出；孩子的由端口随记录一起交回来（同一个 `projectKey` 算法）。 */
  projectDir: string
}

/**
 * **移入回收站**（线上动作名仍是 `delete`），**按组走**：用户点掉一条父会话时宿主把 `origin:"subagent"` / `"side"` 的孩子藏了 ⇒ 那些目录既看不见也继续占字节，
 * 所以父在盘上的孩子一起搬进来，各自一行，清册用 `parentEntryId` 记归属。
 *
 * 三段，顺序承重（成员循环与整组回滚住 `verbs/member-move.ts`）：
 * ① **先点组、先验活体**（一个字节都不写）：任一成员在跑就整组拒绝，不替用户终止活体，也不留半套；
 * ② **逐个搬**：每个成员一份 `journal`（`verbs/member-move.ts`），搬不动时它自己退回已做成的步骤；
 * ③ **组级回滚**：某成员搬不动时把已搬进去的按相反顺序退回原处，失败照抛——不留"半组在回收站、半组在原地"。
 *
 * interface 只有**一个 id**：批量的性质与组语义都不在这里（`batch.ts` / `trash/groups.ts`）；
 * 结果带回这次真的搬走的整组（`movedSessionIds`）——内部数据，不靠回调借用动词的手。
 */
export function deleteSession(deps: DeleteSessionDeps): (sessionId: string) => Promise<DeleteResult> {
  return (sessionId: string) => moveOneSession(deps, sessionId, {})
}

async function moveOneSession(deps: DeleteSessionDeps, sessionId: string, exec: MoveExecution): Promise<DeleteResult> {
  const presence = deps.presence
  let kids: readonly SubagentMember[]
  if (exec.kids !== undefined) {
    kids = exec.kids
  } else {
    // 语料看不见（`available: false`）⇒ 只删父：写侧只许降级，盘上残留留给 `GET /orphans` 兜底。
    const read = await deps.host.subagentMembersOf([sessionId])
    kids = read.available ? (read.value[sessionId] ?? []) : []
  }

  const parentProjectDir = exec.projects?.has(sessionId)
    ? exec.projects.get(sessionId)
    : await deps.host.projectDirOf(sessionId)
  if (parentProjectDir === undefined) {
    throw verbErrorText(
      'not-found',
      failureText('session-missing', { id: sessionId }),
      `宿主的持久化里没有这个会话：${sessionId}`,
    )
  }

  const groupIds = [sessionId, ...kids.map((kid) => kid.sessionId)]
  await assertNoLive(deps.host, groupIds)

  const parentDir = sessionDirForId(parentProjectDir, sessionId, deps.home)
  if (!(await deps.fs.exists(parentDir))) {
    throw verbErrorText(
      'not-found',
      failureText('session-dir-missing', { path: parentDir }),
      `会话目录不存在：${parentDir}`,
    )
  }
  const parent: Member = { sessionId, projectDir: parentProjectDir }
  const members: Member[] = [parent]
  for (const kid of kids) {
    if (await deps.fs.exists(sessionDirForId(kid.projectDir, kid.sessionId, deps.home))) {
      members.push({ sessionId: kid.sessionId, projectDir: kid.projectDir })
    }
  }

  for (const member of members) exec.confirm?.admit(member.sessionId)
  const deletedAt = deps.now()
  const journals: Journal[] = []
  const onCommitFailure = exec.onCommitFailure
  const batch: MoveBatch = {
    ...(exec.ensureTrashRoot === undefined ? {} : { ensureTrashRoot: exec.ensureTrashRoot }),
    ...(exec.manifestBatch === undefined ? {} : { manifestBatch: exec.manifestBatch }),
    ...(exec.deferred === undefined ? {} : { deferred: exec.deferred }),
    hooks: ordinaryMoveHooks(deps, exec.confirm),
  }
  if (onCommitFailure !== undefined) {
    batch.onFailure = (cause) =>
      onCommitFailure((restored) => {
        batch.restored = restored
        return rollbackJournals(journals, ledgerFailure(cause))
      })
  }
  const rootEntry = await moveGroup<Member, TrashEntry>({
    journals,
    root: parent,
    followers: members.slice(1),
    move: async (member, rootResult) => {
      const parentEntryId = rootResult?.id
      const recheckIds = rootResult === undefined ? groupIds : [member.sessionId]
      const prefetchedTitle = exec.titles?.get(member.sessionId)
      const move = await memberMove(
        deps,
        presence,
        {
          member,
          deletedAt,
          recheckIds,
          ...(parentEntryId === undefined ? {} : { parentEntryId }),
          ...(prefetchedTitle === undefined ? {} : { prefetchedTitle }),
        },
        batch,
      )
      return { journal: move.journal, result: move.entry }
    },
  })
  return { entry: rootEntry, movedSessionIds: members.map((member) => member.sessionId) }
}

/** 已搬成的组目录互斥。组间沿用批量并发上限，组内仍按日志倒序撤销。 */
async function rollbackUncommitted(
  deps: DeleteSessionDeps,
  rollbacks: ReadonlyMap<number, CommitRollback>,
  slots: Map<number, EntrySlot>,
  wanted: readonly string[],
): Promise<void> {
  const groups = await mapLimit([...rollbacks], BATCH_RUN_CONCURRENCY, async ([index, rollback]) => {
    const slot = slots.get(index)
    if (slot?.kind !== 'done') return undefined
    const restored: string[] = []
    try {
      return await rollback(restored)
    } catch (error) {
      return { index, error, restored, sessionIds: slot.sessionIds }
    }
  })
  const ids = groups.flatMap((group) => group?.restored ?? [])
  const failures = ids.length === 0 ? [] : await attempt('清册行摘除失败', () => deps.ledger.removeMany(ids))
  const failedMembers = new Map<string, EntrySlot>()
  for (const group of groups) {
    if (group === undefined) continue
    const error =
      group.restored.length > 0 && failures.length > 0 ? withRollbackFailures(group.error, failures) : group.error
    const failed = { kind: 'failed', error } as const
    slots.set(group.index, failed)
    for (const id of group.sessionIds) failedMembers.set(bareSessionId(id), failed)
  }
  for (const [index, id] of wanted.entries()) {
    const failed = failedMembers.get(bareSessionId(id))
    if (failed !== undefined && slots.get(index)?.kind === 'carried') slots.set(index, failed)
  }
}

/** 批量移入回收站（批原生入口）：清册缓冲、延迟离场通告与批尾撤销全部收在本模块内部。 */
export async function applyDelete(
  deps: DeleteSessionDeps,
  ids: readonly string[],
  options: ApplyDeleteOptions = {},
): Promise<ApplyOutcome[]> {
  const { filterGuard, verifiedScope } = options
  const wanted = unique(ids)
  if (filterGuard && (filterGuard.integrationRevision !== undefined || filterGuard.integrationGroups !== undefined)) {
    try {
      return await migrateConversations(deps, wanted, filterGuard)
    } catch (error) {
      const reason = migrationFailure(error)
      return wanted.map((id) => failure(id, 'delete', reason))
    }
  }
  const { scan, prefetchedRows, ownership } = await prepareDeleteGroups(
    deps,
    wanted,
    filterGuard !== undefined,
    verifiedScope,
  )
  const confirm =
    filterGuard === undefined
      ? undefined
      : confirmedMove(wanted, filterGuard, await deps.host.workspaceSessionIds(), ownership, deps.host)
  const manifestBatch = wanted.length > 1 ? deps.ledger.beginBatch() : undefined
  const deferred = wanted.length > 1 ? { gone: new Set<string>(), back: new Set<string>() } : undefined
  let trashBareIds: Set<string> | undefined
  let trashLoadAttempt: Promise<Set<string>> | undefined
  const alreadyInTrash = async (sessionId: string): Promise<boolean> => {
    if (wanted.length <= 1) return false
    if (trashBareIds === undefined) {
      trashLoadAttempt ??= deps.ledger.raw().then((rows) => new Set(rows.map((row) => bareSessionId(row.sessionId))))
      try {
        trashBareIds = await trashLoadAttempt
      } finally {
        trashLoadAttempt = undefined
      }
    }
    return trashBareIds.has(bareSessionId(sessionId))
  }
  const table = preAdjudicateSession(wanted, scan.moved)
  const carried = createSessionCarried()
  let trashRootAttempt: Promise<void> | undefined
  const ensureTrashRoot = async (): Promise<void> => {
    if (trashRootAttempt !== undefined) return await trashRootAttempt
    const attemptDir = deps.fs.ensureDir(trashRootOf(deps.home))
    trashRootAttempt = attemptDir
    try {
      await attemptDir
    } catch (error) {
      if (trashRootAttempt === attemptDir) trashRootAttempt = undefined
      throw error
    }
  }
  // 统一批内项目目录表与标题表：存在即视为已核对（无需 `projectDirVerified` 或双份标题格）。
  const projects = new Map<string, string | undefined>()
  const titles = new Map<string, string>()
  if (prefetchedRows !== undefined) {
    for (const [id, row] of prefetchedRows) {
      projects.set(id, row.projectDir)
      titles.set(id, row.title)
    }
  }
  if (verifiedScope !== undefined) {
    for (const [id, projectDir] of verifiedScope.projects) projects.set(id, projectDir)
    for (const [id, title] of verifiedScope.titles) titles.set(id, title)
  }
  const slots = new Map<number, EntrySlot>()
  const rollbacks = new Map<number, CommitRollback>()
  const settle = async (index: number, id: string) => {
    try {
      if (carried.claim(id).verdict === 'carried') {
        slots.set(index, { kind: 'carried' })
        return
      }
      const kids = scan.kidsByParent?.get(id)
      if (confirm !== undefined && kids === undefined) throw filterChanged(id)
      const { entry, movedSessionIds } = await moveOneSession(deps, id, {
        ensureTrashRoot,
        projects,
        titles,
        ...(confirm === undefined ? {} : { confirm }),
        ...(kids === undefined ? {} : { kids }),
        ...(manifestBatch === undefined
          ? {}
          : {
              manifestBatch,
              onCommitFailure: (rollback) => rollbacks.set(index, rollback),
            }),
        ...(deferred === undefined ? {} : { deferred }),
      })
      for (const movedId of movedSessionIds) carried.take(movedId)
      slots.set(index, { kind: 'done', entry, sessionIds: movedSessionIds })
    } catch (error) {
      if (verbCodeOf(error) === 'not-found') {
        try {
          if (await alreadyInTrash(id)) {
            slots.set(index, { kind: 'carried' })
            return
          }
        } catch {
          // 清册 raw 读失败不中断同批其余条目：原 not-found 错误照常落进本条失败槽。
        }
      }
      slots.set(index, { kind: 'failed', error })
    } finally {
      writeProgress.advance()
    }
  }
  const finish = async (): Promise<void> => {
    await manifestBatch?.flush()
    if (rollbacks.size > 0) await rollbackUncommitted(deps, rollbacks, slots, wanted)
    if (deferred === undefined) return
    if (deferred.gone.size > 0) await deps.presence.announceRemovedMany(deferred.gone)
    if (deferred.back.size > 0) await deps.presence.announceRestored([...deferred.back])
  }

  const wave1 = wanted.flatMap((id, index) => (table[index]?.verdict === 'fresh' ? [{ id, index }] : []))
  try {
    await runWave(
      chainsOf(wave1, ({ id }) => (scan.raw.get(id) ?? [id]).map(bareSessionId)),
      (item) => settle(item.index, item.id),
    )
    for (const [index, id] of wanted.entries()) {
      if (table[index]?.verdict === 'carried') await settle(index, id)
    }
  } catch (error) {
    await finish().catch(() => undefined)
    throw error
  }
  await finish()
  return entryReceipts('delete', wanted, slots)
}

/**
 * 一次确认是一笔可回滚的迁移。按服务端对话顺序搬，不进入普通批处理的并发和逐条容错。
 * 每段仍是独立宿主会话，不伪造父子关系。已经入站的段保留原清册行，缺失段不创建占位文件。
 */
async function migrateConversations(deps: DeleteSessionDeps, ids: string[], guard: FilterMoveGuard) {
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
          const move = await memberMove(
            deps,
            deps.presence,
            {
              member,
              deletedAt,
              recheckIds: rootEntry ? [id] : ids,
              ...(member.copy ? { prefetchedTitle: member.title ?? '' } : {}),
            },
            {
              manifestBatch,
              deferred,
              restored,
              hooks: migrationMoveHooks(deps, member, stamp, externalDirs.get(id)),
            },
          )
          entries.push(move.entry)
          slots.set(index, { kind: 'done', entry: move.entry, sessionIds: [id] })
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

/** 一个成员的搬移现场：**每成员不同**的那几件（成员、时刻、归属、复查名单、组根预取标题）。 */
interface MemberMoveInput {
  readonly member: Member
  readonly deletedAt: number
  /** 跟随者的父条目 id；组根缺席。 */
  readonly parentEntryId?: string
  /** 这一拍要复查的活体名单（组根是整组、跟随者是自己）。 */
  readonly recheckIds: readonly string[]
  /** 组根才有：批级预取的标题，省一次宿主日志读。 */
  readonly prefetchedTitle?: string
}

/** 成员搬移的策略接缝：普通移入（含维护筛选）与第三方迁移各给一份窄适配，消除 `memberMove` 内的模式分叉。 */
interface MemberMoveHooks {
  readonly sourceDir?: string
  readonly trackPersistence: boolean
  readonly afterRead: (
    sessionId: string,
    workspaceId: string | undefined,
    wasArchived: boolean,
    recheckIds: readonly string[],
  ) => Promise<void>
  readonly beforeRename: (
    recheckIds: readonly string[],
    from: string,
    to: string,
  ) => Promise<(() => Promise<void>) | undefined>
  readonly onMoved?: () => void
}

function ordinaryMoveHooks(deps: CoreDeps, confirm?: FilterMoveChecks): MemberMoveHooks {
  return {
    trackPersistence: true,
    async afterRead(sessionId, workspaceId, _wasArchived, recheckIds) {
      await checkBindings(deps, recheckIds, 'ordinary-move')
      if (confirm !== undefined) await confirm.recheck(sessionId, workspaceId)
    },
    async beforeRename(recheckIds) {
      await checkBindings(deps, recheckIds, 'ordinary-move')
      return undefined
    },
  }
}

function migrationMoveHooks(
  deps: CoreDeps,
  target: MigrationTarget,
  expectedStamp: string,
  externalDir: string | undefined,
): MemberMoveHooks {
  return {
    ...(externalDir === undefined ? {} : { sourceDir: externalDir }),
    trackPersistence: externalDir === undefined,
    async afterRead(_sessionId, workspaceId, wasArchived, recheckIds) {
      const stamp = await checkBindings(deps, recheckIds)
      if (stamp !== expectedStamp) throw integrationChanged()
      await recheckTarget(deps, target, workspaceId, wasArchived)
    },
    async beforeRename(recheckIds, from, to) {
      const stamp = await checkBindings(deps, recheckIds)
      if (stamp !== expectedStamp) throw integrationChanged()
      return await recheckDirectory(deps, target, from, to)
    },
    onMoved: () => writeProgress.advance(),
  }
}

/** 批级共享现场：**一次批只建一次**的那几件（根目录闸、清册缓冲、待通告名单与策略钩子）。 */
interface MoveBatch extends Pick<MoveExecution, 'ensureTrashRoot' | 'manifestBatch' | 'deferred'> {
  readonly hooks: MemberMoveHooks
  onFailure?: (cause: unknown) => void
  restored?: string[]
}

function ledgerFailure(error: unknown) {
  return verbErrorText(
    'io',
    failureText('ledger-failed', { cause: String(error) }),
    `登记回收站条目失败：${String(error)}`,
    error,
  )
}

/**
 * 一个成员的步骤（顺序承重）：读现场 → 摘账本 → 搬目录 → 写清册行；搬完由 `memberGone` 关掉活体（session + agent）。
 * **移入回收站不碰归档**——回收站与归档是两套状态，归档只在用户自己归档过时保留。
 *
 * **已知窗口**：摘账本之后、`memberGone` 之前活体短暂无主；这是 ADR-0008 去掉归档后的已知代价。`memberGone` 不能提前到
 * 文件/清册写成功之前，否则一次失败回滚会留下"文件在、agent 已关"的半个世界。
 *
 * 每一步的反向动作都是"把这件写退回原样"；清册行是最后一件写，失败时 journal 把目录搬回去、账本挂回去；
 * 它的反向动作带闸：**回收站目录还没搬回来就不摘那一行**，留着行至少元数据还在。
 */
async function memberMove(
  deps: CoreDeps,
  presence: PresenceCapability,
  input: MemberMoveInput,
  batch: MoveBatch,
): Promise<{ entry: TrashEntry; journal: Journal }> {
  const { member, deletedAt, parentEntryId, recheckIds, prefetchedTitle } = input
  const { ensureTrashRoot, manifestBatch, deferred, hooks } = batch
  const { sessionId, projectDir } = member
  const workspaceId = await deps.host.workspaceOf(sessionId)
  // 编码只做一次：目录与条目 id 用的是同一段（宿主目录名），不会一边编码一边不编码。
  const sessionDirName = sessionDirSegmentOf(sessionId)
  const sessionDir = hooks.sourceDir ?? sessionDirOf(projectDir, sessionDirName, deps.home)
  const wasArchived = await deps.host.isArchived(sessionId)
  const entryId = makeEntryId(deletedAt, sessionDirName)
  const trashDir = trashDirOf(entryId, deps.home)

  // 标题与字节要靠第一步读回来；条目对象先建好，那一步就地补上（`ledger.add` 是最后一件写）。
  const entry: TrashEntry = {
    id: entryId,
    sessionId,
    projectDir,
    workspaceId: workspaceId ?? '',
    wasArchived,
    deletedAt,
    title: '',
    sizeBytes: 0,
    ...(parentEntryId === undefined ? {} : { parentEntryId }),
  }
  /** 目录真的搬进回收站了吗——决定那一步的反向动作有没有东西可退。 */
  let moved = false
  let checkReturn: (() => Promise<void>) | undefined

  const steps: JournalStep[] = [
    {
      key: 'read',
      label: '读取会话现场失败',
      run: async () => {
        // 步骤 tick（只加观测，下同）：量现场。
        writeProgress.step('measuring')
        entry.title = prefetchedTitle ?? (await deps.host.titleOf(sessionId))
        entry.sizeBytes = await deps.fs.sizeOfDir(sessionDir)
        // 第一笔写之前的复查（计划期与首笔写前双准入）：查完到搬目录之间可能被 resume 起来；
        // 这里不通过就整组回滚，不替用户终止活体。
        await hooks.afterRead(sessionId, workspaceId, wasArchived, recheckIds)
        await assertNoLive(deps.host, recheckIds)
      },
    },
    ...(workspaceId === undefined
      ? []
      : [
          {
            key: 'workspace' as const,
            label: '摘账本失败',
            run: async () => {
              // 摘账本是「元数据写」，码归 ledger。
              writeProgress.step('ledger')
              await deps.host.detach(sessionId, workspaceId)
            },
            undo: async () =>
              moved
                ? { restored: false, failures: [] }
                : await stepUndo('账本挂回失败', () => deps.host.attach(sessionId, workspaceId, 'if-unassigned')),
          },
        ]),
    {
      // 目录与清册行合成一步：**行必须在目录搬进回收站之后写**（否则中间那段"行在、目录还在 sessions/"会被对账
      // 当幽灵行摘掉，之后目录搬进来就成了点不开的孤儿目录）。反向动作两件且有先后：**先搬回目录、再摘行**——
      // 搬不回去就留着行，元数据还在；目录一次都没搬动过时没有可退的（那时清册行也还没写）。
      key: 'dir',
      label: '移动会话目录失败',
      undoOnFailure: true,
      run: async () => {
        writeProgress.step('moving')
        await (ensureTrashRoot === undefined ? deps.fs.ensureDir(trashRootOf(deps.home)) : ensureTrashRoot())
        await moveDirectoryWithRetry(
          async (from, to) => {
            // 摘工作区、建目录和每次等待占用解除后，重新核对绑定与活动，再搬目录。
            checkReturn = await hooks.beforeRename(recheckIds, from, to)
            await assertNoLive(deps.host, recheckIds)
            await deps.fs.rename(from, to)
          },
          sessionDir,
          trashDir,
        )
        moved = true
        if (hooks.trackPersistence) presence.recordPersistenceChange(sessionId, 'remove')
        try {
          // 同一步里两格是两个动作点：搬完目录后写清册行前回到 ledger。
          writeProgress.step('ledger')
          // 批内走缓冲：一次 `/apply` 的清册写收成一段一次原子写；单条仍走整条 add。
          if (manifestBatch === undefined) await deps.ledger.add(entry)
          else await manifestBatch.add(entry, batch.onFailure)
        } catch (error) {
          // 这一句的措辞承重（既有上屏原文），所以在这里就地给动词码，不走 journal 的默认折法
          throw ledgerFailure(error)
        }
      },
      undo: async () => {
        if (!moved) return { restored: true, failures: [] }
        const directory = await stepUndo('目录搬回失败', () =>
          moveDirectoryWithRetry(
            async (from, to) => {
              if (checkReturn) await checkReturn()
              await deps.fs.rename(from, to)
            },
            trashDir,
            sessionDir,
          ),
        )
        const failures: string[] = [...directory.failures]
        if (directory.restored) {
          moved = false
          if (hooks.trackPersistence) presence.recordPersistenceChange(sessionId, 'restore')
          // 批尾提交失败：全部分块都已结算，把真正搬回的 id 交还批量层合并摘行。
          if (batch.restored !== undefined) {
            batch.restored.push(entry.id)
            return directory
          }
          // 缓冲里还没落盘的行丢掉就等于没写过；落过盘的（或单条）才是一次真实摘除。
          failures.push(
            ...(await attempt('清册行摘除失败', () =>
              manifestBatch === undefined ? deps.ledger.remove(entry.id) : manifestBatch.discard(entry.id),
            )),
          )
        } else {
          // 目录仍在回收站，尽力以单条行保存原归属，避免下次对账只凭日志重建。
          // 组内提前回滚时本行可能还在缓冲。批尾去重会先删旧行，不能让它重写补记。
          await manifestBatch?.discard(entry.id, 'pending-only')
          failures.push(...(await attempt('清册行补记失败', () => deps.ledger.add(entry))))
        }
        // 键是 `dir`：目录回来就算归位；清册行是附属写，失败只进 failures（客户端仍要收到 added）。
        return { restored: directory.restored, failures }
      },
    },
  ]

  const journal = createJournal(steps)
  // 只有正常完成才发 finishing。异常时按回滚后的实际目录位置决定是否仍需摘活体。
  const observed: Journal = {
    async run() {
      try {
        await journal.run()
      } catch (error) {
        // 单条登记和搬回都失败时，正常在场尾不会运行，目录却已经留在回收站。
        if (moved) await presence.memberGone(sessionId)
        throw error
      }
      writeProgress.step('finishing')
      hooks.onMoved?.()
    },
    undo: () => journal.undo(),
  }
  return {
    entry,
    journal: withPresenceTail(presence, observed, {
      sessionId,
      // 搬完之后才把「离开可见面」补上：摘活体与如实通告都不抛，且只在完全搬成之后有意义。
      // 批量搬移把通告攒到批尾一次发：宿主客户端每收一条 removed 就整表重建一次。
      onDone: deferred === undefined ? 'leave' : 'leave-deferred',
      ...(deferred === undefined ? {} : { goneSink: deferred.gone, backSink: deferred.back }),
      // 组根可能出现在宿主侧栏：有工作区的、未分组的、归档视图里的都算。只有随父一起搬走的
      // 子会话在宿主侧栏里恒被隐藏，批尾可以不逐条发 removed。
      announceVisible: parentEntryId === undefined,
      /** 组级回滚按目录与账本的实际结果通告归位，撤销尚未发出的离场通告。 */
      onUndone: (undo) => ({
        kind: 'return',
        diskBack: undo.restored('dir'),
        workspaceBack: workspaceId === undefined ? true : undo.restored('workspace'),
      }),
    }),
  }
}
