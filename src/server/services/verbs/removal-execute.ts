/**
 * 永久删除的**执行器**：按计划动盘、回执读数、批级附件尾。准入在执行首笔写前再查一次。
 */
import {
  attachmentKeyOf,
  clearRequestImageCache,
  removeUnreferencedAttachments,
  type AttachmentRemovalDeps,
  type BatchAttachmentPlan,
  type RemovalSkipReason,
} from '../trash/attachments.js'
import type { RemovalDeps } from '../../deps.js'
import {
  ATTACHMENT_SKIPPED_SEPARATOR,
  isSessionDeleteCodeError,
  type AttachmentCleanupWire,
} from '../../../shared/wire.js'
import { dropDeletedSessionsCache } from '../trash/projection-cache.js'
import { attachFailureText, failureText, verbErrorText, rollbackReason, withRollbackFailures } from '../../errors.js'
import { assertNoLive } from './live-admission.js'
import { writeProgress } from './write-progress.js'
import type { PlannedMemberRemoval, PlannedTrashRow, RemovalPlan } from './removal-plan.js'

/** 一次永久删除的成功回执：条数与计划合计字节（purge 与 orphan-clean 共用这一形状）。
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

/**
 * 执行器的窄面：把一份计划动成盘、把 `RemovalStats` 交回来。删的能力（`RemovalDeps`）留在持有它的调用方手里、
 * 按调用点注入，作用域自己够不着。
 */
export type RemovalExecutor = (plan: RemovalPlan) => Promise<RemovalStats>

/**
 * 按计划执行一次永久删除：不再量，回执的字节念计划（`plan.bytes`）。**准入查两遍**（ADR-0027）：计划期证明成立时没人在跑；
 * 执行器首笔写前用计划里的同一份名单（`plan.unarchive`）复查，补上附件扫描撑开的窗口——失败仍零写入。
 *
 * 顺序：整批摘归档集 → 摘有账本的成员的账本 → 逐条回收站行（在才删目录 → 摘清册行 → 通告离场）→ 逐条盘上成员（删目录 → 通告离场）。
 * 目录删掉就没有"退回去"这回事，中途失败**不回滚目录**；已删的由计数器如实交回。附件对象不在这条管线里——
 * 归批级尾（`executeAttachmentTail`），见文件头注的口径。
 *
 * **账本与工作区归属**（ADR-0077）：摘账本前对每个计划成员复核一次 `workspaceOf`——执行时已无归属就跳过
 * （同批先手已摘 / 用户解绑 / 工作区已删，`detach` 本就是空转），有归属但与计划不一致则响亮失败等重试。
 * 失败出口按 detach 记录的反向顺序，对目录仍在的成员 `attach(..., 'if-unassigned')` 补回原工作区
 * （已删目录 / 用户已重新归组 / 工作区已删都跳过）；回滚失败与归档回滚一样进 `details.rollbackFailures`。
 *
 * **归档态回滚**：`unarchive` 排在所有删除之前，所以失败时目录还在、归档位却已摘。失败出口把**目录还在**的那些按删除前的读数
 * 重新归档（预读 `isArchived`，不按 `wasArchived` 猜），目录不在的跳过——否则会造幽灵 id。回滚失败走 `details.rollbackFailures`（ADR-0040）。
 *
 * 失败形状：`kind:'orphan'` ⇒ `io` + `{removed, freedBytes, failedSessionId}`，不伪装成整组没动；`kind:'trash'` ⇒ 同一个标签、不带 details；
 * orphan-clean 的归档实况预读 / unarchive / detach 原样抛出；归档回滚不干净时原错误带 `details.rollbackFailures`。
 * 通告只经 `member-presence`，不在这里另写一份。
 */
export async function executeRemoval(
  deps: RemovalDeps,
  plan: RemovalPlan,
  /** `/empty` 的 k/N 按行：每条**回收站行**处理完（成功或失败）调一次；盘上成员不调
   *  （`/empty` 的 total 只数行）。批驱动按 id tick 自己的条目级进度、不传这一格，杜绝双计。 */
  options?: { onRowDone?: () => void },
): Promise<RemovalStats> {
  // 计划→执行的窗口由附件引用扫描撑开；动第一笔写前重查同一份名单（理由见函数头注）。
  await assertNoLive(deps.host, plan.unarchive)
  // 步骤 tick（只加观测，下同）：首笔写前的复查成了，进执行段。
  writeProgress.step('checking')
  const presence = deps.presence
  let removed = 0
  /** 删到这一刻已经腾出的**进度**：只喂 `orphan` 的部分回执；成功回执念计划的合计。 */
  let freedSoFar = 0

  /** 删除途中失败的唯一出口：标签沿用旧措辞；部分回执只属于 `orphan`（由 `kind` 派生）。
   *  已是本仓动词码的错误原样抛（同 `journalFailure` 的判据）——`not-found` / `live` 不许在这里折成 `io`。 */
  const fail = (label: string, error: unknown, failedSessionId: string): never => {
    if (isSessionDeleteCodeError(error)) throw error
    const details = plan.kind === 'orphan' ? { removed, freedBytes: freedSoFar, failedSessionId } : undefined
    throw verbErrorText(
      'io',
      failureText('operation-failed', { cause: String(error) }),
      `${label}：${String(error)}`,
      error,
      details,
    )
  }

  /** 永久删除只摘活体、**不发** removed：这些会话在移入回收站时已经从客户端列表里消失
   *  （可见的那些当时就通告过），再逐条发只会让宿主客户端为每条重建一次整表。 */
  const evictGone = async (sessionId: string): Promise<void> => {
    await presence.evictOnly(sessionId)
  }

  /** 归档实况预读 / 退归档集 / 摘账本这一步的失败形状：purge 折成带标签的 `io`；orphan-clean 原样抛。 */
  const step = async (label: string, sessionId: string, run: () => Promise<void>): Promise<void> => {
    if (plan.kind === 'orphan') {
      await run()
      return
    }
    try {
      await run()
    } catch (error) {
      fail(label, error, sessionId)
    }
  }

  // 归档态回滚名单：只放回删除前确实归档着的那些（`unarchive` 对未归档是 no-op，回滚时更不能凭空把没归档过的
  // 会话归档了——不按 `wasArchived` 猜：旧条目、盘上成员的归档事实都可能与清册那一格不同）。
  // 预读失败与 unarchive 同走一条 `step` 形状，且此刻零写入。
  const archivedBefore = new Set<string>()
  for (const sessionId of plan.unarchive) {
    await step('读取归档状态失败', sessionId, async () => {
      if (await deps.host.isArchived(sessionId)) archivedBefore.add(sessionId)
    })
  }
  /** 走到过 `unarchive` 这一步的 id（含失败那一条）：失败时按它回滚。 */
  const unarchived: string[] = []
  /** 计划时目录还在的 id：只有这些会话还有本体可挂归档；名字在 `unarchive` 里但目录缺席的没有可回滚的。 */
  const onDisk = new Set<string>([
    ...plan.trash.filter((row) => row.present).map((row) => row.entry.sessionId),
    ...plan.members.map((member) => member.sessionId),
  ])
  /** 目录已经真删掉的 id：没有归档态可放回去，跳过——否则会在 registry 里留下幽灵 id。
   *  `deleted` 是 sessionId 集（置顶/在场/缓存收尾用）；条目与成员各记一份，归档回滚按「盘上是否还有剩余目录」判。 */
  const deleted = new Set<string>()
  const deletedEntryIds = new Set<string>()
  const deletedMembers = new Set<PlannedMemberRemoval>()
  /** 已经补过离场通告 / 投影缓存收尾的 id（失败出口据此只补没补过的）。 */
  const evicted = new Set<string>()
  const cacheDropped = new Set<string>()
  /** 这条会话盘上是否还留着至少一个目录（同 sessionId 在回收站存多条目录时只删成一条也要能回滚归档）。 */
  const hasRemainingDir = (sessionId: string): boolean => {
    for (const row of plan.trash) {
      if (row.entry.sessionId === sessionId && row.present && !deletedEntryIds.has(row.entry.id)) return true
    }
    for (const member of plan.members) {
      if (member.sessionId === sessionId && !deletedMembers.has(member)) return true
    }
    return false
  }
  const evictOnce = async (sessionId: string): Promise<void> => {
    if (evicted.has(sessionId)) return
    await evictGone(sessionId)
    evicted.add(sessionId)
  }
  const dropCacheOnce = async (sessionIds: readonly string[]): Promise<void> => {
    const pending = sessionIds.filter((sessionId) => !cacheDropped.has(sessionId))
    if (pending.length === 0) return
    for (const sessionId of pending) cacheDropped.add(sessionId)
    await dropDeletedSessionsCache(deps, pending)
  }
  /** 失败出口的收尾：目录已删的会话补离场通告与投影缓存清理（只补没补过的；自身失败只留 warning）。 */
  const finalizeFailedDeletes = async (sessionIds: readonly string[]): Promise<void> => {
    for (const sessionId of sessionIds) {
      if (evicted.has(sessionId)) continue
      try {
        await evictGone(sessionId)
        evicted.add(sessionId)
      } catch (evictError) {
        console.warn(`[dsh-session-delete] 清理会话在场失败（${sessionId} 已删除）`, evictError)
      }
    }
    const pendingCache = sessionIds.filter((sessionId) => !cacheDropped.has(sessionId))
    if (pendingCache.length > 0) await dropCacheOnce(pendingCache)
  }
  /** 已经尝试过清置顶的 id：避免正常收尾后再因后续行失败在 catch 里重复调宿主 unpin。 */
  const unpinned = new Set<string>()
  const unpinOnce = async (sessionId: string): Promise<void> => {
    if (unpinned.has(sessionId)) return
    unpinned.add(sessionId)
    await forgetDeletedPin(deps, sessionId)
  }
  /**
   * 清册摘除按批：一份计划里的多行只读一次域、每个 chunk 只重写一次。单行走原路径——
   * 一条计划一条行时批没有收益，逐行写失败的当场语义也不变。批只在计划范围内存在（跨计划共享会让失败计划的行
   * 与下一份抢同一段缓冲）。
   */
  const ledgerBatch = plan.trash.length > 1 ? deps.ledger.beginBatch() : undefined
  /** 批内已删完目录、只等清册落盘的行：落盘成功后才离场通告与清投影缓存（「摘行先于通告」在批里同样成立）。 */
  const settledRows = new Map<string, PlannedTrashRow>()
  /**
   * 批内**已落盘**的那一段：`remove` 到水位会自己落盘，提交点不只在循环末尾。批只回报哪些 id 真的落了盘，
   * 这里逐段取走并补通告——水位先成功、之后一段失败时，前一段的通告不会丢。
   */
  const finalizeCommitted = async (): Promise<void> => {
    if (ledgerBatch === undefined) return
    const committedIds: string[] = []
    for (const id of ledgerBatch.takeCommittedRemoves()) {
      const row = settledRows.get(id)
      if (row === undefined) continue
      settledRows.delete(id)
      removed += 1
      await evictOnce(row.entry.sessionId)
      await unpinOnce(row.entry.sessionId)
      writeProgress.step('finishing')
      committedIds.push(row.entry.sessionId)
    }
    if (committedIds.length > 0) {
      await dropCacheOnce(committedIds)
    }
  }
  /** 批尾的提交点：落盘 + 补这一段的通告（失败面是整份计划，措辞沿用逐行那一句）。 */
  const commitBatch = async (): Promise<void> => {
    if (ledgerBatch === undefined) return
    try {
      await ledgerBatch.flush()
    } catch (error) {
      if (isSessionDeleteCodeError(error)) throw error
      throw verbErrorText(
        'io',
        failureText('ledger-failed', { cause: String(error) }),
        `摘除回收站条目失败：${String(error)}`,
        error,
      )
    }
    await finalizeCommitted()
  }
  /** 走到过 `detach` 这一步的成员（含失败那一条）：失败时按它补回工作区归属。 */
  const detaching: { readonly sessionId: string; readonly dir: string; readonly workspaceId: string }[] = []
  try {
    // 归档集与账本在**任何删除之前**退掉：失败时目录还在，重试还能清；也不会留下"会话没了、归档集还挂着"的幽灵 id。
    for (const sessionId of plan.unarchive) {
      unarchived.push(sessionId)
      // 归档摘除属于删除准备，与删目录同码（不单设码）。
      writeProgress.step('deleting')
      await step('取消归档失败', sessionId, () => deps.host.unarchive(sessionId))
    }
    for (const member of plan.members) {
      const { sessionId, dir, workspaceId } = member
      await step('摘账本失败', sessionId, async () => {
        const current = await deps.host.workspaceOf(sessionId)
        // 执行时已经无归属：同批先手已摘（共享后代的第二次删是空转成功，ADR-0070）、用户解绑、或工作区已删。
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
        detaching.push({ sessionId, dir, workspaceId: current })
        await deps.host.detach(sessionId, current)
      })
    }

    // 回收站行：计划里 `present:false` 的行没有目录可删（执行期也不再问盘），但清册行仍要摘。
    for (const row of plan.trash) {
      try {
        if (row.present) {
          try {
            writeProgress.step('deleting')
            await deps.fs.removeDir(row.dir)
          } catch (error) {
            fail('删除回收站目录失败', error, row.entry.sessionId)
          }
          deleted.add(row.entry.sessionId)
          deletedEntryIds.add(row.entry.id)
          freedSoFar += row.bytes
        }
        writeProgress.step('ledger')
        if (ledgerBatch === undefined) {
          try {
            await deps.ledger.remove(row.entry.id)
          } catch (error) {
            fail('摘除回收站条目失败', error, row.entry.sessionId)
          }
          removed += 1
          await evictOnce(row.entry.sessionId)
          await unpinOnce(row.entry.sessionId)
          // 只有这一行的目录/清册行确实处理完，才删**这一条会话**的投影缓存：删到一半失败时已删的照清、
          // 没删成的不动；缓存删除失败只留 warning，不翻删除。
          writeProgress.step('finishing')
          await dropCacheOnce([row.entry.sessionId])
        } else {
          // 只进缓冲：水位或批尾落盘。落盘成功的那一段立刻补通告，失败面是整份计划（与逐行路径同义）。
          try {
            await ledgerBatch.remove(row.entry.id)
          } catch (error) {
            if (isSessionDeleteCodeError(error)) throw error
            throw verbErrorText(
              'io',
              failureText('ledger-failed', { cause: String(error) }),
              `摘除回收站条目失败：${String(error)}`,
              error,
            )
          }
          settledRows.set(row.entry.id, row)
          await finalizeCommitted()
        }
      } finally {
        // 成功与失败都算这条已处理；`/empty` 的 done 不是成功条数。
        options?.onRowDone?.()
      }
    }
    // 批内摘除一次落盘：读一遍域、每个命中的 chunk 只重写一次。
    await commitBatch()
    // 盘上成员：标签按调用方区分（purge 说的是"盘上后代"，orphan-clean 说的是"会话目录"）。
    const memberLabel = plan.kind === 'trash' ? '删除盘上后代目录失败' : '删除会话目录失败'
    for (const member of plan.members) {
      try {
        writeProgress.step('deleting')
        await deps.fs.removeDir(member.dir)
      } catch (error) {
        fail(memberLabel, error, member.sessionId)
      }
      deleted.add(member.sessionId)
      deletedMembers.add(member)
      removed += 1
      freedSoFar += member.bytes
      await evictOnce(member.sessionId)
      await unpinOnce(member.sessionId)
      // 同回收站行：这一条成员目录真的删掉了，才删这一条会话的缓存。
      writeProgress.step('finishing')
      await dropCacheOnce([member.sessionId])
    }

    // 附件对象归批级尾（`executeAttachmentTail`）：全部组执行完之后统一复核 + 删除，尾只带走真删掉的目录的独占副本。
    return { removed, freedBytes: plan.bytes }
  } catch (error) {
    // 目录已经真删掉但还没走到正常收尾的（例如批内清册落盘失败）：置顶记录、离场通告与投影缓存同样补齐。
    for (const sessionId of deleted) await unpinOnce(sessionId)
    // 失败出口把**还没落盘**的批内摘除尽力落盘；已落盘的那一段在循环里已经补过通告。
    // 落盘 / 收尾失败都不覆盖原始错误——留下的行由下一次对账按「目录不在」收掉。
    if (ledgerBatch !== undefined) {
      try {
        await ledgerBatch.flush()
      } catch {
        /* 这一段的清册行留在域里，下一次 /list 对账收。 */
      }
      try {
        await finalizeCommitted()
      } catch {
        /* 通告 / 缓存收尾失败不覆盖原始错误。 */
      }
    }
    await finalizeFailedDeletes([...deleted])
    // 目录不回滚（删了就是删了）；归档态不是——条目还在回收站、目录也还在的那些，用户随后恢复时
    // 恢复路径不会替他补归档（它只按 `wasArchived` 迁移旧条目），所以这里必须放回去（ADR-0040）。
    const rollbackFailures: string[] = []
    // 盘上成员没有"回收站条目"可走恢复路径：detach 成功后目录还在，它就是一条未分组会话。
    // 失败回滚在目录仍在、且没有被用户重新归组时补回原工作区；已删目录 / 已重新归组都跳过。
    for (const { sessionId, dir, workspaceId } of [...detaching].reverse()) {
      if (deleted.has(sessionId)) continue
      try {
        if (await deps.fs.exists(dir)) {
          await deps.host.attach(sessionId, workspaceId, 'if-unassigned')
        }
      } catch (rollbackError) {
        rollbackFailures.push(rollbackReason(`恢复工作区失败（${sessionId}）`, rollbackError))
      }
    }
    for (const sessionId of [...unarchived].reverse()) {
      // 盘上还留着目录（同 sessionId 多条目录时首条删成、次条失败也算）才需要把归档位放回去。
      if (!archivedBefore.has(sessionId) || !onDisk.has(sessionId) || !hasRemainingDir(sessionId)) continue
      try {
        await deps.host.archive(sessionId)
      } catch (rollbackError) {
        rollbackFailures.push(rollbackReason('恢复归档失败', rollbackError))
      }
    }
    throw rollbackFailures.length === 0 ? error : withRollbackFailures(error, rollbackFailures)
  }
}

/** 批尾按组归出的附件读数（对象实况，不含 `skipped`——那是批级一句话，不拆）。 */
export interface AttachmentGroupReading {
  readonly removed: number
  readonly freedBytes: number
  readonly failed: number
}

/** 批级附件尾的回执：`run` 是全批合计（含 `skipped` 原文），`byGroupRun` 供批驱动拆回逐条读数
 *  （失败对象已经按组记在它的 `failed` 格里，不另开一张表）；`recheckSkipped` 只在执行期复核读不出时给——
 *  per-id 合成按这格结构化地挂原因，不拿合计句的子串当判据（判据的家只有一个，文案改一个字都不该改语义）。 */
export interface AttachmentTailResult {
  readonly run: AttachmentCleanupWire
  readonly byGroupRun: ReadonlyMap<string, AttachmentGroupReading>
  readonly recheckSkipped?: string
  /** 缓存整批只失效一次，残留提示归首个确实删掉图片的组。 */
  readonly cacheSkip?: { readonly groupId: string; readonly reason: RemovalSkipReason }
}

/** 归组读数的累加形（只在尾内部变；交出去按只读看）。 */
interface TallyGroupReading {
  removed: number
  freedBytes: number
  failed: number
}

/**
 * 批级附件尾：整批**一次**复核（ADR-0041）+ 删除，在**全部组执行完之后**跑。
 * **尾只带走真删掉的目录的独占副本**：引用扫描以剩余引用源为判据 ⇒ 失败组没删掉的目录仍在扫描面里，
 * 它们的附件自动保留；已删掉的目录的独占图片 / 普通文件随尾清掉——附件红线「附件只随永久删除清」在失败路径上不再漏成孤儿。
 * 复核与删除的顺序一格不换：先 `recheckAttachmentRemovalExclusivity` 再 `executeAttachmentRemoval`；
 * 复核剔除的对象不进任何组读数（没删就没读数），删除失败的按组计入 `byGroupRun.failed`（只记失败对象）。
 * 对象单归属沿用计划期的 `byGroup`（先到先得）⇒ 批内各组读数相加 = `run` 的合计，不双计。
 * `run.skipped` 原样带回计划期与复核两段原因——skipped 原文是 fail-closed 的用户可见落点（ADR-0041），不许丢。
 */
export async function executeAttachmentTail(
  deps: AttachmentRemovalDeps,
  batch: BatchAttachmentPlan,
): Promise<AttachmentTailResult> {
  // 步骤 tick（只加观测）：'attachments' 跟尾走——批级尾进门 tick 一次（唯一映射，执行器里不再有这一步）。
  writeProgress.step('attachments')
  const { plan: attachmentPlan, run, recheckSkipped } = await removeUnreferencedAttachments(deps, batch.plan)

  const groupOf = new Map<string, string>()
  for (const [groupId, ids] of batch.byGroup) {
    for (const id of ids) if (!groupOf.has(id)) groupOf.set(id, groupId)
  }
  const failedKeys = new Set(run.failedKeys)
  const byGroupRun = new Map<string, TallyGroupReading>()
  let imageGroup: string | undefined
  for (const entry of attachmentPlan.entries) {
    const key = attachmentKeyOf(entry.kind, entry.id)
    const groupId = groupOf.get(key)
    if (groupId === undefined) continue
    const slot = byGroupRun.get(groupId) ?? { removed: 0, freedBytes: 0, failed: 0 }
    byGroupRun.set(groupId, slot)
    if (failedKeys.has(key)) {
      slot.failed += 1
    } else {
      if (entry.kind === 'image') imageGroup ??= groupId
      slot.removed += 1
      slot.freedBytes += entry.bytes
    }
  }
  // 请求图片缓存没有反向索引，只要这一批真删掉了图片，就把最终缓存文件整体失效。
  // 缓存可重建，失败不翻转删除；把残留提示带回去，便于用户在维护档重试。
  let cacheSkip: AttachmentTailResult['cacheSkip']
  if (imageGroup !== undefined && deps.attachmentScope !== 'images') {
    let raw: string | undefined
    try {
      const cache = await clearRequestImageCache(deps)
      if (cache.failed > 0) raw = `请求图片缓存有 ${cache.failed} 个文件未清理`
    } catch (error) {
      raw = `请求图片缓存清理失败：${String(error)}`
    }
    if (raw !== undefined) cacheSkip = { groupId: imageGroup, reason: { raw, text: failureText('orphan-cache') } }
  }
  const reasons = [...(attachmentPlan.skipReasons ?? []), ...(cacheSkip ? [cacheSkip.reason] : [])]
  const skipped = [attachmentPlan.skipped, cacheSkip?.reason.raw].filter(Boolean).join(ATTACHMENT_SKIPPED_SEPARATOR)
  return {
    run: {
      removed: run.removed,
      freedBytes: run.freedBytes,
      failed: run.failed,
      // 结构化原因与合计句同源（`/empty` 的读数直接就是这一格，客户端按码本地化后再按语言的分隔符重拼）。
      ...(skipped ? { skipped } : {}),
      ...(reasons.length > 0 ? { skipReasons: reasons } : {}),
    },
    byGroupRun,
    ...(cacheSkip ? { cacheSkip } : {}),
    ...(recheckSkipped === undefined ? {} : { recheckSkipped }),
  }
}
