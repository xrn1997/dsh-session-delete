/**
 * 永久删除的**只读计划**：测量目录 / 字节 / 账本归属、筛盘上后代、组计划与清册计划。
 * 计划函数不动盘；活体准入在计划阶段、任何写之前完成（首笔写前再复查一次，ADR-0027）。
 */
import { createHash } from 'node:crypto'
import { decodeSessionSegment } from '../../../shared/session-path.js'
import { entryWire, sessionDirForId, trashDirOf, type TrashEntry } from '../trash/entry.js'
import { visibleGroups, type TrashGroupView } from '../trash/groups.js'
import { isAbsentPath } from '../../adapters/ports/fs-port.js'
import type { SubagentMember } from '../../adapters/ports/host-port.js'
import { externalCopyIds, type ExternalCopies } from '../trash/external-sessions.js'
import { isMissing } from '../trash/attachments.js'
import { failureText, verbErrorText } from '../../errors.js'
import { batchRead } from '../domain/batch-read.js'
import { mapLimit } from '../domain/map-limit.js'
import { bareSessionId, firstByBare, sessionIdShapes } from '../domain/closure.js'
import type { CoreDeps, RemovalDeps } from '../../deps.js'
import { writeProgress } from './write-progress.js'
import { assertNoLive } from '../trash/live-admission.js'

export interface MeasuredMemberDir {
  readonly identity: string
  readonly dir: string
  readonly bytes: number
}

/** 列表不读工作区账本，只有删除计划需要记录原归属。 */
export interface PlannedMemberRemoval extends MeasuredMemberDir {
  readonly sessionId: string
  readonly workspaceId?: string
}

interface DirProbe {
  readonly identity: string | undefined
  readonly bytes: number
}

type DirRacePolicy = 'absent' | 'throw'

/** 先记录目录身份再量字节。递归量取时丢失子文件不代表根目录消失，
 * 删除计划必须再次核实根目录。预览可以把瞬时缺失视为空（ADR-0078）。 */
async function probeDir(deps: CoreDeps, dir: string, race: DirRacePolicy): Promise<DirProbe> {
  const identity = await deps.fs.dirIdentity(dir)
  if (identity === undefined) return { identity, bytes: 0 }
  try {
    return { identity, bytes: await deps.fs.sizeOfDir(dir) }
  } catch (error) {
    if (isMissing(error) && (race === 'absent' || !(await deps.fs.exists(dir))))
      return { identity: undefined, bytes: 0 }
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
  return probe.identity === undefined ? undefined : { dir, identity: probe.identity, bytes: probe.bytes }
}

/** 一条成员的**测量**读数：身份两格 + 目录 + 实测字节；没有账本归属格（归属只有 `delete` 动词才读）。 */
export interface MeasuredMember extends MeasuredMemberDir {
  readonly sessionId: string
  readonly projectDir: string
}

/** 只测量实存目录。附件候选面无需查询工作区。 */
async function measureMembers(deps: CoreDeps, members: readonly SubagentMember[]): Promise<MeasuredMember[]> {
  const results = await mapLimit(members, 16, async (member) => {
    const measured = await measureMemberDir(deps, member, 'throw')
    return measured ? { sessionId: member.sessionId, projectDir: member.projectDir, ...measured } : undefined
  })
  return results.filter((item) => item !== undefined)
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
  const measuredMembers = await measureMembers(deps, members)
  return mapLimit(measuredMembers, 16, async (measured): Promise<PlannedMemberRemoval> => {
    const workspaceId = await deps.host.workspaceOf(measured.sessionId)
    return {
      sessionId: measured.sessionId,
      dir: measured.dir,
      identity: measured.identity,
      bytes: measured.bytes,
      ...(workspaceId === undefined ? {} : { workspaceId }),
    }
  })
}

/** 释放量预览允许目录缺席，提交时必须能核实每条清册行。 */
export interface PlannedTrashRow extends DirProbe {
  readonly entry: TrashEntry
  readonly dir: string
}

async function measureTrashRow(deps: CoreDeps, entry: TrashEntry, race: DirRacePolicy): Promise<PlannedTrashRow> {
  const dir = trashDirOf(entry.id, deps.home)
  const probe = await probeDir(deps, dir, race)
  return { entry, dir, ...probe }
}

/** 一份清册快照里的会话 id 集（bare 归一）。批量面一次算好、多处复用，避免每个组重建一份 n 行的 Set。 */
export function manifestSessionIds(rows: readonly TrashEntry[]): ReadonlySet<string> {
  return new Set(rows.map((row) => bareSessionId(row.sessionId)))
}

/** 在册的中间节点已经离开宿主语料，从根未必还能找到它的盘上后代。每个在册成员都是查询起点。 */
function groupParentIds({ root, kids }: TrashGroupView): string[] {
  return [root.sessionId, ...kids.map((row) => row.sessionId)]
}

/** 一次确认覆盖一个组的全部后代。共享后代在各自组内可见，合计字节和实际删除时再跨组去重。 */
export function strandedMembersFrom(
  read: Record<string, readonly SubagentMember[]>,
  manifestIds: ReadonlySet<string>,
  parentIds: readonly string[],
): SubagentMember[] {
  return firstByBare(
    parentIds.flatMap((id) => read[id] ?? []).filter((member) => !manifestIds.has(bareSessionId(member.sessionId))),
  )
}

/** 仅扫描 sessions/<project>/<session> 两层目录名；跳过点目录与宿主原位删除残留（ARCHITECTURE.md §7）。 */
export async function listSessionDirs(
  deps: Pick<CoreDeps, 'fs' | 'home'>,
  signal?: AbortSignal,
): Promise<Map<string, Set<string>>> {
  signal?.throwIfAborted()
  const sessions = new Map<string, Set<string>>()
  const dir = `${deps.home}/sessions`
  if (!(await deps.fs.exists(dir))) return sessions
  const projects = (await deps.fs.listDirs(dir)).filter((project) => !project.startsWith('.'))
  await mapLimit(
    projects,
    8,
    async (project) => {
      const path = `${dir}/${project}`
      let names: string[]
      try {
        names = await deps.fs.listDirs(path)
      } catch (error) {
        if (isAbsentPath(error)) return
        throw error
      }
      for (const name of names) {
        if (name.includes('~deleting-')) continue
        for (const key of new Set([bareSessionId(name), bareSessionId(decodeSessionSegment(name))])) {
          if (!key) continue
          const paths = sessions.get(key) ?? new Set<string>()
          paths.add(`${path}/${name}`)
          sessions.set(key, paths)
        }
      }
    },
    { ...(signal === undefined ? {} : { signal }) },
  )
  return sessions
}

/** 外部或宿主原位/活体仍有同名父时，宿主里的孩子不能随本插件副本清理。无后代的清单不必读取目录。 */
export async function unsharedDescendants(
  deps: CoreDeps,
  children: Record<string, readonly SubagentMember[]>,
  manifestIds: ReadonlySet<string>,
  copies?: ExternalCopies,
  signal?: AbortSignal,
  unavailable?: Set<string>,
): Promise<Record<string, readonly SubagentMember[]>> {
  if (!Object.values(children).some((members) => members.length)) return children
  const { ids: externalIds, complete } = copies ?? (await externalCopyIds(deps.home, signal))
  if (!complete) return Object.fromEntries(Object.keys(children).map((id) => [id, []]))
  let activeSessions: Map<string, Set<string>>
  try {
    activeSessions = await listSessionDirs(deps, signal)
  } catch (error) {
    // 只有列表允许降级。读不清副本的组仍能恢复，但不能签发删除版本。
    if (!unavailable) throw error
    for (const [id, members] of Object.entries(children)) if (members.length) unavailable.add(id)
    return {}
  }
  const hasLive = (bare: string) => sessionIdShapes(bare).some((shape) => deps.host.hasLiveCopy(shape))
  const retained = new Set<string>(externalIds)
  // 单组预览或审批也可能经过另一组的同名宿主副本。保护范围与本次请求的组数无关。
  for (const bare of manifestIds) {
    if (activeSessions.has(bare) || hasLive(bare)) retained.add(bare)
  }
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

/** 一批只读一次语料。宿主不提供时只处理清册行，盘上残留留给孤儿检查。 */
async function selectStrandedMembers(
  deps: CoreDeps,
  manifestIds: ReadonlySet<string>,
  groups: readonly (readonly string[])[],
  copies?: ExternalCopies,
  signal?: AbortSignal,
  unavailable?: Set<string>,
): Promise<SubagentMember[][]> {
  const read = await deps.host.subagentMembersOf([...new Set(groups.flat())])
  if (!read.available) return groups.map(() => [])
  const children = await unsharedDescendants(deps, read.value, manifestIds, copies, signal, unavailable)
  return groups.map((parents) => strandedMembersFrom(children, manifestIds, parents))
}

/** 同一批已到达复核点的组共读一次，逐组只核对计划内后代，不能扩张删除范围。 */
export function strandedGuard(deps: RemovalDeps) {
  const read = batchRead(async (plans: readonly RemovalPlan[]) => {
    const parents = [...new Set(plans.flatMap((plan) => plan.trash.map(({ entry }) => entry.sessionId)))]
    const copies = plans[0]?.externalCopies
    if (plans.some((plan) => plan.externalCopies !== copies)) throw purgeChanged()
    const manifestIds = manifestSessionIds(await deps.ledger.raw())
    const snapshot = await deps.host.batchSessionSnapshot(parents)
    if (snapshot.status === 'ready') return unsharedDescendants(deps, snapshot.snapshot.members, manifestIds, copies)
    const result = await deps.host.subagentMembersOf(parents)
    if (!result.available) throw purgeChanged()
    return unsharedDescendants(deps, result.value, manifestIds, copies)
  })
  return async (plan: RemovalPlan) => {
    const children = await read(plan)
    const dirs = new Set<string>()
    for (const { entry } of plan.trash) {
      for (const member of children[entry.sessionId] ?? []) {
        dirs.add(sessionDirForId(member.projectDir, member.sessionId, deps.home))
      }
    }
    if (plan.members.some((member) => !dirs.has(member.dir))) throw purgeChanged()
  }
}

export type RemovalTarget = PlannedTrashRow | PlannedMemberRemoval

export function targetSession(row: RemovalTarget) {
  return 'entry' in row ? row.entry.sessionId : row.sessionId
}

/** 写前目录须仍是原件，清理孤儿后代时已删的根路径须仍为空缺。 */
export async function checkRemovalDir(
  deps: CoreDeps,
  plan: RemovalPlan,
  row: RemovalTarget,
  state: 'planned' | 'removed' = 'planned',
) {
  if ((await deps.fs.dirIdentity(row.dir)) === (state === 'removed' ? undefined : row.identity)) return
  if (plan.kind === 'trash') throw purgeChanged()
  throw verbErrorText(
    'not-found',
    failureText('session-missing', { id: targetSession(row) }),
    '孤儿会话目录已变化，请重新检查',
  )
}

export async function checkRemovalDirs(deps: CoreDeps, plan: RemovalPlan) {
  await mapLimit([...plan.trash, ...plan.members], DIRECTORY_CONCURRENCY, (row) => checkRemovalDir(deps, plan, row))
}

export const DIRECTORY_CONCURRENCY = 8

/** 浏览器只持有不透明的组版本。条目换代、成员变化和同路径换目录都要重新确认。 */
function purgeRevision(rows: readonly TrashEntry[], dirs: ReadonlyMap<string, string | undefined>): string {
  const entries = rows.map((row) => JSON.stringify([row.generation, entryWire(row)])).sort()
  const identities = Array.from(dirs, (pair) => JSON.stringify(pair)).sort()
  return createHash('sha256')
    .update(JSON.stringify([entries, identities]))
    .digest('base64url')
}

/** 将同一份清单的组版本按集合核对。客户端只需原样交回一个版本，不随站内条目数增长。 */
export function listRevision(revisions: (string | null)[]): string | null {
  if (revisions.includes(null)) return null
  return createHash('sha256').update(JSON.stringify(revisions.sort())).digest('base64url')
}

export function purgeChanged() {
  return verbErrorText('not-found', failureText('purge-changed'), '回收站内容或关联子会话已变化，请重新核对')
}

export function plannedDirectories(plan: RemovalPlan) {
  return new Map([...plan.trash, ...plan.members].map((row) => [row.dir, row.identity]))
}

export function checkPurgeRevision(plan: RemovalPlan, expected: string | undefined): void {
  if (
    plan.trash.some((row) => row.identity === undefined) ||
    purgeRevision(
      plan.trash.map((row) => row.entry),
      plannedDirectories(plan),
    ) !== expected
  )
    throw purgeChanged()
}

export function groupPaths(home: string, entries: readonly TrashEntry[], members: readonly SubagentMember[]) {
  return {
    entries,
    trash: entries.map((entry) => trashDirOf(entry.id, home)),
    members: members.map((member) => sessionDirForId(member.projectDir, member.sessionId, home)),
  }
}

type GroupPaths = ReturnType<typeof groupPaths>

export async function directoryIdentities(deps: CoreDeps, groups: readonly GroupPaths[], unreadable?: Set<string>) {
  const dirs = new Set(groups.flatMap((group) => [...group.trash, ...group.members]))
  return new Map(
    await mapLimit([...dirs], DIRECTORY_CONCURRENCY, async (dir) => {
      try {
        return [dir, await deps.fs.dirIdentity(dir)] as const
      } catch (error) {
        if (!unreadable) throw error
        unreadable.add(dir)
        return [dir, undefined] as const
      }
    }),
  )
}

export function versionOf(group: GroupPaths, identities: ReadonlyMap<string, string | undefined>) {
  const members = group.members.filter((dir) => identities.get(dir) !== undefined)
  const dirs = new Map([...group.trash, ...members].map((dir) => [dir, identities.get(dir)]))
  return { purgeRevision: purgeRevision(group.entries, dirs), strandedCount: members.length }
}

/** Agent 复用已经过调用者保护的同一批成员，审批前和入队后均使用与列表相同的判据。 */
export async function groupRevisions(
  deps: CoreDeps,
  targets: readonly { id: string; entries: readonly TrashEntry[]; members: readonly SubagentMember[] }[],
) {
  const groups = targets.map(({ id, entries, members }) => ({ id, ...groupPaths(deps.home, entries, members) }))
  const identities = await directoryIdentities(deps, groups)
  return new Map(groups.map((group) => [group.id, versionOf(group, identities).purgeRevision]))
}

export interface GroupPlan extends TrashGroupView {
  readonly purgeRevision: string | null
  /** 清册快照合计：父 + 在册孩子的 `sizeBytes`。**不是**盘上实测，也不是「可释放」。 */
  readonly groupBytes: number
  readonly subagentCount: number
  readonly strandedCount: number
}

/** 每个目录只读取一次身份，大小取清册，无递归遍历（ADR-0094）。 */
export async function planGroups(
  deps: CoreDeps,
  rows: readonly TrashEntry[],
  groups: readonly TrashGroupView[],
): Promise<GroupPlan[]> {
  const manifestIds = manifestSessionIds(rows)
  const uncertain = new Set<string>()
  const candidates = await selectStrandedMembers(
    deps,
    manifestIds,
    groups.map(groupParentIds),
    undefined,
    undefined,
    uncertain,
  )
  const paths = groups.map(({ root, kids }, index) => ({
    root,
    kids,
    ...groupPaths(deps.home, [root, ...kids], candidates[index] ?? []),
  }))
  const unreadable = new Set<string>()
  const identities = await directoryIdentities(deps, paths, unreadable)
  return paths.map((group) => {
    const { root, kids } = group
    const unavailable =
      group.entries.some((entry) => uncertain.has(entry.sessionId)) ||
      group.trash.some((dir) => identities.get(dir) === undefined) ||
      group.members.some((dir) => unreadable.has(dir))
    return {
      root,
      kids,
      ...(unavailable ? { purgeRevision: null, strandedCount: 0 } : versionOf(group, identities)),
      groupBytes: root.sizeBytes + kids.reduce((sum, kid) => sum + kid.sizeBytes, 0),
      subagentCount: kids.length,
    }
  })
}

/** 按清单顺序分摊实际字节。共用后代只计量一次，每个组版本仍包含自己的完整成员。 */
export async function measureGroups(
  deps: CoreDeps,
  rows: readonly TrashEntry[],
  groups: readonly TrashGroupView[],
  ids?: readonly string[],
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const manifestIds = manifestSessionIds(rows)
  const selected = ids === undefined ? groups : selectGroupsByIds(groups, ids)
  const candidates = await selectStrandedMembers(deps, manifestIds, selected.map(groupParentIds), undefined, signal)
  signal?.throwIfAborted()
  const measured = await mapLimit(
    selected.flatMap(({ root, kids }) => [root, ...kids]),
    DIRECTORY_CONCURRENCY,
    (entry) => measureTrashRow(deps, entry, 'absent'),
    { ...(signal === undefined ? {} : { signal }) },
  )
  // 拍平测：成员候选合成一张任务表走同一道上限（16），不叠成 8×16×sizeOfDir(16) 的乘积并发。
  const seen = new Set<string>()
  const memberGroups = await measureMemberGroups<SubagentMember, MeasuredMember>(
    deps,
    candidates.map((group) =>
      group.filter((member) => {
        const bare = bareSessionId(member.sessionId)
        if (seen.has(bare)) return false
        seen.add(bare)
        return true
      }),
    ),
    'absent',
    (member, dir) =>
      dir === undefined ? undefined : { sessionId: member.sessionId, projectDir: member.projectDir, ...dir },
    signal,
  )
  const identities = new Map([...measured, ...memberGroups.flat()].map((row) => [row.dir, row.identity]))
  let offset = 0
  return selected.map(({ root, kids }, index) => {
    const group = groupPaths(deps.home, [root, ...kids], candidates[index] ?? [])
    const trash = measured.slice(offset, offset + group.entries.length)
    offset += trash.length
    const { purgeRevision } = versionOf(group, identities)
    return { id: root.id, bytes: totalBytes(trash) + totalBytes(memberGroups[index] ?? []), purgeRevision }
  })
}

/** 按 id 选组：id 可以是组根或折进来的孩子，先映射到组根再去重；不在可见组里的 id 直接忽略
 *  调用方可以据此识别需要重新确认的组。 */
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

/** 永久删除的只读计划基面。附件对象由批尾单独复核与结算。 */
interface RemovalPlanBase {
  /** 仍有外部副本的会话保留投影。整批共用同一份集合。 */
  readonly externalCopies?: ExternalCopies
  readonly trash: readonly PlannedTrashRow[]
  readonly members: readonly PlannedMemberRemoval[]
  readonly unarchive: readonly string[]
  /** 计划合计。回执按实际移出和物理清理结果分别结算。 */
  readonly bytes: number
  /** 供批级附件扫描汇总的候选目录。 */
  readonly attachmentDirs: readonly string[]
}

/** 回收站条目连同盘上后代的删除计划。 */
export interface TrashRemovalPlan extends RemovalPlanBase {
  readonly kind: 'trash'
}

/** 无主子会话清理的复核句柄；复查时在语料中补回本轮已删的后代。 */
export type RemovalRecheck = (removed?: readonly string[]) => Promise<void>

/** 由计划好的成员目录生成复核句柄；孤儿计划在构造时就把复核绑进类型，执行器无需运行期再判缺。 */
export type OrphanPlanCheck = (members: readonly PlannedMemberRemoval[]) => RemovalRecheck

/** 无主子会话的删除计划：复核不变量随计划一起携带。 */
export interface OrphanRemovalPlan extends RemovalPlanBase {
  readonly kind: 'orphan'
  readonly recheck: RemovalRecheck
}

/** 永久删除的只读计划。附件对象由批尾单独复核与结算。 */
export type RemovalPlan = TrashRemovalPlan | OrphanRemovalPlan

function totalBytes(items: readonly { readonly bytes: number }[]): number {
  return items.reduce((total, item) => total + item.bytes, 0)
}

/** 清空只量一次全表。用同一份计划中的实存目录核对每个可见组，任一变化都不开始写。 */
export async function planEmpty(
  deps: CoreDeps,
  rows: readonly TrashEntry[],
  expected: string,
): Promise<TrashRemovalPlan> {
  const groups = visibleGroups(rows)
  const known = manifestSessionIds(rows)
  const copies = await externalCopyIds(deps.home)
  const candidates = await selectStrandedMembers(deps, known, groups.map(groupParentIds), copies)
  const plan = await planTrashRemoval(deps, rows, rows, known, firstByBare(candidates.flat()), copies)
  if (plan.trash.some((row) => row.identity === undefined)) throw purgeChanged()
  const identities = plannedDirectories(plan)
  const revisions = groups.map(({ root, kids }, index) => {
    const group = groupPaths(deps.home, [root, ...kids], candidates[index] ?? [])
    return versionOf(group, identities).purgeRevision
  })
  if (listRevision(revisions) !== expected) throw purgeChanged()
  return plan
}

/** 共享后代的组在同一串行链上。前组真删掉的目录不再认领，失败未删的由后组接手。 */
export function remainingPlan<P extends RemovalPlan>(plan: P, removed?: ReadonlySet<string>): P {
  if (!removed?.size || !plan.members.some((member) => removed.has(member.dir))) return plan
  const members = plan.members.filter((member) => !removed.has(member.dir))
  const next: P = {
    ...plan,
    members,
    unarchive: [
      ...new Set([...plan.trash.map((row) => row.entry.sessionId), ...members.map((member) => member.sessionId)]),
    ],
    attachmentDirs: plan.attachmentDirs.filter((dir) => !removed.has(dir)),
    bytes: totalBytes(plan.trash) + totalBytes(members),
  }
  return next
}

/**
 * purge 的删除计划：`targets` 由调用方按组语义选好，这里只量、只筛、只查活体。**计划函数是执行前的第一道闸**——
 * 计划与第一笔写之间的窗口由 `executeRemoval` 在首笔写前复查。
 *
 * - `trash` 按 targets 原序逐个实测（目录缺席时身份为空，HTTP 永久删除拒绝这一组）；盘上后代经 `selectStrandedMembers` 选出。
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
): Promise<TrashRemovalPlan> {
  // 步骤 tick（只加观测）：计划期量目录进门报 measuring。**只在写路径计划函数进门处报**——
  // `measureGroups` 与 `loadOrphanGroups` 是读路径共用面，读也在别人的在飞写记录上 tick 就是假进度。
  writeProgress.step('measuring')
  const externalCopies = copies ?? (await externalCopyIds(deps.home))
  const stranded =
    candidates ??
    (await selectStrandedMembers(deps, manifestIds, [targets.map((entry) => entry.sessionId)], externalCopies)).flat()
  // 在量目录和任何写入前，先核对整组及盘上后代的活动。
  await assertNoLive(deps.host, [
    ...targets.map((entry) => entry.sessionId),
    ...stranded.map((member) => member.sessionId),
  ])
  // 批量 purge 的 targets 可能一次上百条：盘上测量同样走那份有界预算，不拿宿主并发换自己的省事。
  const trash = await mapLimit(targets, DIRECTORY_CONCURRENCY, (entry) => measureTrashRow(deps, entry, 'throw'))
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
    const members = await measureMembers(deps, candidates)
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
 */
export async function planOrphanRemoval(
  deps: CoreDeps,
  members: readonly { readonly sessionId: string; readonly projectDir: string }[],
  check: OrphanPlanCheck,
  externalCopies?: ExternalCopies,
): Promise<OrphanRemovalPlan> {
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
    recheck: check(present),
  }
}
