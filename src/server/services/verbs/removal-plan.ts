/**
 * 永久删除的**只读计划**：测量目录 / 字节 / 账本归属、筛盘上后代、组计划与清册计划。
 * 计划函数不动盘；活体准入在计划阶段、任何写之前完成（首笔写前再复查一次，ADR-0027）。
 */
import { sessionDirForId, trashDirOf, type TrashEntry } from '../trash/entry.js'
import type { TrashGroupView } from '../trash/groups.js'
import type { SubagentMember } from '../../adapters/ports/host-port.js'
import { externalCopyIds, type ExternalCopies } from '../trash/external-sessions.js'
import { isMissing } from '../trash/attachments.js'
import { failureText, verbErrorText } from '../../errors.js'
import { mapLimit } from '../domain/map-limit.js'
import { bareSessionId, firstByBare } from '../domain/closure.js'
import type { CoreDeps } from '../../deps.js'
import { writeProgress } from './write-progress.js'
import { assertNoLive } from './live-admission.js'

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

/** 递归测量遇到 ENOENT 时，预览可按缺席处理，删除计划必须复核根目录（ADR-0078）。 */
type DirRacePolicy = 'absent' | 'throw'

/** `exists → sizeOfDir` 的唯一一条度量口径（成员目录与回收站目录共用）：先问在不在，再量字节；缺席（ENOENT / ENOTDIR）才是不在，
 *  别的错误照旧响亮（ADR-0039）。**递归里撞到的 ENOENT 不等于根目录没了**：子文件恰在这一拍消失时会报同一个码。
 *  写计划（`race: 'throw'`）要再确认根目录也不在——否则跳过删目录、照样摘清册行，留下「行没了、目录还在」的孤儿；
 *  读路径（`race: 'absent'`）没有删除动作，沿用瞬态竞态折叠：清单面板不因一次瞬态竞态整张读失败。 */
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
 *  `race` 决定递归 ENOENT 的处置：读路径 `'absent'`，删除计划 `'throw'`。 */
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

/** 只测量目录与字节，跳过缺席的成员。预览不需要账本归属，逐个查归属会增加宿主调用，查询失败还会阻断预览。 */
async function measureMembers(
  deps: CoreDeps,
  members: readonly { readonly sessionId: string; readonly projectDir: string }[],
  race: DirRacePolicy,
  signal?: AbortSignal,
): Promise<MeasuredMember[]> {
  const results = await mapLimit(
    members,
    16,
    async (member): Promise<MeasuredMember | undefined> => {
      const measured = await measureMemberDir(deps, member, race)
      return measured === undefined
        ? undefined
        : { sessionId: member.sessionId, projectDir: member.projectDir, ...measured }
    },
    { ...(signal === undefined ? {} : { signal }) },
  )
  return results.filter((item): item is MeasuredMember => item !== undefined)
}

/** 拍平并有界并发测量多组成员目录，再按原组号分桶返回；`measureGroups` 与 `loadOrphanGroups` 共用。 */
export async function measureMemberGroups<M extends { readonly sessionId: string; readonly projectDir: string }, R>(
  deps: CoreDeps,
  groups: readonly (readonly M[])[],
  race: DirRacePolicy,
  project: (member: M, measured: MeasuredMemberDir | undefined) => R | undefined,
  signal?: AbortSignal,
): Promise<R[][]> {
  const flat = groups.flatMap((group, groupIndex) => group.map((member) => ({ groupIndex, member })))
  const measured = await mapLimit(
    flat,
    16,
    async ({ member }) => project(member, await measureMemberDir(deps, member, race)),
    { ...(signal === undefined ? {} : { signal }) },
  )
  const buckets: R[][] = groups.map(() => [])
  flat.forEach(({ groupIndex }, index) => {
    const item = measured[index]
    const bucket = buckets[groupIndex]
    if (item !== undefined && bucket !== undefined) bucket.push(item)
  })
  return buckets
}

/** 把一组成员折成删除计划：`measureMembers` 之外**逐成员补账本归属**（`workspaceOf`）——executor 摘账本要用。 */
async function planMemberRemovals(
  deps: CoreDeps,
  members: readonly { readonly sessionId: string; readonly projectDir: string }[],
): Promise<PlannedMemberRemoval[]> {
  const measuredMembers = await measureMembers(deps, members, 'throw')
  return mapLimit(measuredMembers, 16, async (measured): Promise<PlannedMemberRemoval> => {
    const workspaceId = await deps.host.workspaceOf(measured.sessionId)
    return {
      sessionId: measured.sessionId,
      dir: measured.dir,
      bytes: measured.bytes,
      ...(workspaceId === undefined ? {} : { workspaceId }),
    }
  })
}

/** 回收站里的一条要删的行：目录、在不在、实测字节（缺席 = 0）。purge 与释放量预览都由它量。 */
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

/** 在册的中间节点已经离开宿主语料，从根未必还能找到它的盘上后代。每个在册成员都是查询起点。 */
function groupParentIds({ root, kids }: TrashGroupView): string[] {
  return [root.sessionId, ...kids.map((row) => row.sessionId)]
}

/** 一份 `subagentMembersOf` 读数按清册组分桶：排除全部清册 id、按 bare 全局去重（`firstByBare`）、
 *  同一个 bare id 只认遍历顺序里第一次出现的那条。判据与宿主读面无关，批级一次读与逐组读共用这一份。 */
function strandedBuckets(
  read: Record<string, readonly SubagentMember[]>,
  manifestIds: ReadonlySet<string>,
  groups: readonly (readonly string[])[],
): SubagentMember[][] {
  // 每条候选与它第一次出现的组号绑成一条记录；全局去重仍走 `firstByBare`——跨根共享的后代只算给先出现的组根。
  const flat: GroupedMember[] = []
  groups.forEach((parents, groupIndex) => {
    for (const parentId of parents) {
      for (const member of read[parentId] ?? []) {
        if (manifestIds.has(bareSessionId(member.sessionId))) continue
        flat.push({ sessionId: member.sessionId, projectDir: member.projectDir, member, groupIndex })
      }
    }
  })
  const out: SubagentMember[][] = groups.map(() => [])
  for (const entry of firstByBare(flat)) {
    const bucket = out[entry.groupIndex]
    // 组号来自 `groups.forEach` 的下标，必在界内；这一句只满足 `noUncheckedIndexedAccess`。
    if (bucket === undefined) {
      throw verbErrorText(
        'io',
        failureText('operation-failed', { cause: entry.member.sessionId }),
        `子会话分组越界：${entry.member.sessionId}`,
      )
    }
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
  return strandedBuckets(read, manifestIds, [parentIds])[0] ?? []
}

/** 外部仍有同名父时，宿主里的孩子不能随本插件副本清理。无后代的清单不必读取外部目录。 */
export async function unsharedDescendants(
  deps: CoreDeps,
  children: Record<string, readonly SubagentMember[]>,
  copies?: ExternalCopies,
  signal?: AbortSignal,
): Promise<Record<string, readonly SubagentMember[]>> {
  if (!Object.values(children).some((members) => members.length)) return children
  const { ids: retained, complete } = copies ?? (await externalCopyIds(deps.home, signal))
  if (!complete) return Object.fromEntries(Object.keys(children).map((id) => [id, []]))
  if (!retained.size) return children
  // 宿主只交扁平闭包。中间节点也可能有外部副本，单独查这些节点的后代，避免误删该分支。
  const shared = new Set<string>()
  for (const [id, members] of Object.entries(children)) {
    if (retained.has(bareSessionId(id))) continue
    for (const member of members) {
      if (retained.has(bareSessionId(member.sessionId))) shared.add(member.sessionId)
    }
  }
  const protectedIds = new Set(retained)
  if (shared.size) {
    const nested = await deps.host.subagentMembersOf([...shared])
    for (const id of shared) {
      if (!nested.available || !Object.hasOwn(nested.value, id))
        throw verbErrorText('io', failureText('integration-unavailable'), '无法核实外部副本的关联子会话')
      for (const member of nested.value[id] ?? []) protectedIds.add(bareSessionId(member.sessionId))
    }
  }
  return Object.fromEntries(
    Object.entries(children).map(([id, members]) => [
      id,
      protectedIds.has(bareSessionId(id))
        ? []
        : members.filter((member) => !protectedIds.has(bareSessionId(member.sessionId))),
    ]),
  )
}

/**
 * 盘上后代的选择判据（`/list` 与 purge 共用）：`subagentMembersOf` 一次问全部父，再按 `bareSessionId` **排除全部清册 id**，
 * 同一个 bare id 只认**遍历顺序里第一次**出现的那条（去重口径住 `firstByBare`）。语料看不见 ⇒ 每个根按空成员收（盘上残留留给 `GET /orphans`）。
 * 结果按传入的清册组原序分组、组内保持各父交回的顺序。
 *
 * **单行读数与单行回执可能差一条**：同一个 bare id 挂在两个组根下时，全局去重只把它算给第一个根；单独 purge 那一组时它仍算进那一组
 * ⇒ 那条的 `releaseBytes` 与 `freedBytes` 在共享后代上可以不等（全部可见行之和与 `/empty` 的回执仍相等）。数据有环或两代写法混杂才撞上。
 */
async function selectStrandedMembers(
  deps: CoreDeps,
  manifestIds: ReadonlySet<string>,
  groups: readonly (readonly string[])[],
  copies?: ExternalCopies,
  signal?: AbortSignal,
): Promise<SubagentMember[][]> {
  const read = await deps.host.subagentMembersOf([...new Set(groups.flat())])
  if (!read.available) return groups.map(() => [])
  return strandedBuckets(await unsharedDescendants(deps, read.value, copies, signal), manifestIds, groups)
}

/** 列表读的一组：只有计数与清册快照合计（O(行)），零递归 `sizeOfDir`。
 *  `strandedCount` 仍过一遍 `exists`（单次 stat、不递归），保住「盘上已删的幽灵后代不计数」的既有口径。 */
export interface GroupPlan extends TrashGroupView {
  /** 清册快照合计：父 + 在册孩子的 `sizeBytes`。**不是**盘上实测，也不是「可释放」。 */
  readonly groupBytes: number
  readonly subagentCount: number
  readonly strandedCount: number
}

/**
 * `/list` 的默认读：一行 = 一组的计数 + 清册快照合计。**不量盘**（零 `sizeOfDir`）；盘上后代只问一次
 * `exists` 判在不在。复杂度 O(行)，不随回收站内文件总数增长（ADR-0094）。
 */
export async function planGroups(
  deps: CoreDeps,
  rows: readonly TrashEntry[],
  groups: readonly TrashGroupView[],
): Promise<GroupPlan[]> {
  const manifestIds = manifestSessionIds(rows)
  const candidates = await selectStrandedMembers(deps, manifestIds, groups.map(groupParentIds))
  const strandedCounts = await mapLimit(candidates, VISIBLE_MEASURE_CONCURRENCY, async (members) => {
    let count = 0
    for (const member of members) {
      // 单次 exists：只要「还在不在」，不递归量尺寸（那是确认预览的事）。
      if (await deps.fs.exists(sessionDirForId(member.projectDir, member.sessionId, deps.home))) count += 1
    }
    return count
  })
  return groups.map(({ root, kids }, index) => ({
    root,
    kids,
    groupBytes: root.sizeBytes + kids.reduce((sum, kid) => sum + kid.sizeBytes, 0),
    subagentCount: kids.length,
    strandedCount: strandedCounts[index] ?? 0,
  }))
}

/** 释放量预览的一组：`releaseBytes` 是这一组**实测**会释放的字节；`members` 是测量读数（无账本归属格）。 */
export interface VisibleTrashGroup extends TrashGroupView {
  readonly trash: readonly PlannedTrashRow[]
  readonly members: readonly MeasuredMember[]
  readonly releaseBytes: number
  readonly subagentBytes: number
  readonly strandedBytes: number
  readonly strandedCount: number
}

/** 释放量预览的盘上测量预算：一次可能选中几百组、每组几百孩子，无界 `Promise.all`
 *  会把上千个 `exists` / `sizeOfDir` 挂起抢同一个盘；它与逐行读数的旋钮分家（那边是宿主投影读，同一个数没有同一条理由）。
 *  回收站行与组内孩子排同一条队列（≤8）；成员候选拍平成一张任务表另走一条（≤16），不叠出乘积并发。 */
const VISIBLE_MEASURE_CONCURRENCY = 8

/**
 * `/release-preview` 按选中的组实测回收站目录与成员目录，和 purge 共用测量逻辑（ADR-0094）。
 * 盘上后代经 `selectStrandedMembers` 选出；目录不在的成员不进 `members`。成员测量**零账本读**。
 * 回收站行/组内孩子有界 8、成员候选拍平有界 16；输出按 `groups` 原序（`mapLimit` 按 index 落位），首个失败原样抛。
 */
export async function measureGroups(
  deps: CoreDeps,
  rows: readonly TrashEntry[],
  groups: readonly TrashGroupView[],
  ids?: readonly string[],
  signal?: AbortSignal,
): Promise<VisibleTrashGroup[]> {
  signal?.throwIfAborted()
  const manifestIds = manifestSessionIds(rows)
  const selected = ids === undefined ? groups : selectGroupsByIds(groups, ids)
  const candidates = await selectStrandedMembers(deps, manifestIds, selected.map(groupParentIds), undefined, signal)
  signal?.throwIfAborted()
  const measured = await mapLimit(
    selected.flatMap(({ root, kids }) => [root, ...kids]),
    VISIBLE_MEASURE_CONCURRENCY,
    (entry) => measureTrashRow(deps, entry, 'absent'),
    { ...(signal === undefined ? {} : { signal }) },
  )
  // 拍平测：成员候选合成一张任务表走同一道上限（16），不叠成 8×16×sizeOfDir(16) 的乘积并发。
  const memberGroups = await measureMemberGroups<SubagentMember, MeasuredMember>(
    deps,
    candidates,
    'absent',
    (member, dir) =>
      dir === undefined ? undefined : { sessionId: member.sessionId, projectDir: member.projectDir, ...dir },
    signal,
  )
  let offset = 0
  return selected.map(({ root, kids }, index) => {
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

/** 按 id 选组：id 可以是组根或折进来的孩子，先映射到组根再去重；不在可见组里的 id 直接忽略
 *  （客户端按「无法测量」落，不把寻址失败当整次预览失败）。 */
function selectGroupsByIds(groups: readonly TrashGroupView[], ids: readonly string[]): readonly TrashGroupView[] {
  const rootOf = new Map<string, string>()
  for (const group of groups) {
    rootOf.set(group.root.id, group.root.id)
    for (const kid of group.kids) rootOf.set(kid.id, group.root.id)
  }
  const wanted = new Set(
    ids.flatMap((id) => {
      const root = rootOf.get(id)
      return root === undefined ? [] : [root]
    }),
  )
  return groups.filter((group) => wanted.has(group.root.id))
}

/** 一次永久删除的只读计划：哪些目录要删、各自实测多少字节、哪些会话要先摘归档集。`kind` 同时决定执行器在**删目录阶段**
 *  失败时交不交部分回执：`trash` 不带、`orphan` 带 `{removed, freedBytes, failedSessionId}`——回执与 `kind` 在生产里 1:1，
 *  所以由它派生，不另存一份会跟它漂移的字段。 */
export interface RemovalPlan {
  /** 仍有外部副本的会话保留投影。整批共用同一份集合。 */
  readonly externalCopies?: ExternalCopies
  readonly kind: 'trash' | 'orphan'
  readonly trash: readonly PlannedTrashRow[]
  readonly members: readonly PlannedMemberRemoval[]
  readonly unarchive: readonly string[]
  /** 计划量到的合计；成功回执的 freedBytes 只念它。 */
  readonly bytes: number
  /** 本组被删目录（附件候选来源）：批驱动交给 `beginBatchAttachmentCleanup`（一次批一扫）。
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
 * - `attachmentDirs` = 本组被删目录（附件候选来源），独占判定提到批级（`planBatchAttachmentRemoval` 一次扫描）。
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
  copies?: ExternalCopies,
): Promise<RemovalPlan> {
  // 步骤 tick（只加观测）：计划期量目录进门报 measuring。**只在写路径计划函数进门处报**——
  // `measureGroups` 与 `loadOrphanGroups` 是读路径共用面，读也在别人的在飞写记录上 tick 就是假进度。
  writeProgress.step('measuring')
  const externalCopies = copies ?? (await externalCopyIds(deps.home))
  const stranded =
    candidates ??
    (await selectStrandedMembers(deps, manifestIds, [targets.map((entry) => entry.sessionId)], externalCopies)).flat()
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
    externalCopies,
    trash,
    members,
    unarchive: [...new Set([...targets.map((entry) => entry.sessionId), ...members.map((member) => member.sessionId)])],
    bytes: totalBytes(trash) + totalBytes(members),
    attachmentDirs,
  }
}

/**
 * 第二波补跑面的附件候选目录（ADR-0070 决定 5）：一组**未来会删**的目录 = 行目录 + 盘上残离子会话目录。
 * 与 `planTrashRemoval` 的区别只是不过闸、不补账本：计划期被活体准入拒掉的组，它的挂起条目仍可能在第二波
 * 补跑成功；批级扫描必须提前把这批目录喂进去，否则它们的独占附件永远进不了尾的候选面。多喂不会多删——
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
  copies?: ExternalCopies,
): Promise<{ readonly dirs: readonly string[]; readonly complete: boolean }> {
  const dirs = targets.map((entry) => trashDirOf(entry.id, deps.home))
  try {
    const candidates = (
      await selectStrandedMembers(deps, manifestIds, [targets.map((entry) => entry.sessionId)], copies)
    ).flat()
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
  externalCopies?: ExternalCopies,
): Promise<RemovalPlan> {
  // 同 `planTrashRemoval`：写路径计划函数进门报 measuring（读路径扫描面不报，理由见那里）。
  writeProgress.step('measuring')
  await assertNoLive(
    deps.host,
    members.map((member) => member.sessionId),
  )
  const present = await planMemberRemovals(deps, members)
  return {
    kind: 'orphan',
    ...(externalCopies ? { externalCopies } : {}),
    trash: [],
    members: present,
    unarchive: [...new Set(members.map((member) => member.sessionId))],
    bytes: totalBytes(present),
    attachmentDirs: present.map((member) => member.dir),
  }
}
