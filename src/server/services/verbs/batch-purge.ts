/**
 * 批量 `purge` / `orphan-clean`：一次批一扫的组计划、波次执行与批尾附件处理。
 * 共享件（信封、去重、波次、收口槽、附件读数合成）在 `batch-shared.ts`。
 */
import { failureText, trashEmpty, verbErrorText } from '../../errors.js'
import type { RemovalDeps } from '../../deps.js'
import { bareSessionId } from '../domain/closure.js'
import type { SubagentMember } from '../../adapters/ports/host-port.js'
import { sessionDirForId, trashDirOf, type TrashEntry } from '../trash/entry.js'
import {
  planBatchImageAttachmentRemoval,
  type BatchAttachmentGroup,
  type BatchAttachmentPlan,
} from '../trash/attachments.js'
import {
  executeAttachmentTail,
  executeRemoval,
  manifestSessionIds,
  planTrashRemoval,
  plannedAttachmentDirs,
  strandedMembersFrom,
  createTrashScope,
  type RemovalPlan,
  type TrashScope,
} from './permanent-removal.js'
import { loadOrphanGroups, planOrphanGroup, runOrphanGroup, type OrphanGroup } from './orphan-subagents.js'
import { writeProgress } from './write-progress.js'
import {
  chainsOf,
  receiptsOf,
  runWave,
  synthesizeAttachmentReadings,
  unique,
  verdictOf,
  type IdSlot,
  type StatsOutcome,
} from './batch-shared.js'
import type { ApplyOutcome } from '../../../shared/wire.js'

export async function applyPurge(deps: RemovalDeps, ids: readonly string[]): Promise<ApplyOutcome[]> {
  const wanted = unique(ids)
  const rows = await deps.ledger.list()
  // 删的能力不在作用域手里（类型面也够不着 `removeDir`），按调用点注入执行器。
  const scope = createTrashScope(rows, (plan) => executeRemoval(deps, plan))
  return await runPurgeBatch(deps, scope, rows, wanted)
}

/** 槽位落定与条目 tick 的唯一闸：done 与「已处理条数」同义（含失败条），每处收口都走它。 */
function closeSlot(slots: Map<number, IdSlot>, index: number, slot: IdSlot): void {
  slots.set(index, slot)
  writeProgress.advance()
}

/** 批尾统一收口：一次附件尾 → 合成 per-id 读数 → 逐条信封；purge 与 orphan-clean 同形。 */
async function finishStatsBatch(
  action: 'purge' | 'orphan-clean',
  deps: RemovalDeps,
  batch: BatchAttachmentPlan,
  wanted: readonly string[],
  slots: ReadonlyMap<number, IdSlot>,
): Promise<StatsOutcome[]> {
  const tail = await executeAttachmentTail(deps, batch)
  const readings = synthesizeAttachmentReadings(
    batch,
    tail,
    wanted.map((id, index) => ({ id, verdict: verdictOf(slots.get(index)) })),
  )
  return receiptsOf(action, wanted, slots, readings)
}

/** `applyPurge` 的批驱动核：`rows` 是整批只读一次的清册快照，`scope` 持同批收缩视图（多条共用一个作用域的
 *  用例也走它——作用域的 carried/收缩语义就是在这份视图上长出来的）。执行形态四步（ADR-0070）：
 *  预裁决（`claimAll`，absent 裁决即落定、carried 挂起）→ 逐组计划 → 一次批一扫 → 波次 1 有界并发
 *  （组内串行不动）→ 第二波串行补跑（实况为准）→ 批尾附件尾 → 合成 per-id 回执。 */
export async function runPurgeBatch(
  deps: RemovalDeps,
  scope: TrashScope,
  rows: readonly TrashEntry[],
  wanted: readonly string[],
): Promise<StatsOutcome[]> {
  const claims = scope.claimAll(wanted)
  /** 整批只算一次「清册里的会话 id 集」：计划 / 挂起扫描都吃它，不再逐组重建（批量面的 n² 就在这里）。 */
  const manifestIds = manifestSessionIds(rows)
  const slots = new Map<number, IdSlot>()
  // 批首一次问全部 fresh 组的盘上后代：逐组计划不再各扫一遍语料（100 条 = 1 趟而不是 100 趟）。
  // 读失败 / 缺席退回逐组权威读（各自把失败折进自己的信封）；第二波重规划**不复用**这份读数——
  // 实况只在计划那一刻成立，补跑必须按执行后的语料重读（ADR-0070 决定 3）。
  const freshParents: string[] = []
  const seenParents = new Set<string>()
  for (const claim of claims) {
    if (claim.verdict !== 'fresh') continue
    for (const row of claim.group) {
      if (seenParents.has(row.sessionId)) continue
      seenParents.add(row.sessionId)
      freshParents.push(row.sessionId)
    }
  }
  let batchMembers: Record<string, readonly SubagentMember[]> | undefined
  /** 批级读**成功但语料看不见**：逐组读也只会得到空成员（写侧只删父），不再各问一次。真读失败仍回退逐组。 */
  let corpusMissing = false
  if (freshParents.length > 0) {
    try {
      const read = await deps.host.subagentMembersOf(freshParents)
      if (read.available) batchMembers = read.value
      else corpusMissing = true
    } catch {
      // 与逐组读同口径：这一趟读不出不整批炸，各组的计划会自己再问一次。
    }
  }
  /** 本组在批级读里的候选：每个父都必须出现在键集里才敢复用（未预读的组回退逐组读，不拿空表冒充）。 */
  const candidatesFor = (group: readonly TrashEntry[]): readonly SubagentMember[] | undefined => {
    if (corpusMissing) return []
    const read = batchMembers
    if (read === undefined) return undefined
    const ids = group.map((row) => row.sessionId)
    if (!ids.every((id) => Object.hasOwn(read, id))) return undefined
    return strandedMembersFrom(read, manifestIds, ids)
  }
  const prepared: Array<{ readonly index: number; readonly id: string; readonly plan: RemovalPlan }> = []
  for (const [index, claim] of claims.entries()) {
    if (claim.verdict === 'absent') {
      // absent 的判形不依赖实况（原始快照里就认不出）：裁决即落定，照旧当场响亮报 trash-empty。
      closeSlot(slots, index, { kind: 'failed', error: trashEmpty(claim.id) })
      continue
    }
    if (claim.verdict === 'carried') continue // 挂起：第二波按实况裁决
    try {
      prepared.push({
        index,
        id: claim.id,
        plan: await planTrashRemoval(deps, rows, claim.group, manifestIds, candidatesFor(claim.group)),
      })
    } catch (error) {
      // 计划是执行前的第一道闸：闸拒了也只折进这一条（活体准入 `live` 就从这里出来），下一条照常。
      closeSlot(slots, index, { kind: 'failed', error })
    }
  }
  // 一次批一扫的喂食：计划里各组的被删目录 + **挂起条目的原始组行目录与盘上残离子会话目录**——载体失败时
  // 挂起条目第二波会补跑并删这些目录，独占图片的候选必须在扫描面里（尾的复核以盘上为准：没删掉的目录，图片
  // 自动保留）。载体计划成功时它的 `attachmentDirs` 已经覆盖整组行目录，不必重读；只有覆盖不到（计划期被闸
  // 拒掉）才补一份只读扫面。行目录全覆盖即成员目录同覆盖：`groupOf` 的组是快照上的规范集，覆盖整组行目录的
  // 计划必是这一组自己的计划，进门时已把盘上残离子会话目录一并喂过（`plannedAttachmentDirs`）。同一目录被
  // 多组命中时对象单归属先到先得 ⇒ 共享后代归第一个声明者，批内相加不双计。
  const plannedDirs = new Set(prepared.flatMap((item) => item.plan.attachmentDirs))
  const carriedScan: BatchAttachmentGroup[] = []
  /** 同一原始组只扫一次：key = 组内行 id 排序；值 = 这次扫描是否读全。 */
  const scannedGroups = new Map<string, boolean>()
  /** 某一组的扫描读不出：这一组的所有挂起条第二波都失败关闭（不是整组号，逐条记）。 */
  const incompleteIds = new Set<string>()
  for (const claim of claims) {
    if (claim.verdict !== 'carried') continue
    // 挂起条目的扫描面按**批初**的组取（`originalGroup`）：它不随第二波前的收缩变；这一拍还没执行，
    // 与当前视图相同，但语义上要的是整批开始时的那一组（行目录 + 当时的盘上残离子目录）。
    const group = scope.originalGroup(claim.id)
    if (group.every((row) => plannedDirs.has(trashDirOf(row.id, deps.home)))) continue
    const key = group
      .map((row) => row.id)
      .sort()
      .join('\u0000')
    let complete = scannedGroups.get(key)
    if (complete === undefined) {
      const planned = await plannedAttachmentDirs(deps, rows, group, manifestIds)
      carriedScan.push({ id: claim.id, dirs: planned.dirs })
      complete = planned.complete
      scannedGroups.set(key, complete)
    }
    // 盘上后代读不出 ⇒ 这一组的第二波补跑不能删：它可能删掉没进过扫描面的目录，留下孤儿附件。
    if (!complete) incompleteIds.add(claim.id)
  }
  const scan: readonly BatchAttachmentGroup[] = [
    ...prepared.map((item) => ({ id: item.id, dirs: item.plan.attachmentDirs })),
    ...carriedScan,
  ]
  const batch = await planBatchImageAttachmentRemoval(deps, scan)
  const settle = async (index: number, plan: RemovalPlan) => {
    try {
      closeSlot(slots, index, { kind: 'done', stats: await scope.runGroup(plan) })
    } catch (error) {
      closeSlot(slots, index, { kind: 'failed', error })
    }
  }
  // 波次 1：fresh 条目有界并发跑；组判据是**计划会碰的目录与归档解锁的会话**——两条计划撞同一目录（共享后代）
  // 或同一 `sessionId`（目录均缺席但都要 unarchive）时同组串行，不拿并发去碰同一棵树或同一份归档状态。
  await runWave(
    chainsOf(prepared, (item) => [
      ...item.plan.attachmentDirs,
      ...item.plan.unarchive.map((sessionId) => `unarchive:${bareSessionId(sessionId)}`),
    ]),
    (item) => settle(item.index, item.plan),
  )
  // 第二波（实况为准）：预判 carried 的 id 输入序串行——执行视图已 take（载体成功）⇒ 幂等 `{0,0}`；
  // 没带走（载体失败/没搬它）⇒ 重新认领补跑（动态 carried 语义：claim → 跑或 carried）。
  for (const [index, claim] of claims.entries()) {
    if (claim.verdict !== 'carried') continue
    const again = scope.claim(claim.id)
    if (again.verdict === 'carried') {
      closeSlot(slots, index, { kind: 'carried' })
      continue
    }
    if (again.verdict === 'absent') {
      closeSlot(slots, index, { kind: 'failed', error: trashEmpty(claim.id) })
      continue
    }
    // 扫描期读不出这一组的盘上后代 ⇒ 补跑会删掉没进过候选面的目录：宁可留着重试，也不留孤儿附件。
    if (incompleteIds.has(claim.id)) {
      closeSlot(slots, index, {
        kind: 'failed',
        error: verbErrorText(
          'io',
          failureText('operation-failed', { cause: claim.id }),
          `批级附件扫描读不出这一组的盘上后代：${claim.id}`,
        ),
      })
      continue
    }
    try {
      // 第二波的组从**当前视图**认领（载体没收缩它）；计划照 `planTrashRemoval` 的口径重做——`'measuring'`
      // tick 的唯一落点在它进门，不另写一份。扫描后新出现的目录没进过候选面，补跑必须 fail closed。
      const plan = await planTrashRemoval(deps, rows, again.group, manifestIds)
      const removalDirs = [
        ...plan.trash.filter((row) => row.present).map((row) => row.dir),
        ...plan.members.map((member) => member.dir),
      ]
      const unscanned = removalDirs.filter((dir) => !batch.presentDirs.has(dir))
      if (unscanned.length > 0) {
        throw verbErrorText(
          'io',
          failureText('operation-failed', { cause: String(unscanned[0]) }),
          `第二波删除目录未进入批级附件扫描面：${unscanned[0]}`,
        )
      }
      await settle(index, plan)
    } catch (error) {
      closeSlot(slots, index, { kind: 'failed', error })
    }
  }
  return finishStatsBatch('purge', deps, batch, wanted, slots)
}

/**
 * 清一批无主子会话（父已被彻底删掉、孩子还留在 `sessions/` 里的那些）。id 是**根会话 id**；`not-found` 说的是
 * "这句话已经过期了"（父又回了回收站、组已被上一个请求带走），不是用户打错 id；根 id 两边都去 `session-` 前缀再比。
 *
 * **写动作，排在到达序链上**，而且**先对账再扫**：交给 `loadOrphanGroups` 的必须是 `ledger.list()` 对账后的行——
 * 刚被手工搬进 `session-trash/` 的目录此刻可能还没有行，拿 raw 索引扫就会把"父还在回收站里等着"的一组当成孤儿**直接删盘**。
 *
 * 批驱动与 purge 同构（一次批一扫）：逐组计划 → 一次扫描 → 逐组执行 → 批尾 → 合成 per-id 回执；无主子会话与清册
 * 收缩无关，不经过清册作用域。组内没有回收站这一层可退：live 准入在任何写之前（整组拒绝、零副作用）；删到一半
 * 失败不回滚，`details` 带 `{ removed, freedBytes }` 作部分回执，不伪装成"整组清完了"。
 */
export async function applyOrphanClean(deps: RemovalDeps, ids: readonly string[]): Promise<ApplyOutcome[]> {
  const wanted = unique(ids)
  // 对账交回的行直接给扫描，不再读第二遍 raw 索引；语料面缺席时这一句抛 `io` ⇒ 整次调用失败，不回"零条"的假回执。
  const groups = await loadOrphanGroups(deps, await deps.ledger.list(), wanted)
  return await runOrphanBatch(deps, groups, wanted)
}

/** `applyOrphanClean` 的批驱动核：`groups` 是扫描交回的组（按根 id 归堆），与 purge 的批驱动同构——
 *  按 `bareSessionId` 对同批异形同根（`abc` 与 `session-abc`）做输入序预裁决：首个进波次 1 有界并发（组判据是
 *  计划会碰的目录与归档解锁会话），同根后来者挂第二波（载体成功回幂等 `{0,0}`，载体失败则重新计划补跑）。 */
export async function runOrphanBatch(
  deps: RemovalDeps,
  groups: readonly OrphanGroup[],
  wanted: readonly string[],
): Promise<StatsOutcome[]> {
  const byRoot = new Map(groups.map((group) => [bareSessionId(group.root.sessionId), group]))
  const slots = new Map<number, IdSlot>()
  const prepared: Array<{
    readonly index: number
    readonly id: string
    readonly bare: string
    readonly plan: RemovalPlan
  }> = []
  const deferred: Array<{
    readonly index: number
    readonly id: string
    readonly bare: string
    readonly group: OrphanGroup
  }> = []
  const seenRoots = new Set<string>()
  for (const [index, id] of wanted.entries()) {
    const bare = bareSessionId(id)
    const group = byRoot.get(bare)
    if (group === undefined) {
      closeSlot(slots, index, {
        kind: 'failed',
        error: verbErrorText('not-found', failureText('session-missing', { id }), `不再是可清理的无主子会话：${id}`),
      })
      continue
    }
    if (seenRoots.has(bare)) {
      deferred.push({ index, id, bare, group })
      continue
    }
    seenRoots.add(bare)
    try {
      prepared.push({ index, id, bare, plan: await planOrphanGroup(deps, group) })
    } catch (error) {
      // 计划闸拒了也只折进这一条（活体准入 `live` 就从这里出来），下一条照常。
      closeSlot(slots, index, { kind: 'failed', error })
    }
  }
  // 一次批一扫的喂食：计划里各组的被删目录 + **同根挂起条目**的成员目录——首条的计划被闸拒掉时它的计划不存在，
  // 挂起条目的补跑仍会删这些目录，独占图片的候选必须进扫描面（ADR-0070 决定 5；尾的复核以盘上为准：没删掉的
  // 目录，图片自动保留，多喂不会多删）。成员目录由组名单纯推导（`sessionDirForId`），没有读失败这一档 ⇒
  // 不必学 purge 的 incomplete 守卫；同根多条挂起只喂一份，对象单归属仍按组序先到先得。
  const scannedRoots = new Set(prepared.map((item) => item.bare))
  const scan: BatchAttachmentGroup[] = prepared.map((item) => ({ id: item.id, dirs: item.plan.attachmentDirs }))
  for (const item of deferred) {
    if (scannedRoots.has(item.bare)) continue
    scannedRoots.add(item.bare)
    scan.push({
      id: item.id,
      dirs: item.group.members.map((member) => sessionDirForId(member.projectDir, member.sessionId, deps.home)),
    })
  }
  const batch = await planBatchImageAttachmentRemoval(deps, scan)
  const succeededRoots = new Set<string>()
  await runWave(
    chainsOf(prepared, (item) => [
      ...item.plan.attachmentDirs,
      ...item.plan.unarchive.map((sessionId) => `unarchive:${bareSessionId(sessionId)}`),
    ]),
    async (item) => {
      try {
        closeSlot(slots, item.index, { kind: 'done', stats: await runOrphanGroup(deps, item.plan) })
        succeededRoots.add(item.bare)
      } catch (error) {
        closeSlot(slots, item.index, { kind: 'failed', error })
      }
    },
  )
  for (const item of deferred) {
    if (succeededRoots.has(item.bare)) {
      closeSlot(slots, item.index, { kind: 'carried' })
      continue
    }
    try {
      const plan = await planOrphanGroup(deps, item.group)
      const unscanned = plan.attachmentDirs.filter((dir) => !batch.presentDirs.has(dir))
      if (unscanned.length > 0) {
        closeSlot(slots, item.index, {
          kind: 'failed',
          error: verbErrorText(
            'io',
            failureText('operation-failed', { cause: String(unscanned[0]) }),
            `第二波删除目录未进入批级附件扫描面：${unscanned[0]}`,
          ),
        })
        continue
      }
      closeSlot(slots, item.index, { kind: 'done', stats: await runOrphanGroup(deps, plan) })
      succeededRoots.add(item.bare)
    } catch (error) {
      closeSlot(slots, item.index, { kind: 'failed', error })
    }
  }
  return finishStatsBatch('orphan-clean', deps, batch, wanted, slots)
}

/**
 * `POST /apply` 的落点：进度记录的 begin/finish 包在**最外层**——一趟写一个 running 记录，成败都收尾
 * （失败面另有信封，进度不是第二本账）。`count` 是纯读、不出进度，直通不 begin；其余五个写动作
 * `total` = 去重后的请求 ids 数（各写动词也按去重后的名单执行，重复 id 不会让 k/N 追不上总数），条目级 tick
 * 归各自的 per-id 收口（delete / restore / purge / orphan-clean 走波次驱动的收口槽，unarchive 走
 * {@link forEachId}——每完成一条、含失败条 `advance()` 一次）。
 */
