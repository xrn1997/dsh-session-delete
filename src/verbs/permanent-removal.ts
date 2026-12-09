/**
 * 永久删除的测量、计划与执行：先记录目录/字节/账本归属，再按计划动盘。计划函数只读；活体准入在计划阶段、任何写之前完成，
 * 执行器动第一笔写前再查一次（ADR-0027）。
 * 测量与补账本归属**分家**：`/list` 的只读计划只吃 `measureMembers`（零账本读）；`workspaceOf` 只由 purge / orphan-clean
 * 的删除计划与执行器的归属复核付（`/list` 不吃）。
 *
 * **批级扫描 + 尾只带走真删掉的目录**：独占图片的候选与剩余引用扫描提到**批级**（`planBatchImageAttachmentRemoval`，
 * 全批两趟读：计划一趟、复核一趟），逐组计划只吐本组被删目录（`attachmentDirs`）；附件尾 `executeAttachmentTail`
 * 在**全部组执行完之后**统一复核（ADR-0041）并删除——引用扫描以盘上剩余引用源为判据，失败组没删掉的目录仍在
 * 扫描面里，它们的图片自动保留（附件红线「附件只随永久删除清」，失败路径不再泄漏孤儿）。逐组执行管线
 * （活体准入复查 → 摘归档集 → 摘账本 → 删目录 → 摘清册行 → 通告离场 → 清缓存）顺序与回滚语义一格不动。
 */
import { sessionDirForId, trashDirOf, type TrashEntry } from '../trash/entry.js'
import type { TrashGroupView } from '../trash/groups.js'
import {
  executeImageAttachmentRemoval,
  isMissing,
  recheckImageRemovalExclusivity,
  type AttachmentRemovalDeps,
  type BatchAttachmentPlan,
} from '../trash/attachments.js'
import type { HostCorpusPort, SubagentMember } from '../ports/host-port.js'
import { mapLimit } from '../domain/map-limit.js'
import { bareSessionId, firstByBare } from '../domain/closure.js'
import type { CoreDeps, RemovalDeps } from '../deps.js'
import { isSessionDeleteCodeError, type AttachmentCleanupWire } from '../shared/wire.js'
import { dropDeletedSessionCache } from '../trash/projection-cache.js'
import { verbError, rollbackReason, withRollbackFailures } from '../errors.js'
import { assertNoLive } from './live-admission.js'
import { writeProgress } from './write-progress.js'

export interface MeasuredMemberDir {
  readonly dir: string
  readonly bytes: number
}

/** 一条成员被删之前要记下的三件：目录、字节、账本归属（缺席 = 未分组）。`/list` 的只读计划不吃它（零账本读）。 */
export interface PlannedMemberRemoval {
  readonly sessionId: string
  readonly dir: string
  readonly bytes: number
  readonly workspaceId?: string
}

/** 一条目录的盘上读数：在不在 + 实测字节（不在 = 0 字节）。 */
interface DirProbe {
  readonly present: boolean
  readonly bytes: number
}

/** 递归量尺寸撞到 ENOENT 时按调用方的用途处置：读路径折叠成「不在」，写计划必须响亮失败（ADR-0078）。 */
type DirRacePolicy = 'absent' | 'throw'

/** `exists → sizeOfDir` 的唯一一条度量口径（成员目录与回收站目录共用）：先问在不在，再量字节；缺席（ENOENT / ENOTDIR）才是不在，
 *  别的错误照旧响亮（ADR-0039）。**递归里撞到的 ENOENT 不等于根目录没了**：子文件恰在这一拍消失时会报同一个码。
 *  写计划（`race: 'throw'`）要再确认根目录也不在——否则跳过删目录、照样摘清册行，留下「行没了、目录还在」的孤儿；
 *  读路径（`race: 'absent'`）没有删除动作，沿用 ADR-0027 的折叠：清单面板不因一次瞬态竞态整张读失败。 */
async function probeDir(deps: CoreDeps, dir: string, race: DirRacePolicy): Promise<DirProbe> {
  if (!(await deps.fs.exists(dir))) return { present: false, bytes: 0 }
  try {
    return { present: true, bytes: await deps.fs.sizeOfDir(dir) }
  } catch (error) {
    // 写计划：`sizeOfDir` 的递归 ENOENT 可能是子文件消失；只有根目录也读不到才是"目录不在"。
    if (isMissing(error) && (race === 'absent' || !(await deps.fs.exists(dir)))) return { present: false, bytes: 0 }
    throw error
  }
}

/** 成员的盘上目录与字节（扫描、清单与 purge 共用一条口径）；目录缺席回 `undefined`，不拿旧读数冒充盘上残留。
 *  `race` 决定递归 ENOENT 的处置（ADR-0078）：读路径 `'absent'`，删除计划 `'throw'`。 */
export async function measureMemberDir(
  deps: CoreDeps,
  member: { readonly sessionId: string; readonly projectDir: string },
  race: DirRacePolicy,
): Promise<MeasuredMemberDir | undefined> {
  // 目录按宿主目录段拼（`sessionDirForId`）：`sessionId` 是原始 id，宿主编码后才是目录名。
  const dir = sessionDirForId(member.projectDir, member.sessionId, deps.home)
  const probe = await probeDir(deps, dir, race)
  return probe.present ? { dir, bytes: probe.bytes } : undefined
}

/** 一条成员的**测量**读数：身份两格 + 目录 + 实测字节；没有账本归属格（归属只有 `delete` 动词才读）。 */
export interface MeasuredMember {
  readonly sessionId: string
  readonly projectDir: string
  readonly dir: string
  readonly bytes: number
}

/** 只测量（目录 + 实测字节）：`/list` 的只读计划只吃这一支，零账本读；目录不在的成员跳过。为什么不顺手问归属：
 *  `/list` 只用字节与条数，那一格立刻被丢弃——每开一次回收站为它付 N 次宿主调用，还把账本归属读拉进失败面。 */
export async function measureMembers(
  deps: CoreDeps,
  members: readonly { readonly sessionId: string; readonly projectDir: string }[],
  race: DirRacePolicy,
): Promise<MeasuredMember[]> {
  const out: MeasuredMember[] = []
  for (const member of members) {
    const measured = await measureMemberDir(deps, member, race)
    if (measured === undefined) continue
    out.push({ sessionId: member.sessionId, projectDir: member.projectDir, ...measured })
  }
  return out
}

/** 把一组成员折成删除计划：`measureMembers` 之外**逐成员补账本归属**（`workspaceOf`）——executor 摘账本要用。 */
async function planMemberRemovals(
  deps: CoreDeps,
  members: readonly { readonly sessionId: string; readonly projectDir: string }[],
): Promise<PlannedMemberRemoval[]> {
  const plans: PlannedMemberRemoval[] = []
  for (const measured of await measureMembers(deps, members, 'throw')) {
    const workspaceId = await deps.host.workspaceOf(measured.sessionId)
    plans.push({
      sessionId: measured.sessionId,
      dir: measured.dir,
      bytes: measured.bytes,
      ...(workspaceId === undefined ? {} : { workspaceId }),
    })
  }
  return plans
}

/** 回收站里的一条要删的行：目录、在不在、实测字节（缺席 = 0）。purge 与 `/list` 都由它量。 */
export interface PlannedTrashRow {
  readonly entry: TrashEntry
  readonly dir: string
  readonly present: boolean
  readonly bytes: number
}

/** 量一条回收站行；目录不在回 `present: false` / 0 字节（目录不在不等于清册行不用摘）。`race` 同 {@link measureMemberDir}。 */
async function measureTrashRow(deps: CoreDeps, entry: TrashEntry, race: DirRacePolicy): Promise<PlannedTrashRow> {
  const dir = trashDirOf(entry.id, deps.home)
  const probe = await probeDir(deps, dir, race)
  return { entry, dir, present: probe.present, bytes: probe.bytes }
}

/** 扁平化候选与组号绑成一条记录：全局去重仍只走 `firstByBare`，不再维护两条等长数组与一张按对象身份反查的表。 */
interface GroupedMember {
  readonly sessionId: string
  readonly projectDir: string
  readonly member: SubagentMember
  readonly groupIndex: number
}

/** 一份清册快照里的会话 id 集（bare 归一）。批量面一次算好、多处复用，避免每个组重建一份 n 行的 Set。 */
export function manifestSessionIds(rows: readonly TrashEntry[]): ReadonlySet<string> {
  return new Set(rows.map((row) => bareSessionId(row.sessionId)))
}

/** 一份 `subagentMembersOf` 读数按父 id 分桶：排除全部清册 id、按 bare 全局去重（`firstByBare`）、
 *  同一个 bare id 只认遍历顺序里第一次出现的那条。判据与宿主读面无关，批级一次读与逐组读共用这一份。 */
function strandedBuckets(
  read: Record<string, readonly SubagentMember[]>,
  manifestIds: ReadonlySet<string>,
  parentIds: readonly string[],
): SubagentMember[][] {
  // 每条候选与它第一次出现的组号绑成一条记录；全局去重仍走 `firstByBare`——跨根共享的后代只算给先出现的组根。
  const flat: GroupedMember[] = []
  parentIds.forEach((parentId, groupIndex) => {
    for (const member of read[parentId] ?? []) {
      if (manifestIds.has(bareSessionId(member.sessionId))) continue
      flat.push({ sessionId: member.sessionId, projectDir: member.projectDir, member, groupIndex })
    }
  })
  const out: SubagentMember[][] = parentIds.map(() => [])
  for (const entry of firstByBare(flat)) {
    const bucket = out[entry.groupIndex]
    // 组号来自 `parentIds.forEach` 的下标，必在界内；这一句只满足 `noUncheckedIndexedAccess`。
    if (bucket === undefined) throw verbError('io', `子会话分组越界：${entry.member.sessionId}`)
    bucket.push(entry.member)
  }
  return out
}

/**
 * 盘上后代的选择判据（purge 的批级入口）：把一次 `subagentMembersOf` 的读数按**一个组的父名单**切候选。
 * 组内仍走 `firstByBare`（同一条会话的两种写法只算一次）；批级一次读的调用方按组各调一次，判据与逐组读完全同一份。
 */
export function strandedMembersFrom(
  read: Record<string, readonly SubagentMember[]>,
  manifestIds: ReadonlySet<string>,
  parentIds: readonly string[],
): SubagentMember[] {
  return strandedBuckets(read, manifestIds, parentIds).flat()
}

/**
 * 盘上后代的选择判据（`/list` 与 purge 共用）：`subagentMembersOf` 一次问全部父，再按 `bareSessionId` **排除全部清册 id**，
 * 同一个 bare id 只认**遍历顺序里第一次**出现的那条（去重口径住 `firstByBare`）。语料看不见 ⇒ 每个根按空成员收（盘上残留留给 `GET /orphans`）。
 * 结果按传入父 id 的原序分组、组内保持宿主交回的顺序。
 *
 * **单行读数与单行回执可能差一条**：同一个 bare id 挂在两个组根下时，全局去重只把它算给第一个根；单独 purge 那一组时它仍算进那一组
 * ⇒ 那条的 `releaseBytes` 与 `freedBytes` 在共享后代上可以不等（全部可见行之和与 `/empty` 的回执仍相等）。数据有环或两代写法混杂才撞上。
 */
async function selectStrandedMembers(
  host: Pick<HostCorpusPort, 'subagentMembersOf'>,
  manifestIds: ReadonlySet<string>,
  parentIds: readonly string[],
): Promise<SubagentMember[][]> {
  const read = await host.subagentMembersOf(parentIds)
  if (!read.available) return parentIds.map(() => [])
  return strandedBuckets(read.value, manifestIds, parentIds)
}

/** `/list` 的一行（一组）：`releaseBytes` 是这一组**实测**会释放的字节；`members` 是测量读数（无账本归属格）。 */
export interface VisibleTrashGroup extends TrashGroupView {
  readonly trash: readonly PlannedTrashRow[]
  readonly members: readonly MeasuredMember[]
  readonly releaseBytes: number
  readonly subagentBytes: number
  readonly strandedBytes: number
  readonly strandedCount: number
}

/** `/list` 只读计划的盘上测量预算：`/list` 一次可能几百组、每组几百孩子，无界 `Promise.all`
 *  会把上千个 `exists` / `sizeOfDir` 挂起抢同一个盘；它与逐行读数的旋钮分家（那边是宿主投影读，同一个数没有同一条理由）。
 *  组与组内孩子排同一条队列，成员组随后另起一条（各 ≤8），不再叠出「8 组 × 8 孩子」。 */
const VISIBLE_MEASURE_CONCURRENCY = 8

/**
 * `/list` 的只读计划：一行 = 一组。释放量与 purge 同口径——回收站目录与成员目录**现测**，不用清册记的 `sizeBytes`（盘上早变了）。
 * 盘上后代经 `selectStrandedMembers` 选出；目录不在的成员不进 `members`。成员只吃 `measureMembers`：**零账本读**。
 * 两级都有界（`VISIBLE_MEASURE_CONCURRENCY`）；输出按 `groups` 原序（`mapLimit` 按 index 落位），首个失败原样抛。
 */
export async function planVisibleTrash(
  deps: CoreDeps,
  rows: readonly TrashEntry[],
  groups: readonly TrashGroupView[],
): Promise<VisibleTrashGroup[]> {
  // 候选按组先选好（只读，但要问一次宿主的 subagentMembersOf）：逐组实测那一步可以并行。
  const manifestIds = manifestSessionIds(rows)
  const candidates = await selectStrandedMembers(deps.host, manifestIds, groups.map((group) => group.root.sessionId))
  // 一次刷新共用**一个**盘上测量预算：组与组内孩子全排进同一条 8 路队列，不再「每组最多 8 路、组数又最多 8 组」
  // 叠出 64 路并发。
  const measured = await mapLimit(
    groups.flatMap(({ root, kids }) => [root, ...kids]),
    VISIBLE_MEASURE_CONCURRENCY,
    (entry) => measureTrashRow(deps, entry, 'absent'),
  )
  const memberGroups = await mapLimit(candidates, VISIBLE_MEASURE_CONCURRENCY, (group) => measureMembers(deps, group, 'absent'))
  let offset = 0
  return groups.map(({ root, kids }, index) => {
    const trash = measured.slice(offset, offset + 1 + kids.length)
    offset += trash.length
    const members = memberGroups[index] ?? []
    const strandedBytes = totalBytes(members)
    return {
      root,
      kids,
      trash,
      members,
      releaseBytes: totalBytes(trash) + strandedBytes,
      subagentBytes: totalBytes(trash.slice(1)),
      strandedBytes,
      strandedCount: members.length,
    }
  })
}

/** 一次永久删除的只读计划：哪些目录要删、各自实测多少字节、哪些会话要先摘归档集。`kind` 同时决定执行器在**删目录阶段**
 *  失败时交不交部分回执：`trash` 不带、`orphan` 带 `{removed, freedBytes, failedSessionId}`——回执与 `kind` 在生产里 1:1，
 *  所以由它派生，不另存一份会跟它漂移的字段。 */
export interface RemovalPlan {
  readonly kind: 'trash' | 'orphan'
  readonly trash: readonly PlannedTrashRow[]
  readonly members: readonly PlannedMemberRemoval[]
  readonly unarchive: readonly string[]
  /** 计划量到的合计；成功回执的 freedBytes 只念它。 */
  readonly bytes: number
  /** 本组被删目录（附件候选来源）：批驱动拿它喂 `planBatchImageAttachmentRemoval`（一次批一扫）。
   *  附件字节**不进** `bytes`（那是会话目录的释放量）；附件读数单独走批尾的回执。 */
  readonly attachmentDirs: readonly string[]
}

function totalBytes(items: readonly { readonly bytes: number }[]): number {
  return items.reduce((total, item) => total + item.bytes, 0)
}

/**
 * purge 的删除计划：`targets` 由调用方按组语义选好，这里只量、只筛、只查活体。**计划函数是执行前的第一道闸**——
 * 计划与第一笔写之间的窗口由 `executeRemoval` 在首笔写前复查。
 *
 * - `trash` 按 targets 原序逐个实测（目录缺席的行 `present:false` / 0 字节，但清册行仍要摘）；盘上后代经 `selectStrandedMembers` 选出。
 * - `members` 只收盘上还有目录的成员；`unarchive` = targets + 这些成员（只摘真要碰的 id）。
 * - `attachmentDirs` = 本组被删目录（附件候选来源），独占判定提到批级（`planBatchImageAttachmentRemoval` 一次扫描）。
 * - 活体准入在量目录与任何写之前逐个查 targets 与**全部枚举到的**盘上后代；没有跳过它的开关（执行器首笔写前还会复查）。
 * - `sessionQuery` 缺席 ⇒ members 为空、不抛（盘上残留留给 `GET /orphans` 兜底）。
 * - `candidates` 给了就跳过本组那次宿主读（批量入口批首一次 `subagentMembersOf` 后按组切好传进来）；
 *   没给则照旧只为本组问一次，逐组调用语义不变。
 */
export async function planTrashRemoval(
  deps: CoreDeps,
  rows: readonly TrashEntry[],
  targets: readonly TrashEntry[],
  /** 批量入口一次算好的清册 id 集；单条/直接调用缺省按 `rows` 现算。 */
  manifestIds: ReadonlySet<string> = manifestSessionIds(rows),
  /** 批级预读的盘上后代（`strandedMembersFrom` 按本组切好）；缺席 = 本组自己问宿主。 */
  candidates?: readonly SubagentMember[],
): Promise<RemovalPlan> {
  // 步骤 tick（只加观测）：计划期量目录进门报 measuring。**只在写路径计划函数进门处报**——
  // `planVisibleTrash` 与 `loadOrphanGroups` 是读路径共用面，读也在别人的在飞写记录上 tick 就是假进度。
  writeProgress.step('measuring')
  const stranded = candidates
    ?? (await selectStrandedMembers(deps.host, manifestIds, targets.map((entry) => entry.sessionId))).flat()
  // 准入住在计划里、量目录与任何写之前（判据与那句原文住 `verbs/live-admission.ts`）。
  await assertNoLive(deps.host, [
    ...targets.map((entry) => entry.sessionId),
    ...stranded.map((member) => member.sessionId),
  ])
  // 批量 purge 的 targets 可能一次上百条：盘上测量同样走那份有界预算，不拿宿主并发换自己的省事。
  const trash = await mapLimit(targets, VISIBLE_MEASURE_CONCURRENCY, (entry) => measureTrashRow(deps, entry, 'throw'))
  const members = await planMemberRemovals(deps, stranded)
  // 独占判定提到批级：这里只吐本组被删目录（附件候选来源），一次批一扫由批驱动做。
  const attachmentDirs = [...trash.map((row) => row.dir), ...members.map((member) => member.dir)]
  return {
    kind: 'trash',
    trash,
    members,
    unarchive: [...targets.map((entry) => entry.sessionId), ...members.map((member) => member.sessionId)],
    bytes: totalBytes(trash) + totalBytes(members),
    attachmentDirs,
  }
}

/**
 * 第二波补跑面的附件候选目录（ADR-0070 决定 5）：一组**未来会删**的目录 = 行目录 + 盘上残离子会话目录。
 * 与 `planTrashRemoval` 的区别只是不过闸、不补账本：计划期被活体准入拒掉的组，它的挂起条目仍可能在第二波
 * 补跑成功；批级扫描必须提前把这批目录喂进去，否则它们的独占图片永远进不了尾的候选面。多喂不会多删——
 * 尾的复核以盘上剩余引用为准，没删掉的目录自动保留（附件红线不靠预测兜）。
 * 盘上后代读不出时 `complete: false`、只交行目录：调用方要据此把该组的第二波补跑判失败（留着让人重试），
 * 不能让它删掉一批没进过扫描面的目录——那才是孤儿附件的来源。
 */
export async function plannedAttachmentDirs(
  deps: CoreDeps,
  rows: readonly TrashEntry[],
  targets: readonly TrashEntry[],
  /** 同 `planTrashRemoval`：批量入口一次算好传进来。 */
  manifestIds: ReadonlySet<string> = manifestSessionIds(rows),
): Promise<{ readonly dirs: readonly string[]; readonly complete: boolean }> {
  const dirs = targets.map((entry) => trashDirOf(entry.id, deps.home))
  try {
    const candidates = (await selectStrandedMembers(deps.host, manifestIds, targets.map((entry) => entry.sessionId))).flat()
    const members = await measureMembers(deps, candidates, 'throw')
    return { dirs: [...dirs, ...members.map((member) => member.dir)], complete: true }
  } catch {
    return { dirs, complete: false }
  }
}

/**
 * orphan-clean 的删除计划：成员是调用方扫出来的传递闭包（`orphanGroupsOf`）。
 * - `members` 只收盘上还有目录的成员，`bytes` 只算这些实测值；`unarchive` 覆盖**全部传入成员**（含目录缺席）——
 *   它们可能还挂在归档集里，重试时不会再长出一条幽灵 id。
 * - live 准入覆盖**全部传入成员**（含目录缺席）：任一在跑就整组拒绝。`attachmentDirs` = 本组被删目录，独占判定在批级做。
 * - 回执由 `kind:'orphan'` 派生：删目录阶段失败时执行器交回 `{removed, freedBytes, failedSessionId}`。
 */
export async function planOrphanRemoval(
  deps: CoreDeps,
  members: readonly { readonly sessionId: string; readonly projectDir: string }[],
): Promise<RemovalPlan> {
  // 同 `planTrashRemoval`：写路径计划函数进门报 measuring（读路径扫描面不报，理由见那里）。
  writeProgress.step('measuring')
  await assertNoLive(deps.host, members.map((member) => member.sessionId))
  const present = await planMemberRemovals(deps, members)
  return {
    kind: 'orphan',
    trash: [],
    members: present,
    unarchive: members.map((member) => member.sessionId),
    bytes: totalBytes(present),
    attachmentDirs: present.map((member) => member.dir),
  }
}

/** 一次永久删除的成功回执：条数与计划合计字节（purge 与 orphan-clean 共用这一形状）。
 *  附件读数不在这里——那是批级尾的读数，由批驱动合成进逐条回执。 */
export interface RemovalStats {
  readonly removed: number
  readonly freedBytes: number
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
    throw verbError('io', `${label}：${String(error)}`, error, details)
  }

  /** 永久删除只摘活体、**不发** removed（ADR-0088）：这些会话在移入回收站时已经从客户端列表里消失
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
  /** 目录已经真删掉的 id：没有归档态可放回去，跳过——否则会在 registry 里留下幽灵 id。 */
  const deleted = new Set<string>()
  /**
   * 清册摘除按批（ADR-0089）：一份计划里的多行只读一次域、每个 chunk 只重写一次。单行走原路径——
   * 一条计划一条行时批没有收益，逐行写失败的当场语义也不变。批只在计划范围内存在（跨计划共享会让失败计划的行
   * 与下一份抢同一段缓冲）。
   */
  const ledgerBatch = plan.trash.length > 1 ? deps.ledger.beginBatch() : undefined
  /** 批内已删完目录、只等清册落盘的行：落盘成功后才离场通告与清投影缓存（「摘行先于通告」在批里同样成立）。 */
  const settledRows = new Map<string, PlannedTrashRow>()
  /**
   * 批内**已落盘**的那一段：`remove` 到水位会自己落盘，提交点不只在循环末尾。批只回报哪些 id 真的落了盘，
   * 这里逐段取走并补通告——水位先成功、之后一段失败时，前一段的通告不会丢（ADR-0089 决定 3）。
   */
  const finalizeCommitted = async (): Promise<void> => {
    if (ledgerBatch === undefined) return
    for (const id of ledgerBatch.takeCommittedRemoves()) {
      const row = settledRows.get(id)
      if (row === undefined) continue
      settledRows.delete(id)
      removed += 1
      await evictGone(row.entry.sessionId)
      writeProgress.step('finishing')
      await dropDeletedSessionCache(deps, row.entry.sessionId)
    }
  }
  /** 批尾的提交点：落盘 + 补这一段的通告（失败面是整份计划，措辞沿用逐行那一句）。 */
  const commitBatch = async (): Promise<void> => {
    if (ledgerBatch === undefined) return
    try {
      await ledgerBatch.flush()
    } catch (error) {
      if (isSessionDeleteCodeError(error)) throw error
      throw verbError('io', `摘除回收站条目失败：${String(error)}`, error)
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
          throw new Error(`会话工作区已变更，请重试：${sessionId}`)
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
          await evictGone(row.entry.sessionId)
          // 只有这一行的目录/清册行确实处理完，才删**这一条会话**的投影缓存：删到一半失败时已删的照清、
          // 没删成的不动；缓存删除失败只留 warning，不翻删除。
          writeProgress.step('finishing')
          await dropDeletedSessionCache(deps, row.entry.sessionId)
        } else {
          // 只进缓冲：水位或批尾落盘。落盘成功的那一段立刻补通告，失败面是整份计划（与逐行路径同义）。
          try {
            await ledgerBatch.remove(row.entry.id)
          } catch (error) {
            if (isSessionDeleteCodeError(error)) throw error
            throw verbError('io', `摘除回收站条目失败：${String(error)}`, error)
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
      removed += 1
      freedSoFar += member.bytes
      await evictGone(member.sessionId)
      // 同回收站行：这一条成员目录真的删掉了，才删这一条会话的缓存。
      writeProgress.step('finishing')
      await dropDeletedSessionCache(deps, member.sessionId)
    }

    // 附件对象归批级尾（`executeAttachmentTail`）：全部组执行完之后统一复核 + 删除，尾只带走真删掉的目录的独占副本。
    return { removed, freedBytes: plan.bytes }
  } catch (error) {
    // 失败出口把**还没落盘**的批内摘除尽力落盘；已落盘的那一段在循环里已经补过通告。
    // 落盘 / 收尾失败都不覆盖原始错误——留下的行由下一次对账按「目录不在」收掉。
    if (ledgerBatch !== undefined) {
      try { await ledgerBatch.flush() } catch { /* 这一段的清册行留在域里，下一次 /list 对账收。 */ }
      try { await finalizeCommitted() } catch { /* 通告 / 缓存收尾失败不覆盖原始错误。 */ }
    }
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
      if (!archivedBefore.has(sessionId) || deleted.has(sessionId) || !onDisk.has(sessionId)) continue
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
}

/** 归组读数的累加形（只在尾内部变；交出去按只读看）。 */
interface TallyGroupReading {
  removed: number
  freedBytes: number
  failed: number
}

/**
 * 批级附件尾：整批**一次**复核（ADR-0041）+ 删除，在**全部组执行完之后**跑。
 * **尾只带走真删掉的目录的独占副本**：引用扫描以盘上剩余引用源为判据 ⇒ 失败组没删掉的目录仍在扫描面里，
 * 它们的图片自动保留；已删掉的目录的独占图片随尾清掉——附件红线「附件只随永久删除清」在失败路径上不再漏成孤儿。
 * 复核与删除的顺序一格不换：先 `recheckImageRemovalExclusivity` 再 `executeImageAttachmentRemoval`；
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
  const rechecked = await recheckImageRemovalExclusivity(deps, batch.plan)
  const attachmentPlan = rechecked.plan
  const run = await executeImageAttachmentRemoval(deps, attachmentPlan)

  const groupOf = new Map<string, string>()
  for (const [groupId, ids] of batch.byGroup) {
    for (const id of ids) if (!groupOf.has(id)) groupOf.set(id, groupId)
  }
  const failedIds = new Set(run.failedIds)
  const byGroupRun = new Map<string, TallyGroupReading>()
  for (const entry of attachmentPlan.entries) {
    const groupId = groupOf.get(entry.id)
    if (groupId === undefined) continue
    const slot = byGroupRun.get(groupId) ?? { removed: 0, freedBytes: 0, failed: 0 }
    byGroupRun.set(groupId, slot)
    if (failedIds.has(entry.id)) {
      slot.failed += 1
    } else {
      slot.removed += 1
      slot.freedBytes += entry.bytes
    }
  }
  return {
    run: {
      removed: run.removed,
      freedBytes: run.freedBytes,
      failed: run.failed,
      ...(attachmentPlan.skipped === undefined ? {} : { skipped: attachmentPlan.skipped }),
    },
    byGroupRun,
    ...(rechecked.recheckSkipped === undefined ? {} : { recheckSkipped: rechecked.recheckSkipped }),
  }
}
