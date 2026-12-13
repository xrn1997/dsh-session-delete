/**
 * 批量 `delete` / `restore`：批级实况读 → 组判据 → 波次 1 有界并发 → 第二波串行补跑。
 * 共享件（信封、去重、波次、收口槽）在 `batch-shared.ts`。
 */
import type { CoreDeps, DeleteSessionDeps } from '../../deps.js'
import type { GroupClaim } from '../trash/groups.js'
import { deleteSession, type DeleteSessionPrefetch } from './delete-session.js'
import { restoreSession } from './restore-session.js'
import type { BatchSessionSnapshot, SubagentMember } from '../../adapters/ports/host-port.js'
import { mapLimit } from '../domain/map-limit.js'
import { bareSessionId } from '../domain/closure.js'
import { parseEntryId, sessionDirForId, trashRootOf } from '../trash/entry.js'
import { preferredNameOf } from '../../../shared/display-name.js'
import { verbCodeOf, type ApplyOutcome } from '../../../shared/wire.js'
import { writeProgress } from './write-progress.js'
import {
  chainsOf,
  createEntryCarried,
  createSessionCarried,
  entryReceipts,
  preAdjudicateSession,
  runWave,
  unique,
  type EntrySlot,
} from './batch-shared.js'

/** 批级一次实况读的产物：预测搬走组（预裁决表吃）+ 语料闭包（波次 1 的组判据吃）+ 复用给单条删除的子会话表。 */
interface SessionGroupScan {
  readonly moved: ReadonlyMap<string, readonly string[]>
  readonly raw: ReadonlyMap<string, readonly string[]>
  readonly kidsByParent?: ReadonlyMap<string, readonly SubagentMember[]>
}

/** 批级实况读缺席（语料看不见 / 真读失败）时的组判据：人人同一个键 ⇒ 整批退成一条组（串行）。 */
const SERIAL_CHAIN_KEY = '批级实况读缺席'

/** 盘上在场探测的有界并发（仿 `VISIBLE_MEASURE_CONCURRENCY` 的口径：批量口一次可能上千个 kid，
 *  同样走有界预算），预读不无界放飞。 */
const PRESENCE_PROBE_CONCURRENCY = 8

/**
 * 已读到的后代表 → 盘上在场预测组：预测「这条跑起来会一起搬走谁」。
 * `moved` = 自己 + 盘上在场的孩子（会被一起搬走的成员）；`raw` = 去重前的语料闭包（**含盘上缺席的孩子**）
 * ——执行期才出现的子目录也在同一组里，同组必须串行，双搬红线不许赌预测对。
 * **预判只管调度**：成员枚举以批级语料读那一刻为准（ADR-0083），批读之后新出现的子会话留给 `GET /orphans`；
 * 第二波按 `movedSessionIds` 裁决。盘上在场探测只为调度服务：探测本身出错按「在场」收（宁可多算进预测组，
 * 第二波按实况裁决兜底）；全批一趟有界并发（`PRESENCE_PROBE_CONCURRENCY`），结果按 index 落位（`mapLimit`）。
 */
async function scanGroupsWith(
  deps: CoreDeps,
  wanted: readonly string[],
  kidsOf: (id: string) => readonly SubagentMember[],
): Promise<SessionGroupScan> {
  const moved = new Map<string, string[]>()
  const raw = new Map<string, readonly string[]>()
  const kidsByParent = new Map<string, readonly SubagentMember[]>()
  for (const id of wanted) {
    const kids = kidsOf(id)
    kidsByParent.set(id, kids)
    raw.set(id, [id, ...kids.map((kid) => kid.sessionId)])
    moved.set(id, [id])
  }
  const probes = await mapLimit(
    wanted.flatMap((id) => kidsOf(id).map((kid) => ({ id, kid }))),
    PRESENCE_PROBE_CONCURRENCY,
    async ({ id, kid }) => {
      try {
        return {
          id,
          sessionId: kid.sessionId,
          present: await deps.fs.exists(sessionDirForId(kid.projectDir, kid.sessionId, deps.home)),
        }
      } catch {
        return { id, sessionId: kid.sessionId, present: true }
      }
    },
  )
  for (const probe of probes) {
    if (probe.present) moved.get(probe.id)?.push(probe.sessionId)
  }
  return { moved, raw, kidsByParent }
}

/**
 * 批开始**一次** `subagentMembersOf`（它本来就是批量口）+ 盘上在场预测组。语料缺席 / 真读失败不整批炸
 * （逐条失败不传染），也不拿不成立的预测排并发：退回**人人同组的串行批**——预测没了，串行兜住不双搬，
 * 语义与单条依次执行一格不动；读失败照旧由各自动词在自己那条里再问一遍、折进自己的信封。
 */
async function scanSessionGroups(deps: CoreDeps, wanted: readonly string[]): Promise<SessionGroupScan> {
  const serial = (): SessionGroupScan => ({
    moved: new Map(wanted.map((id) => [id, [id] as readonly string[]])),
    raw: new Map(wanted.map((id) => [id, [SERIAL_CHAIN_KEY] as readonly string[]])),
  })
  let read: Awaited<ReturnType<CoreDeps['host']['subagentMembersOf']>>
  try {
    read = await deps.host.subagentMembersOf(wanted)
  } catch {
    return serial()
  }
  // 语料看不见：动词也只会删父（写侧只许降级），预测同样只认自己；实况可能与预测不符 ⇒ 串行兜底。
  if (!read.available) return serial()
  return await scanGroupsWith(deps, wanted, (id) => read.value[id] ?? [])
}

/** 批级快照路径：后代闭包与预取行来自同一次语料采集（`batchSessionSnapshot`），不再另发 `subagentMembersOf`。 */
async function scanSessionGroupsFromSnapshot(
  deps: CoreDeps,
  wanted: readonly string[],
  snapshot: BatchSessionSnapshot,
): Promise<SessionGroupScan> {
  return await scanGroupsWith(deps, wanted, (id) => snapshot.members[id] ?? [])
}

export async function applyDelete(deps: DeleteSessionDeps, ids: readonly string[]): Promise<ApplyOutcome[]> {
  const wanted = unique(ids)
  // 多条：批级一次语料快照同时给预裁决闭包与行预取（不再先扫 `subagentMembersOf` 再扫缓存投影）；
  // 单条不付批级快照，仍只问一次 `subagentMembersOf`。
  let scan: SessionGroupScan
  let prefetchedRows: ReadonlyMap<string, { readonly projectDir: string; readonly title: string }> | undefined
  if (wanted.length > 1) {
    let snapshot: BatchSessionSnapshot | undefined
    try {
      const read = await deps.host.batchSessionSnapshot(wanted)
      if (read.status === 'ready') snapshot = read.snapshot
    } catch {
      // 批级快照读不出只退回逐类读取，不阻断批量移入回收站。
    }
    if (snapshot === undefined) {
      scan = await scanSessionGroups(deps, wanted)
    } else {
      scan = await scanSessionGroupsFromSnapshot(deps, wanted, snapshot)
      prefetchedRows = new Map(
        [...snapshot.rows].map(([id, row]) => [id, { projectDir: row.projectDir, title: preferredNameOf(row) }]),
      )
    }
  } else {
    scan = await scanSessionGroups(deps, wanted)
  }
  // 批内清册缓冲（ADR-0087）：多条时把逐条一次原子写收成一段一次写；单条仍走整条 add（一次写，无需缓冲）。
  const manifestBatch = wanted.length > 1 ? deps.ledger.beginBatch() : undefined
  // 批内离场通告（ADR-0088）：多条时只摘活体、把 id 攒起来，批尾一次发 removed。
  // 宿主客户端每收一条 removed 都会重建整张会话表；7400 条逐条发实测把界面拖到 80s 并撞 React 更新深度上限。
  const deferredRemoved = wanted.length > 1 ? new Set<string>() : undefined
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
      const cachedRow = prefetchedRows?.get(id)
      const prefetched: DeleteSessionPrefetch = {
        ensureTrashRoot,
        ...(kids === undefined ? {} : { kids }),
        ...(cachedRow === undefined ? {} : { projectDir: cachedRow.projectDir, title: cachedRow.title }),
        ...(manifestBatch === undefined ? {} : { manifestBatch }),
        ...(deferredRemoved === undefined ? {} : { deferredRemoved }),
      }
      const { entry, movedSessionIds } = await run(id, prefetched)
      for (const movedId of movedSessionIds) carried.take(movedId)
      slots.set(index, { kind: 'done', entry, sessionIds: [] })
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
    await manifestBatch?.flush().catch(() => undefined)
    await (deferredRemoved === undefined || deferredRemoved.size === 0
      ? Promise.resolve()
      : deps.presence.announceRemovedMany(deferredRemoved).catch(() => undefined))
    throw error
  }
  await manifestBatch?.flush()
  if (deferredRemoved !== undefined && deferredRemoved.size > 0)
    await deps.presence.announceRemovedMany(deferredRemoved)
  return entryReceipts('delete', wanted, slots)
}

/** restore 的同批判据与视图收缩归 `batch-shared.ts`（purge 那一半归 `removal-scope.ts` 的 `createTrashScope`）；`apply` 整批只读一次清册。 */
export async function applyRestore(deps: CoreDeps, ids: readonly string[]): Promise<ApplyOutcome[]> {
  const wanted = unique(ids)
  // 整批一次清册读（"最初的样子"）+ 一份会收缩的同批已带走集；通告攒到批尾，一次发整组 id。
  const carried = createEntryCarried(await deps.ledger.list())
  const table = carried.claimAll(wanted)
  const run = restoreSession(deps)
  const slots = new Map<number, EntrySlot>()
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
