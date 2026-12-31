import {
  parseEntryId,
  restoreTargetDir,
  sessionDirOf,
  trashDirOf,
  undoRevision,
  type TrashEntry,
} from '../trash/entry.js'
import { createShrinkingView, type GroupClaim } from '../trash/groups.js'
import { isWorkspaceMissingError, type HostIdentityPort } from '../../adapters/ports/host-port.js'
import type { CoreDeps } from '../../deps.js'
import { failureText, trashEmpty, verbErrorText } from '../../errors.js'
import { mapLimit } from '../domain/map-limit.js'
import {
  createJournal,
  moveDirectoryWithRetry,
  moveGroup,
  rollbackJournals,
  stepUndo,
  withPresenceTail,
  type Journal,
  type JournalStep,
  type StepUndo,
} from './member-move.js'
import type { PresenceCapability } from '../../adapters/ports/presence-port.js'
import { writeProgress } from './write-progress.js'
import { checkBindings } from './integration-admission.js'
import type { ManifestBatch } from '../trash/manifest.js'
import { SERIAL_CHAIN_KEY } from './delete-groups.js'
import { BATCH_RUN_CONCURRENCY, chainsOf, entryReceipts, runWave, unique, type EntrySlot } from './batch-shared.js'
import type { ApplyOutcome } from '../../../shared/wire.js'

interface RestoreCommitHooks {
  readonly onCommitFailure: (rollback: () => Promise<never>) => void
  readonly onPrepared: (rollback: (cause: unknown) => Promise<never>) => void
}

function ledgerRemoveFailure(error: unknown) {
  return verbErrorText(
    'io',
    failureText('ledger-failed', { cause: String(error) }),
    `摘回收站条目失败：${String(error)}`,
    error,
  )
}

/**
 * 恢复：把移入回收站那次按原路退回，并按组走。预检整组（不写盘）：回收站目录与原项目目录必须在，账本缺席不算硬失败（归「未分组」）。
 * 逐个恢复：文件先回来 → 挂账本 →（旧条目）取消归档 → 摘清册行；中途失败由 journal 回滚当前成员，已恢复的兄弟按相反顺序退回。
 * 通告归批量层。
 */
export function restoreSession(deps: CoreDeps, manifestBatch?: ManifestBatch, commitHooks?: RestoreCommitHooks) {
  const presence = deps.presence
  return async function restoreSession(
    entryId: string,
    /** 这一组（只读）：批量层由 `batch.ts` 的 `claim` 交出，直调者按 `groups.ts` 的 `groupOf` 自己算。
     *  ghost 父（父行已摘、只剩孩子）的组只有孩子、不含 `entryId`，这里照旧报 `trash-empty`；动词**不收缩**它。 */
    group: readonly TrashEntry[],
  ): Promise<TrashEntry> {
    const [root, ...followers] = group
    const target = group.find((e) => e.id === entryId)
    if (root === undefined || target === undefined) {
      throw trashEmpty(entryId)
    }

    for (const entry of group) {
      const trashDir = trashDirOf(entry.id, deps.home)
      if (!(await deps.fs.exists(trashDir))) {
        throw verbErrorText(
          'trash-empty',
          failureText('trash-dir-missing', { path: trashDir }),
          `回收站条目已不在磁盘上：${trashDir}`,
        )
      }
      const projectRoot = sessionDirOf(entry.projectDir, '', deps.home).replace(/\/$/, '')
      if (!(await deps.fs.exists(`${deps.home}/sessions`)) || !(await deps.fs.exists(projectRoot))) {
        throw verbErrorText(
          'project-missing',
          failureText('project-missing', { path: projectRoot }),
          `原项目目录已不存在：${projectRoot}`,
        )
      }
    }

    const groupIds = group.map((entry) => entry.sessionId)
    const journals: Journal[] = []
    const rollback = (cause: unknown): Promise<never> => rollbackJournals(journals, ledgerRemoveFailure(cause))
    const onRemoveFailure =
      commitHooks === undefined ? undefined : (cause: unknown) => commitHooks.onCommitFailure(() => rollback(cause))
    // 相反顺序退回去；某一步退不干净时**不能**让原错误独走——客户端只看 code 会以为已经回到回收站，
    // 实际那个成员半在 `sessions/` 半在回收站里，通告还会骗它把那一行删掉。`root` 只是**操作顺序上的根**
    // （ghost / 降级组里可能仍记着 `parentEntryId`）；组语义仍归 `trash/groups.ts`。
    await moveGroup<TrashEntry, undefined>({
      journals,
      root,
      followers,
      move: async (entry) => {
        const move = await memberRestore(
          deps,
          presence,
          entry,
          entry === root ? groupIds : [entry.sessionId],
          manifestBatch,
          onRemoveFailure,
        )
        // 恢复不产出结果：根与跟随者都交回 `undefined`，没有按位置约定的占位结果。
        return { journal: move.journal, result: undefined }
      },
    })
    commitHooks?.onPrepared(rollback)
    return target
  }
}

/**
 * 这一次恢复**到底挂不挂账本**：交出能挂的 `workspaceId`，挂不了就 `undefined`。两种缺席是同一件事：空串 = 移入回收站时就没有账目；
 * 非空但账本里已没它 = 宿主的「删除工作区」只删注册、保留目录与日志，那些会话本来就在「未分组」下。
 * 判据**只有这一处**（`memberRestore` 与 `GET /list` 共用），两处各问一遍就会有一天一个说、一个不挂。
 */
export async function attachableWorkspaceId(
  host: Pick<HostIdentityPort, 'workspaceExists'>,
  entry: TrashEntry,
): Promise<string | undefined> {
  if (entry.workspaceId === '') return undefined
  return (await host.workspaceExists(entry.workspaceId)) ? entry.workspaceId : undefined
}

/** 这一条记着的工作区**是不是已经没了**（区别于移入回收站时就没有账目的空串）——清单行据此决定说不说那句
 *  「原工作区已不存在，恢复后归入未分组」。由 {@link attachableWorkspaceId} 派生，不另起判据（否则会一个说、一个不挂）。 */
export async function isWorkspaceMissing(
  host: Pick<HostIdentityPort, 'workspaceExists'>,
  entry: TrashEntry,
): Promise<boolean> {
  return entry.workspaceId !== '' && (await attachableWorkspaceId(host, entry)) === undefined
}

/** 挂回工作区（失效工作区按未分组收，真实故障照抛）：正常恢复与崩溃对账共用同一失效判据；返回是否真挂上。 */
async function attachWorkspaceIfAvailable(
  host: Pick<HostIdentityPort, 'workspaceExists' | 'attach'>,
  sessionId: string,
  workspaceId: string,
  when?: 'if-unassigned',
): Promise<boolean> {
  try {
    if (when === undefined) await host.attach(sessionId, workspaceId)
    else await host.attach(sessionId, workspaceId, when)
    return true
  } catch (error) {
    // 账本在这次恢复的同时被删掉了：按未分组收，与正常恢复同口径。
    if (!isWorkspaceMissingError(error) || (await host.workspaceExists(workspaceId))) throw error
    return false
  }
}

/** 中断恢复的目录已回 sessions/，用户可能已重新归档或分配工作区。对账只能补挂缺失的归属。 */
export async function completeInterruptedRestore(
  host: Pick<HostIdentityPort, 'workspaceExists' | 'attach'>,
  presence: Pick<PresenceCapability, 'recordPersistenceChange'>,
  entry: TrashEntry,
): Promise<void> {
  // 对账已确认目录在 sessions/，即使本次补挂工作区失败，宿主也应复查这条会话。
  presence.recordPersistenceChange(entry.sessionId, 'restore')
  const workspaceId = await attachableWorkspaceId(host, entry)
  if (workspaceId !== undefined) {
    await attachWorkspaceIfAvailable(host, entry.sessionId, workspaceId, 'if-unassigned')
  }
}

/**
 * 一个成员的恢复步骤：放回目录 → 挂账本 →（旧条目）取消归档 → 摘清册行。
 * 挂账本时若工作区刚被删除，按未分组收、不回滚；其他失败照抛，不能伪装成未分组。
 */
async function memberRestore(
  deps: CoreDeps,
  presence: PresenceCapability,
  entry: TrashEntry,
  recheckIds: readonly string[],
  manifestBatch?: ManifestBatch,
  onRemoveFailure?: (error: unknown) => void,
): Promise<{ journal: Journal }> {
  const trashDir = trashDirOf(entry.id, deps.home)
  const sessionDir = restoreTargetDir(entry, deps.home)

  const workspaceId = await attachableWorkspaceId(deps.host, entry)
  // 仅在目录还在回收站时判断旧版移入留下的归档位。
  const legacyArchived = !entry.wasArchived && (await deps.host.isArchived(entry.sessionId))
  /** 真挂上了账本才记下那个 id——回滚里"摘账本"那一步只对挂过的成员存在。 */
  let attached = false

  const steps: JournalStep[] = [
    // ① 文件先回来
    {
      key: 'dir',
      label: '放回会话目录失败',
      run: async () => {
        // 步骤 tick（只加观测，下同）：搬回目录。
        writeProgress.step('moving')
        // 读取工作区、归档态或等待目录占用解除时，其他 profile 都可能重新绑定会话。
        await moveDirectoryWithRetry(
          async (from, to) => {
            await checkBindings(deps, recheckIds)
            await deps.fs.rename(from, to)
          },
          trashDir,
          sessionDir,
        )
        presence.recordPersistenceChange(entry.sessionId, 'restore')
      },
      undo: () =>
        stepUndo('目录退回回收站失败', async () => {
          await moveDirectoryWithRetry(deps.fs.rename, sessionDir, trashDir)
          presence.recordPersistenceChange(entry.sessionId, 'remove')
        }),
    },
    // ② 再挂账本（`workspaceId` 缺席 = 没有账本可挂）
    ...(workspaceId === undefined
      ? []
      : [
          {
            key: 'workspace' as const,
            label: '挂回账本失败',
            run: async () => {
              // 挂账本 / 取消归档 / 摘清册行都是「元数据写」，同归 ledger（码不给既有事实造第二个名字）。
              writeProgress.step('ledger')
              attached = await attachWorkspaceIfAvailable(deps.host, entry.sessionId, workspaceId)
            },
            undo: async () => {
              if (!attached) return { restored: true, failures: [] }
              return stepUndo('摘账本失败', () => deps.host.detach(entry.sessionId, workspaceId))
            },
          },
        ]),
    // ③ 旧条目迁移：只有 legacyArchived 为真才动归档集；用户删前自己归档的保持归档态。
    //    undoOnFailure：取消归档可能半做完，失败时也要把会话藏回去。
    ...(!legacyArchived
      ? []
      : [
          {
            key: 'archive' as const,
            label: '取消归档失败',
            undoOnFailure: true,
            run: async () => {
              writeProgress.step('ledger')
              await deps.host.unarchive(entry.sessionId)
            },
            // 重新归档只认会话：归档是 registry 全局的，与工作区账目无关，这里不传 workspaceId。
            undo: () => stepUndo('重新归档失败', () => deps.host.archive(entry.sessionId)),
          },
        ]),
    // ④ 摘清册行是最后一件写；它失败时 journal 把前几步退回去，否则会留下一条**恢复不了也清不掉的幽灵行**（目录已回 `sessions/`，行还挂着）。
    {
      key: 'manifest',
      label: '摘回收站条目失败',
      run: async () => {
        writeProgress.step('ledger')
        // 批量恢复共用一份批缓冲：N 条摘要落盘一次，不再每条重写所在 chunk（O(N²)）。
        if (manifestBatch === undefined) await deps.ledger.remove(entry.id)
        else await manifestBatch.remove(entry.id, onRemoveFailure)
      },
      undo: async (): Promise<StepUndo> => {
        // 批内摘除还没落盘 ⇒ 撤回缓冲即可；已落盘（或单条路径）⇒ 把行写回域里。
        if (manifestBatch !== undefined && manifestBatch.cancelRemove(entry.id)) return { restored: true, failures: [] }
        return stepUndo('清册行写回失败', () => deps.ledger.add(entry))
      },
    },
  ]

  const journal = createJournal(steps)
  return {
    journal: withPresenceTail(presence, journal, {
      sessionId: entry.sessionId,
      // run 不动在场：恢复的「回到可见面」由批量层一次 `announceRestored(ids)` 发起；组级回滚时目录真的退回回收站了才发 removed。
      onUndone: (undo) => ({ kind: 'leave', backInTrash: undo.restored('dir') }),
    }),
  }
}

/** 批量恢复落盘失败时，将尚未提交的组按各自 journal 逆序退回回收站，避免目录回到 sessions/ 却残留幽灵清册行。 */
async function rollbackUncommittedRestores(
  rollbacks: ReadonlyMap<number, () => Promise<never>>,
  groupEntryIds: ReadonlyMap<number, readonly string[]>,
  slots: Map<number, EntrySlot>,
  wanted: readonly string[],
): Promise<void> {
  const failedEntryIds = new Map<string, EntrySlot>()
  await mapLimit([...rollbacks], BATCH_RUN_CONCURRENCY, async ([index, rollback]) => {
    const slot = slots.get(index)
    if (slot?.kind !== 'done') return
    try {
      await rollback()
    } catch (error) {
      const failed: EntrySlot = { kind: 'failed', error }
      slots.set(index, failed)
      for (const entryId of groupEntryIds.get(index) ?? []) failedEntryIds.set(entryId, failed)
    }
  })
  for (const [index, id] of wanted.entries()) {
    const failed = failedEntryIds.get(id)
    if (failed !== undefined && slots.get(index)?.kind === 'carried') slots.set(index, failed)
  }
}

/** 批量恢复：整批只读一次清册，收缩视图与批内清册缓冲收在本模块内部。 */
export async function applyRestore(
  deps: CoreDeps,
  ids: readonly string[],
  undoRevisions?: ReadonlyMap<string, string>,
  rows?: readonly TrashEntry[],
): Promise<ApplyOutcome[]> {
  const wanted = unique(ids)
  const carried = createShrinkingView(rows ?? (await deps.ledger.list('write')))
  const table = carried.claimAll(wanted)
  const committedEntryIds = new Set<string>()
  const manifestBatch =
    wanted.length > 1
      ? deps.ledger.beginBatch({
          onCommittedRemoves(removed) {
            for (const id of removed) committedEntryIds.add(id)
          },
        })
      : undefined
  const slots = new Map<number, EntrySlot>()
  const rollbacks = new Map<number, () => Promise<never>>()
  const pendingRollbacks = new Map<number, (cause: unknown) => Promise<never>>()
  const groupEntryIds = new Map<number, readonly string[]>()
  const flushBatch = async (): Promise<void> => {
    if (manifestBatch === undefined) return
    const drainCommitted = (): void => {
      for (const id of manifestBatch.takeCommittedRemoves()) committedEntryIds.add(id)
    }
    // 中途水位落盘已失败的组：先撤掉同组其余成员留在缓冲里的待删项，避免批尾误删并广播离场后再回滚写回。
    for (const index of rollbacks.keys()) {
      for (const entryId of groupEntryIds.get(index) ?? []) manifestBatch.cancelRemove(entryId)
    }
    try {
      await manifestBatch.flush()
    } catch (error) {
      drainCommitted()
      for (const [index, rollback] of pendingRollbacks) {
        const entryIds = groupEntryIds.get(index) ?? []
        if (entryIds.some((entryId) => !committedEntryIds.has(entryId)) && !rollbacks.has(index)) {
          rollbacks.set(index, () => rollback(error))
        }
      }
    }
    drainCommitted()
    if (rollbacks.size > 0) await rollbackUncommittedRestores(rollbacks, groupEntryIds, slots, wanted)
  }
  const settle = async (index: number, id: string, claim: GroupClaim) => {
    try {
      if (claim.verdict === 'carried') {
        slots.set(index, { kind: 'carried' })
        return
      }
      const group = claim.verdict === 'fresh' ? claim.group : []
      if (undoRevisions && (group[0]?.id !== id || undoRevision(group) !== undoRevisions.get(id))) {
        throw verbErrorText('not-found', failureText('undo-changed'), '此次移入的条目已变化，请前往回收站核对')
      }
      const run = restoreSession(
        deps,
        manifestBatch,
        manifestBatch === undefined
          ? undefined
          : {
              onCommitFailure: (rollback) => {
                if (!rollbacks.has(index)) rollbacks.set(index, rollback)
              },
              onPrepared: (rollback) => {
                pendingRollbacks.set(index, rollback)
              },
            },
      )
      const entry = await run(id, group)
      const entryIds = group.map((row) => row.id)
      groupEntryIds.set(index, entryIds)
      carried.takeRows(entryIds)
      slots.set(index, { kind: 'done', entry, group })
    } catch (error) {
      slots.set(index, { kind: 'failed', error })
    } finally {
      writeProgress.advance()
    }
  }
  for (const [index, id] of wanted.entries()) {
    const claim = table[index]
    if (claim?.verdict === 'absent') await settle(index, id, claim)
  }
  const wave1 = wanted.flatMap((id, index) => {
    const claim = table[index]
    return claim?.verdict === 'fresh' ? [{ id, index, claim }] : []
  })
  try {
    await runWave(
      chainsOf(wave1, ({ claim }) => {
        try {
          return claim.group.map((row) => parseEntryId(row.id).sessionDirName)
        } catch {
          return [SERIAL_CHAIN_KEY]
        }
      }),
      (item) => settle(item.index, item.id, item.claim),
    )
    for (const [index, id] of wanted.entries()) {
      const claim = table[index]
      if (claim?.verdict === 'carried') await settle(index, id, carried.claim(id))
    }
  } catch (error) {
    await flushBatch().catch(() => undefined)
    throw error
  }
  await flushBatch()
  const restored: string[] = []
  for (const [index] of wanted.entries()) {
    const slot = slots.get(index)
    if (slot?.kind === 'done') for (const row of slot.group) restored.push(row.sessionId)
  }
  if (restored.length > 0) {
    writeProgress.step('finishing')
    await deps.presence.announceRestored(restored)
  }
  return entryReceipts('restore', wanted, slots)
}
