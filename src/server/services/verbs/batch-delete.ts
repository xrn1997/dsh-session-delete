/**
 * 批量 `delete` / `restore`：批级实况读 → 组判据 → 波次 1 有界并发 → 第二波串行补跑。
 * 共享件（信封、去重、波次、收口槽）在 `batch-shared.ts`。
 */
import type { CoreDeps, DeleteSessionDeps } from '../../deps.js'
import type { GroupClaim } from '../trash/groups.js'
import { deleteSession, type CommitRollback, type DeleteSessionPrefetch } from './delete-session.js'
import { withRollbackFailures } from '../../errors.js'
import { mapLimit } from '../domain/map-limit.js'
import { attempt } from './member-move.js'
import { restoreSession } from './restore-session.js'
import {
  confirmedMove,
  filterChanged,
  prepareDeleteGroups,
  SERIAL_CHAIN_KEY,
  type VerifiedDeleteScope,
} from './delete-groups.js'
import type { FilterMoveGuard } from '../../../shared/routes.js'
import { bareSessionId } from '../domain/closure.js'
import { parseEntryId, trashRootOf } from '../trash/entry.js'
import { verbCodeOf, type ApplyOutcome } from '../../../shared/wire.js'
import { writeProgress } from './write-progress.js'
import {
  BATCH_RUN_CONCURRENCY,
  chainsOf,
  createEntryCarried,
  createSessionCarried,
  entryReceipts,
  preAdjudicateSession,
  runWave,
  unique,
  type EntrySlot,
} from './batch-shared.js'

/** 已搬成的组目录互斥。组间沿用批量并发上限，组内仍按日志倒序撤销。 */
async function rollbackUncommitted(
  deps: DeleteSessionDeps,
  rollbacks: ReadonlyMap<number, CommitRollback>,
  slots: Map<number, EntrySlot>,
  wanted: readonly string[],
): Promise<void> {
  const groups = await mapLimit([...rollbacks], BATCH_RUN_CONCURRENCY, async ([index, rollback]) => {
    const slot = slots.get(index)
    // 组内后续成员自己失败时，moveGroup 已撤销整组。
    if (slot?.kind !== 'done') return undefined
    const restored: string[] = []
    try {
      return await rollback(restored)
    } catch (error) {
      return { index, error, restored, sessionIds: slot.sessionIds }
    }
  })
  // 写后报错也可能已落盘，跨块组还可能有成功的分块。一次清掉全部已搬回的行，避免每行重读全表。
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

export async function applyDelete(
  deps: DeleteSessionDeps,
  ids: readonly string[],
  filterGuard?: FilterMoveGuard,
  verifiedScope?: VerifiedDeleteScope,
): Promise<ApplyOutcome[]> {
  const wanted = unique(ids)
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
  // 批内清册缓冲（ADR-0087）：多条时把逐条一次原子写收成一段一次写；单条仍走整条 add（一次写，无需缓冲）。
  const manifestBatch = wanted.length > 1 ? deps.ledger.beginBatch() : undefined
  // 批内离场通告（ADR-0088）：多条时只摘活体、把 id 攒起来，批尾一次发 removed。
  // 宿主客户端每收一条 removed 都会重建整张会话表；7400 条逐条发实测把界面拖到 80s 并撞 React 更新深度上限。
  const deferred = wanted.length > 1 ? { gone: new Set<string>(), back: new Set<string>() } : undefined
  // 跨块「已随父带走」：仅多条批量时父可能在上一个 `/apply` 块里搬走并带走子会话；
  // 单条删除遇到已在回收站里的会话必须如实报 not-found，不折成幂等空值。
  // 判据按 `bareSessionId` 归一，并用单飞锁防止 16 路并发惊群读清册。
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
  // 预裁决（输入序）：carried 挂不挂先落表（预判只管调度），实况为准在动词与第二波。
  const table = preAdjudicateSession(wanted, scan.moved)
  // 同批父先被删时孩子跟着父一起搬走，后到的孩子 id 是一次幂等 no-op；名单由动词结果长出（这次真的搬走的整组），删完不再读清册。
  const carried = createSessionCarried()
  // 批内共享的回收站根建目录闸：并发条目共享同一次尝试，成功一直复用；失败清掉在飞快照，下一条会再试
  // （逐条 journal 的失败语义不变）。
  let trashRootAttempt: Promise<void> | undefined
  const ensureTrashRoot = async (): Promise<void> => {
    if (trashRootAttempt !== undefined) return await trashRootAttempt
    const attempt = deps.fs.ensureDir(trashRootOf(deps.home))
    trashRootAttempt = attempt
    try {
      await attempt
    } catch (error) {
      if (trashRootAttempt === attempt) trashRootAttempt = undefined
      throw error
    }
  }
  const run = deleteSession(deps)
  const slots = new Map<number, EntrySlot>()
  const rollbacks = new Map<number, CommitRollback>()
  const settle = async (index: number, id: string) => {
    try {
      // 单条语义照旧：先过同批已带走集——被更早的载体带走 ⇒ 幂等 null，不许变报错。
      if (carried.claim(id).verdict === 'carried') {
        slots.set(index, { kind: 'carried' })
        return
      }
      // 批级语料读的 kids 是批内成员枚举的权威（ADR-0083）：单条也直接交预取，动词只在预取缺席时自己读；
      // 批读之后新出现的子会话不在本次搬迁范围，留给 `GET /orphans`。
      const kids = scan.kidsByParent?.get(id)
      // 维护预览已把子会话折进父根。没有可信的成员表时，不能走普通移入的只搬父会话降级路径。
      if (confirm !== undefined && kids === undefined) throw filterChanged(id)
      const cachedRow = prefetchedRows?.get(id)
      const verifiedProject = verifiedScope?.projects.has(id) === true
      const verifiedProjectDir = verifiedProject ? verifiedScope.projects.get(id) : undefined
      const prefetched: DeleteSessionPrefetch = {
        ensureTrashRoot,
        ...(confirm === undefined ? {} : { confirm }),
        ...(kids === undefined ? {} : { kids }),
        ...(verifiedProject
          ? {
              projectDirVerified: true,
              ...(verifiedProjectDir === undefined ? {} : { projectDir: verifiedProjectDir }),
            }
          : cachedRow === undefined
            ? {}
            : { projectDir: cachedRow.projectDir, title: cachedRow.title }),
        ...(verifiedScope === undefined ? {} : { titles: verifiedScope.titles }),
        ...(manifestBatch === undefined
          ? {}
          : {
              manifestBatch,
              onCommitFailure: (rollback) => rollbacks.set(index, rollback),
            }),
        ...(deferred === undefined ? {} : { deferred }),
      }
      const { entry, movedSessionIds } = await run(id, prefetched)
      for (const movedId of movedSessionIds) carried.take(movedId)
      slots.set(index, { kind: 'done', entry, sessionIds: movedSessionIds })
    } catch (error) {
      // 父在上一个块里已经把它带走 ⇒ 这是幂等 no-op，不是失败（跨块的同批 carried）。
      if (verbCodeOf(error) === 'not-found' && (await alreadyInTrash(id))) {
        slots.set(index, { kind: 'carried' })
        return
      }
      slots.set(index, { kind: 'failed', error })
    } finally {
      // 每完成一条（含失败条）tick 一次：done 与「已处理条数」同义。
      writeProgress.advance()
    }
  }
  // 波次 1：预测 fresh 的条目有界并发跑；语料闭包撞车的条目同组串行（组内串行不动）。
  const finish = async (): Promise<void> => {
    await manifestBatch?.flush()
    // 同一组可能跨段，只撤销一次。已因成员失败自行撤销的组无需再动。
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
    // 第二波（实况为准）：预判 carried 的 id 输入序串行补跑——settle 里的 claim 判「载体真的带走了吗」。
    for (const [index, id] of wanted.entries()) {
      if (table[index]?.verdict === 'carried') await settle(index, id)
    }
  } catch (error) {
    // 调度器异常也要把已搬成功的行落盘（否则那批目录要等对账重建降级元数据）。
    await finish().catch(() => undefined)
    throw error
  }
  await finish()
  return entryReceipts('delete', wanted, slots)
}

/** restore 的同批判据与视图收缩归 `batch-shared.ts`（purge 那一半归 `removal-scope.ts` 的 `createTrashScope`）；`apply` 整批只读一次清册。 */
export async function applyRestore(deps: CoreDeps, ids: readonly string[]): Promise<ApplyOutcome[]> {
  const wanted = unique(ids)
  // 整批一次清册读（"最初的样子"）+ 一份会收缩的同批已带走集；通告攒到批尾，一次发整组 id。
  const carried = createEntryCarried(await deps.ledger.list())
  const table = carried.claimAll(wanted)
  // 批内清册缓冲（同 applyDelete）：多条恢复把逐条一次原子写收成一段一次写，避免反复重写同一 chunk。
  const manifestBatch = wanted.length > 1 ? deps.ledger.beginBatch() : undefined
  const run = restoreSession(deps, manifestBatch)
  const slots = new Map<number, EntrySlot>()
  const flushBatch = async (): Promise<void> => {
    if (manifestBatch === undefined) return
    await manifestBatch.flush()
    // 删行通知已在 flush 的落盘收口发出；这里取走回报名单清空积压。
    manifestBatch.takeCommittedRemoves()
  }
  const settle = async (index: number, id: string, claim: GroupClaim) => {
    try {
      // 一条的裁决形：carried ⇒ 幂等 null；fresh ⇒ 拿这一组补跑；`absent`（幽灵 id）没有组：递空组，
      // 动词照样抛 trash-empty（原文只在动词一处）。
      if (claim.verdict === 'carried') {
        slots.set(index, { kind: 'carried' })
        return
      }
      const group = claim.verdict === 'fresh' ? claim.group : []
      const entry = await run(id, group)
      carried.takeRows(group.map((row) => row.id))
      // 通告的是**这一组的会话 id**（父 + 跟着它回来的孩子）
      slots.set(index, { kind: 'done', entry, sessionIds: group.map((row) => row.sessionId) })
    } catch (error) {
      slots.set(index, { kind: 'failed', error })
    } finally {
      writeProgress.advance()
    }
  }
  // absent 的判形不依赖实况（原始快照里就认不出）：裁决即落定，照旧当场响亮报 trash-empty——挂起只属于要等实况的 carried。
  for (const [index, id] of wanted.entries()) {
    const claim = table[index]
    if (claim?.verdict === 'absent') await settle(index, id, claim)
  }
  // 波次 1：fresh 条目按批的**预裁决组**跑（组在裁决时定死，与依次逐条 claim 的演化同一份判据）；组判据是
  // 恢复目标目录——同一条会话被删两次又同批恢复时，同组串行。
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
          // 坏 id 的组仍进逐条收口，由动词在自己的信封里报错；调度器不能替整批提前抛。
          return [SERIAL_CHAIN_KEY]
        }
      }),
      (item) => settle(item.index, item.id, item.claim),
    )
    // 第二波（实况为准）：预判 carried 的 id 输入序串行——按**当前视图**重裁：载体真的 take 了 ⇒ 幂等 null；
    // 没带走（载体失败/没搬它）⇒ 拿组补跑。
    for (const [index, id] of wanted.entries()) {
      const claim = table[index]
      if (claim?.verdict === 'carried') await settle(index, id, carried.claim(id))
    }
  } catch (error) {
    await flushBatch().catch(() => undefined)
    throw error
  }
  // 批内摘行在通告前落盘：落盘失败按顶层失败抛出，清册行留给下一次对账按「目录不在」收。
  await flushBatch()
  // 通告名单按输入序合成（乱序完成不许让通告跟着乱）；恢复动作的收尾步（步骤级 tick）在批尾通告前报 finishing。
  const restored: string[] = []
  for (const [index] of wanted.entries()) {
    const slot = slots.get(index)
    if (slot?.kind === 'done') restored.push(...slot.sessionIds)
  }
  if (restored.length > 0) {
    writeProgress.step('finishing')
    await deps.presence.announceRestored(restored)
  }
  return entryReceipts('restore', wanted, slots)
}

/** per-id 收口槽（回执合成前的中间形）：carried 是幂等零回执，failed 带原始错误，done 带这一组自己的计划读数。 */
