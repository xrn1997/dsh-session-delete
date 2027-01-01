/**
 * 永久删除的**执行器**：按计划动盘、回执读数。准入在执行首笔写前再查一次；附件清理归 `trash/attachment-removal.ts`。
 */
import { trashRemovalOrder } from './removal-order.js'
import { removalCopies, type ReadRemovalCopies } from './removal-copies.js'
import { PendingRemoval } from '../../adapters/ports/removal-residue.js'
import type { DeletionLock } from '../../adapters/ports/host-port.js'
import type { RemovalDeps } from '../../deps.js'
import { isSessionDeleteCodeError, verbCodeOf } from '../../../shared/wire.js'
import { dropDeletedSessionsCache } from '../trash/projection-cache.js'
import { bareSessionId } from '../domain/closure.js'
import {
  attachFailureText,
  failureText,
  verbError,
  verbErrorText,
  rollbackReason,
  toRemoteFailure,
  withRollbackFailures,
} from '../../errors.js'
import { assertNoLive } from '../trash/live-admission.js'
import { checkBindings } from './integration-admission.js'
import { prepareTrashRoot } from './member-move.js'
import { writeProgress } from './write-progress.js'
import {
  checkRemovalDir,
  checkRemovalDirs,
  purgeChanged,
  strandedGuard,
  targetSession,
  type PlannedTrashRow,
  type RemovalPlan,
  type RemovalTarget,
} from './removal-plan.js'

/** 一次永久删除的成功回执：已移出条数与完成物理清理的目录字节（purge 与 orphan-clean 共用这一形状）。
 *  附件读数不在这里——那是批级尾的读数，由批驱动合成进逐条回执。 */
export interface RemovalStats {
  readonly removed: number
  readonly freedBytes: number
}

/** 永久删除已落地的会话：清掉宿主置顶记录。失败只留 warning，不把已完成的删除翻成失败（同投影缓存收尾）。 */
async function forgetDeletedPin(deps: Pick<RemovalDeps, 'host'>, sessionId: string): Promise<void> {
  try {
    await deps.host.unpin(sessionId)
  } catch (error) {
    console.warn(`[dsh-session-delete] 清理会话置顶失败（${sessionId} 已删除）`, error)
  }
}

/** 目录一经删除就不可撤销。保留原错误与补偿信息，清册提交成败不改变磁盘读数。 */
export function removalFailure(error: unknown, stats: RemovalStats, failedSessionId?: string) {
  if (!stats.removed) return error
  const cause = toRemoteFailure(error)
  return verbError(verbCodeOf(error) ?? 'io', cause.message, error, {
    ...cause.details,
    ...stats,
    ...(failedSessionId === undefined ? {} : { failedSessionId }),
  })
}

function fail(label: string, error: unknown): never {
  if (isSessionDeleteCodeError(error)) throw error
  throw verbErrorText(
    'io',
    failureText('operation-failed', { cause: String(error) }),
    `${label}：${String(error)}`,
    error,
  )
}

/** 批驱动通过此回调执行已确认的计划，目录删除由 executeRemoval 负责。 */
export type RemovalExecutor = (plan: RemovalPlan) => Promise<RemovalStats>
type Recheck = (plan: RemovalPlan) => Promise<void>

export interface RemovalExecuteOptions {
  readonly copies?: ReadRemovalCopies
  /** 清空按回收站行报告进度。批量操作按请求 id 计数，由调用方报告。 */
  readonly onRowDone?: () => void
  /** 批量驱动把盘上后代的复核并进同一轮调度；不传时按单组现建。 */
  readonly recheck?: Recheck
  /** 已移出原位的条目即从批内视图摘除，部分失败也不能重复认领。 */
  readonly onTrashRemoved?: (id: string) => void
  /** 每成功删掉一个盘上成员目录时通知调用方（批内共享后代据此去重）。 */
  readonly onMemberRemoved?: (dir: string) => void
}

/** 只删除回收站目录且未触及宿主时，允许外部清单不完整，须保留宿主状态和缓存。
 *  一旦按旧清单摘了账本或归档，再发现来源变化就停下回挂。 */
async function checkSources(deps: RemovalDeps, plan: RemovalPlan, phase: 'initial' | 'writing', recheck?: Recheck) {
  if (plan.kind === 'orphan') await plan.recheck()
  else if (plan.members.length) await (recheck ?? strandedGuard(deps))(plan)
  await checkBindings(deps, plan.unarchive)
  const verified = !plan.externalCopies || (await plan.externalCopies.current())
  if (!verified && (phase !== 'initial' || plan.kind === 'orphan' || plan.members.length)) {
    throw verbErrorText('io', failureText('integration-unavailable'), '无法核实外部会话的关联子会话')
  }
  return verified
}

/** 目录按实际删除计量，会话按最后一份目录结算。清册失败时用同一份记录补收尾。 */
function removalProgress(
  deps: RemovalDeps,
  plan: RemovalPlan,
  retained: (id: string) => boolean,
  copies: ReadRemovalCopies,
) {
  const stats = { removed: 0, freedBytes: 0 }
  const remaining = new Map<string, Set<RemovalTarget>>()
  for (const row of [...plan.trash, ...plan.members]) {
    if (row.identity === undefined) continue
    const id = targetSession(row)
    const dirs = remaining.get(id)
    if (dirs) dirs.add(row)
    else remaining.set(id, new Set([row]))
  }
  const deleted = new Set<string>()
  const record = (row: RemovalTarget, freed = true) => {
    const id = targetSession(row)
    stats.removed++
    if (freed) stats.freedBytes += row.bytes
    deleted.add(id)
    const dirs = remaining.get(id)
    dirs?.delete(row)
    if (!dirs?.size) remaining.delete(id)
  }
  const finished = new Set<string>()
  const finish = async () => {
    if (!deleted.size) return
    const cache: string[] = []
    try {
      const snapshot = await copies()
      if (plan.externalCopies && !(await plan.externalCopies.current())) return
      for (const id of deleted) {
        if (finished.has(id) || remaining.has(id) || retained(id) || snapshot.present(id)) continue
        try {
          if ((await deps.presence.evictOnly(id)) === 'unknown' || snapshot.present(id)) continue
        } catch (error) {
          console.warn(`[dsh-session-delete] 清理会话在场失败（${id} 已删除）`, error)
          continue
        }
        finished.add(id)
        await forgetDeletedPin(deps, id)
        cache.push(id)
      }
    } catch (error) {
      console.warn('[dsh-session-delete] 删除后无法复核副本，保留关联状态', error)
    } finally {
      if (cache.length) {
        writeProgress.step('finishing')
        try {
          await deps.host.announceDeleted(cache)
        } catch (error) {
          console.warn('[dsh-session-delete] 永久删除通告失败', error)
        }
        await dropDeletedSessionsCache(deps, cache)
      }
    }
  }
  return {
    record,
    finish,
    stats,
    deleted: (id: string) => deleted.has(id),
    remaining: (id: string) => remaining.get(id) ?? [],
    failure: (error: unknown, id?: string) => removalFailure(error, stats, id),
  }
}

/**
 * 首笔写前核实整组，逐目录删除前再查活体和目录身份（ADR-0027）。
 * 先摘归档和账本，再按后代优先顺序删除。失败只给仍在原处的会话回挂，且不覆盖新归属
 * （ADR-0040、ADR-0077）。失败回执按实际删掉的目录结算。
 */
export async function executeRemoval(
  deps: RemovalDeps,
  plan: RemovalPlan,
  options?: RemovalExecuteOptions,
): Promise<RemovalStats> {
  // 只锁仍位于 sessions 的成员。全部成功后才准写，任意一步失败均释放此前取得的锁。
  const locks: DeletionLock[] = []
  try {
    if (plan.members.length) {
      await checkRemovalDirs(deps, plan)
      await assertNoLive(deps.host, plan.unarchive)
      for (const member of plan.members) {
        try {
          const lock = await deps.host.reserveDeletion(member.sessionId, member.dir)
          if (lock) locks.push(lock)
        } catch (error) {
          fail('无法取得会话写锁', error)
        }
      }
    }
    return await executeReserved(deps, plan, options)
  } finally {
    for (const lock of locks.reverse()) {
      try {
        await lock.release()
      } catch (error) {
        console.warn('[dsh-session-delete] 释放会话写锁失败', error)
      }
    }
  }
}

async function executeReserved(
  deps: RemovalDeps,
  plan: RemovalPlan,
  options?: RemovalExecuteOptions,
): Promise<RemovalStats> {
  // 归档预读、第三方绑定与活体复查都属于首笔写前的检查。
  writeProgress.step('checking')
  const presence = deps.presence
  let currentId: string | undefined

  /** 归档实况预读 / 退归档集 / 摘账本这一步的失败形状：purge 折成带标签的 `io`；orphan-clean 原样抛。 */
  const step = async (label: string, run: () => Promise<void>): Promise<void> => {
    if (plan.kind === 'orphan') {
      await run()
      return
    }
    try {
      await run()
    } catch (error) {
      fail(label, error)
    }
  }

  // 回滚以删除前的真实归档状态为准，清册里的 wasArchived 可能已经过时。
  const archivedBefore = new Set<string>()
  for (const sessionId of plan.unarchive) {
    await step('读取归档状态失败', async () => {
      if (await deps.host.isArchived(sessionId)) archivedBefore.add(sessionId)
    })
  }
  const trashOrder = await trashRemovalOrder(deps, plan.trash)
  const verified = await checkSources(deps, plan, 'initial', options?.recheck)
  const copies = options?.copies ?? (() => removalCopies(deps))
  const keep = (await copies()).retained(plan)
  const retained = (id: string) =>
    keep.has(bareSessionId(id)) || !verified || (plan.externalCopies?.ids.has(bareSessionId(id)) ?? false)
  await checkRemovalDirs(deps, plan)
  // 扫描索引时会话仍可能恢复活动，活体复查必须放在这些异步读取之后。
  await assertNoLive(deps.host, plan.unarchive)
  /** 走到过 `unarchive` 这一步的 id（含失败那一条）：失败时按它回滚。 */
  const unarchived: string[] = []
  const progress = removalProgress(deps, plan, retained, copies)
  const beforeRemove = async (row: RemovalTarget) => {
    await assertNoLive(deps.host, [targetSession(row)])
    await checkRemovalDir(deps, plan, row)
  }
  // 清册仍分块落盘。整组停下后统一复核副本，避免父目录尚未处理时提前清掉孩子的状态。
  const ledgerBatch = plan.trash.length > 1 ? deps.ledger.beginBatch() : undefined
  const commit = async (row?: PlannedTrashRow) => {
    try {
      if (row) {
        await (ledgerBatch ?? deps.ledger).remove(row.entry.id)
      } else {
        await ledgerBatch?.flush()
      }
    } catch (error) {
      if (isSessionDeleteCodeError(error)) throw error
      throw verbErrorText(
        'io',
        failureText('ledger-failed', { cause: String(error) }),
        `摘除回收站条目失败：${String(error)}`,
        error,
      )
    }
  }
  /** 走到过 `detach` 这一步的成员（含失败那一条）：失败时按它补回工作区归属。 */
  const detaching: { sessionId: string; dir: string; identity: string; workspaceId: string }[] = []
  try {
    if (plan.kind === 'orphan' && plan.members.length) await prepareTrashRoot(deps)
    // 归档集与账本在**任何删除之前**退掉：失败时目录还在，重试还能清；也不会留下"会话没了、归档集还挂着"的幽灵 id。
    for (const sessionId of plan.unarchive) {
      if (retained(sessionId)) continue
      unarchived.push(sessionId)
      // 归档摘除属于删除准备，与删目录同码（不单设码）。
      writeProgress.step('deleting')
      await step('取消归档失败', () => deps.host.unarchive(sessionId))
    }
    for (const member of plan.members) {
      const { sessionId, dir, workspaceId } = member
      await step('摘账本失败', async () => {
        const current = await deps.host.workspaceOf(sessionId)
        // 执行时已经无归属：用户解绑或工作区已删。
        // 没有可摘的，也不需要回滚；不把 undefined 当成「工作区已变更」。
        if (current === undefined) return
        // 有归属但与计划不一致：用户重新归组（含计划时未归属、执行前被挂上）。不拿旧归属摘错，响亮失败等重试。
        if (workspaceId === undefined || current !== workspaceId) {
          throw attachFailureText(
            new Error(`会话工作区已变更，请重试：${sessionId}`),
            failureText('workspace-changed', { id: sessionId }),
          )
        }
        // 步骤 tick（只加观测）：真摘账本才亮 ledger；未归属成员的复核不冒充这一步。
        writeProgress.step('ledger')
        detaching.push({ sessionId, dir, identity: member.identity, workspaceId: current })
        await deps.host.detach(sessionId, current)
      })
    }

    // 宿主可在摘账本期间改变父子关系。此刻还没有删除任何目录，原会话仍可回挂。
    if (unarchived.length || detaching.length) await checkSources(deps, plan, 'writing', options?.recheck)
    // 盘上成员：标签按调用方区分（purge 说的是"盘上后代"，orphan-clean 说的是"会话目录"）。
    const memberLabel = plan.kind === 'trash' ? '删除盘上后代目录失败' : '删除会话目录失败'
    for (const [index, member] of [...plan.members].reverse().entries()) {
      const rest = index ? { ...plan, members: plan.members.slice(0, -index) } : plan
      if (index) {
        // 锁只覆盖盘上成员。删除期间父可能已恢复，后续成员必须仍属于这次确认的分支。
        const removed = plan.members.slice(-index)
        if (plan.kind === 'orphan') {
          await plan.recheck(removed.map((item) => item.sessionId))
          await checkBindings(deps, plan.unarchive)
        } else await checkSources(deps, rest, 'writing', options?.recheck)
        for (const item of removed) await checkRemovalDir(deps, plan, item, 'removed')
      }
      const snapshot = await copies()
      for (const id of snapshot.retained(rest)) if (!keep.has(id)) throw purgeChanged()
      // 后代先删，不能等删到组根时才发现父条目已经离线或被替换。
      if (plan.trash.length) await checkRemovalDirs(deps, { ...plan, members: [] })
      currentId = member.sessionId
      try {
        writeProgress.step('deleting')
        await beforeRemove(member)
        // 改名后即使物理清理失败，原位日志也已离场。索引必须复查。
        presence.recordPersistenceChange(member.sessionId, 'remove')
        await deps.fs.removeDir(member.dir, { home: deps.home, identity: member.identity })
      } catch (error) {
        if (error instanceof PendingRemoval) {
          options?.onMemberRemoved?.(member.dir)
          progress.record(member, false)
        }
        fail(memberLabel, error)
      }
      options?.onMemberRemoved?.(member.dir)
      progress.record(member)
      currentId = undefined
    }
    if (plan.members.length && plan.trash.length) {
      await checkSources(deps, { ...plan, members: [] }, 'writing')
      for (const member of plan.members) await checkRemovalDir(deps, plan, member, 'removed')
    }
    const roots = new Map(
      plan.trash.filter(({ entry }) => entry.parentEntryId === undefined).map((row) => [row.entry.id, row]),
    )
    for (const row of trashOrder) {
      currentId = row.entry.sessionId
      try {
        if (row.identity !== undefined) {
          try {
            writeProgress.step('deleting')
            const root = row.entry.parentEntryId === undefined ? undefined : roots.get(row.entry.parentEntryId)
            if (root) await beforeRemove(root)
            await beforeRemove(row)
            await deps.fs.removeDir(row.dir, { home: deps.home, identity: row.identity })
          } catch (error) {
            if (error instanceof PendingRemoval) {
              progress.record(row, false)
              options?.onTrashRemoved?.(row.entry.id)
              try {
                await commit(row)
              } catch {
                /* 这一段的清册行留在域里，下一次 /list 对账收。 */
              }
            }
            fail('删除回收站目录失败', error)
          }
          progress.record(row)
          options?.onTrashRemoved?.(row.entry.id)
        }
        writeProgress.step('ledger')
        await commit(row)
      } finally {
        // 清空进度按已处理行数统计，包含失败行。
        options?.onRowDone?.()
      }
    }
    currentId = undefined
    await commit()
    // 附件对象归批级附件句柄（`beginBatchAttachmentCleanup`）：全部组执行完之后统一复核 + 删除，尾只带走真删掉的目录的独占副本。
    await progress.finish()
    return progress.stats
  } catch (error) {
    // 尽力补交未落盘的摘除。已改名的成员不论清册写入成功与否，都要核实最终状态。
    // 落盘 / 收尾失败都不覆盖原始错误——留下的行由下一次对账按「目录不在」收掉。
    if (ledgerBatch !== undefined) {
      try {
        await ledgerBatch.flush()
      } catch {
        /* 这一段的清册行留在域里，下一次 /list 对账收。 */
      }
    }
    await progress.finish()
    const rollbackFailures: string[] = []
    for (const { sessionId, dir, identity, workspaceId } of [...detaching].reverse()) {
      if (progress.deleted(sessionId)) continue
      try {
        if ((await deps.fs.dirIdentity(dir)) === identity) {
          await deps.host.attach(sessionId, workspaceId, 'if-unassigned')
        }
      } catch (rollbackError) {
        rollbackFailures.push(rollbackReason(`恢复工作区失败（${sessionId}）`, rollbackError))
      }
    }
    for (const sessionId of [...unarchived].reverse()) {
      // 多份目录还有一份原件就补回归档位。同路径的新会话不能继承旧归档。
      if (!archivedBefore.has(sessionId)) continue
      try {
        for (const row of progress.remaining(sessionId)) {
          if ((await deps.fs.dirIdentity(row.dir)) !== row.identity) continue
          await deps.host.archive(sessionId)
          break
        }
      } catch (rollbackError) {
        rollbackFailures.push(rollbackReason('恢复归档失败', rollbackError))
      }
    }
    const failure = rollbackFailures.length ? withRollbackFailures(error, rollbackFailures) : error
    throw progress.failure(failure, currentId)
  }
}
