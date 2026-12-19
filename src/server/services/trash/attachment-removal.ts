/**
 * 附件独占计划与执行：批级候选、剩余引用复核、逐对象删除。
 */
import { failureText, type FailureText } from '../../../shared/failure-text.js'
import { ATTACHMENT_SKIPPED_SEPARATOR } from '../../../shared/wire.js'
import { attachmentPathOf, isMissing } from './attachment-refs.js'
import {
  imageIdsOfDir,
  remainingRefsFailClosed,
  type AttachmentReadDeps,
  type AttachmentRemovalDeps,
  type PlannedImageRemoval,
} from './attachment-scan.js'

export interface ImageRemovalPlan {
  entries: readonly PlannedImageRemoval[]
  bytes: number
  skipped?: string
  /** 与 `skipped` **同序**的结构化原因：`skipped` 是合计句（诊断与旧客户端用），码让浏览器半按语言重拼；
   *  两格必须成对给出，客户端按「`raw` 拼回去等于 `skipped`」对齐，缺一就整体退回原文。
   *  这里用强类型（不是线上那一格的 `unknown`）：计划层知道每个码是自己在册的，宽松只发生在过线之后。 */
  skipReasons?: RemovalSkipReason[]
}

/** 一条结构化跳过原因：原文供旧客户端与诊断，码 + 参数供浏览器半按语言出话。 */
export interface RemovalSkipReason {
  readonly raw: string
  readonly text: FailureText
}

/** 计划期/复核期收集的结构化跳过原因；`skipped` 合计句从同一份数组派生，两格不可能对不上。 */
type SkipReasons = RemovalSkipReason[]

/** 合计句：只在真有原因时给（缺席 = 没有任何东西被跳过），与 `skipReasons` 同源。 */
function skippedOf(reasons: SkipReasons): string | undefined {
  return reasons.length === 0 ? undefined : reasons.map((reason) => reason.raw).join(ATTACHMENT_SKIPPED_SEPARATOR)
}

/** 候选日志读不出的 skip 原因句：计划面的合计与批驱动的 per-group 拆分（`src/server/services/verbs/batch-shared.ts` 的读数合成）都念它——
 *  同一句只许一个家，两处各写各的措辞会让同一批回执里长出两种说法。 */
export function unreadableCandidatesReason(count: number): string {
  return `${count} 个被删会话日志读不出`
}

/** 附件对象 stat 读不出的 skip 原因句：同上，合计（计划面）与逐组（批驱动合成）共用这一家。 */
export function unreadableObjectsReason(count: number): string {
  return `${count} 个附件对象读不出`
}

/** 执行期复核读不出剩余引用源的 fail-closed 原因：复核结果按 `recheckSkipped` 结构化交回，
 *  批驱动合成 per-id 读数**不拿原文子串当判据**（认不出就等于把 fail-closed 的用户可见落点丢了，ADR-0041）。 */
const RECHECK_SKIP_REASON = '读不到剩余引用源，无法复核独占'

/** 批级附件计划的一组：`id` 是这一组在批里的身份（purge 按条目 id、orphan-clean 按根 id），`dirs` 是本组被删目录。 */
export interface BatchAttachmentGroup {
  readonly id: string
  readonly dirs: readonly string[]
}

/** 一批一份的独占计划：`plan` 全批一份（候选 ∪ + **一次**剩余引用扫描），`byGroup` 是候选 → 组的映射——
 *  只收进 `plan.entries` 的对象，且对象单归属（一个对象只出现在一个组的集合里）。 */
export interface BatchAttachmentPlan {
  readonly plan: ImageRemovalPlan
  readonly byGroup: ReadonlyMap<string, ReadonlySet<string>>
  /** 每组候选日志读不出的次数：skipped 按组归因——随自己组的回执落（成功回执的 `value.attachments` 或失败信封的
   *  `error.details.attachments`），不串台（ADR-0070 边界）。 */
  readonly unreadableCandidatesByGroup: ReadonlyMap<string, number>
  /** 每组 stat 读不出的附件对象数（按 `owner` 的单归属记）：同样是逐组归因，不进 `sharedSkipped`。 */
  readonly unreadableObjectsByGroup: ReadonlyMap<string, number>
  /** 全批共享的 skip 原因：只有「剩余引用证明失败」这一种——候选与对象的读不出都逐组记。 */
  readonly sharedSkipped?: string
  /** 计划期确实发现过候选图片 id 的组（按 `group.id`；空集 = 没有任何组有候选）：`sharedSkipped` 提前
   *  返回时 `byGroup` 为空，合成层用这格把全批证明失败只落到真正有候选图的组，不误挂 `absent` 或无图组。 */
  readonly candidateGroupIds: ReadonlySet<string>
  /** 扫描时确认在场的目录；第二波只按路径 membership 放行不够，缺席时读成空集不算扫过。 */
  readonly presentDirs: ReadonlySet<string>
}

/**
 * 批级独占计划：候选 = 各组被删目录日志里的图片 id（逐组 `imageIdsOfDir`）；剩余引用 = 活动会话 + 全部未删
 * `session-trash` 目录 + storages/cache，**全批只扫一趟**（排除面 = 全部被删目录）。剩余引用源读不出 ⇒ 整体跳过；
 * 候选日志读不出 / 附件对象 stat 失败 ⇒ 只跳过那一部分，其余照常。
 * 对象单归属：一个对象被多组候选命中时只归**第一组**（组序先到先得）——批尾拆回逐条读数时批内相加才不双计。
 * 同 id 的两组按**并集**合并候选（调用点保证 id 唯一；重复时丢后一组等于静默漏删，宁可合并不静默）。
 */
export async function planBatchImageAttachmentRemoval(
  deps: AttachmentReadDeps,
  groups: readonly BatchAttachmentGroup[],
): Promise<BatchAttachmentPlan> {
  const candidatesByGroup = new Map<string, Set<string>>()
  const unreadableCandidatesByGroup = new Map<string, number>()
  const presentDirs = new Set<string>()
  const readsByDir = new Map<string, Awaited<ReturnType<typeof imageIdsOfDir>>>()
  let unreadableCandidates = 0
  for (const group of groups) {
    const ids = new Set<string>()
    let groupUnreadable = 0
    for (const dir of new Set(group.dirs)) {
      let read = readsByDir.get(dir)
      const firstRead = read === undefined
      if (read === undefined) {
        read = await imageIdsOfDir(deps, dir)
        readsByDir.set(dir, read)
      }
      if (read.present) presentDirs.add(dir)
      if (read.unreadable !== undefined) {
        if (firstRead) unreadableCandidates += 1
        groupUnreadable += 1
        continue
      }
      for (const id of read.ids) ids.add(id)
    }
    if (groupUnreadable > 0) {
      unreadableCandidatesByGroup.set(group.id, (unreadableCandidatesByGroup.get(group.id) ?? 0) + groupUnreadable)
    }
    const previous = candidatesByGroup.get(group.id)
    if (previous === undefined) candidatesByGroup.set(group.id, ids)
    else for (const id of ids) previous.add(id)
  }

  const skipReasons: SkipReasons = []
  if (unreadableCandidates > 0)
    skipReasons.push({
      raw: unreadableCandidatesReason(unreadableCandidates),
      text: failureText('cleanup-logs', { count: unreadableCandidates }),
    })

  const unreadableObjectsByGroup = new Map<string, number>()
  const candidateGroupIds = new Set<string>()
  const candidates = new Set<string>()
  for (const [groupId, ids] of candidatesByGroup) {
    if (ids.size > 0) candidateGroupIds.add(groupId)
    for (const id of ids) candidates.add(id)
  }
  if (candidates.size === 0) {
    const skipped = skippedOf(skipReasons)
    return {
      plan: {
        entries: [],
        bytes: 0,
        ...(skipped === undefined ? {} : { skipped, skipReasons }),
      },
      byGroup: new Map(),
      unreadableCandidatesByGroup,
      unreadableObjectsByGroup,
      candidateGroupIds,
      presentDirs,
    }
  }

  const excludeDirs = groups.flatMap((group) => [...group.dirs])
  const scanned = await remainingRefsFailClosed(deps, excludeDirs, '读不到剩余引用源，无法证明独占')
  if (!scanned.ok) {
    // 计划期候选读不出与证明失败说的不是同一件事，合计句都保留（ADR-0041 决定 4）。
    const reasons: SkipReasons = [...skipReasons, { raw: scanned.reason, text: failureText('cleanup-proof') }]
    // 这里 `reasons` 至少含 shared 那一条，合计句一定有值。
    const skipped = skippedOf(reasons) ?? scanned.reason
    return {
      plan: { entries: [], bytes: 0, skipped, skipReasons: reasons },
      byGroup: new Map(),
      unreadableCandidatesByGroup,
      unreadableObjectsByGroup,
      candidateGroupIds,
      presentDirs,
      sharedSkipped: scanned.reason,
    }
  }
  const remaining = scanned.refs

  // 对象单归属（组序先到先得）：一个对象多组候选命中时只有第一个组拿得到它的读数。
  const owner = new Map<string, string>()
  for (const group of groups) {
    for (const id of candidatesByGroup.get(group.id) ?? []) {
      if (!owner.has(id)) owner.set(id, group.id)
    }
  }

  const entries: PlannedImageRemoval[] = []
  const byGroup = new Map<string, Set<string>>()
  let bytes = 0
  let unreadableObjects = 0
  for (const id of candidates) {
    if (remaining.ids.has(id)) continue
    const path = attachmentPathOf(deps.home, 'image', id)
    try {
      const stat = await deps.fs.statFile(path)
      entries.push({ id, path, bytes: stat.size })
      bytes += stat.size
      const groupId = owner.get(id)
      if (groupId !== undefined) {
        const owned = byGroup.get(groupId) ?? new Set<string>()
        owned.add(id)
        byGroup.set(groupId, owned)
      }
    } catch (error) {
      // 对象已经不在：没有可删的字节，也不算失败。别的 stat 失败（权限/盘挂）**不是"不在"**：这一件这次没敢删，
      // 按单归属记进**它自己的组**（`unreadableObjectsByGroup`），合计句进 `skipped`——逐组归因不串台（ADR-0070）。
      if (!isMissing(error)) {
        unreadableObjects += 1
        const groupId = owner.get(id)
        if (groupId !== undefined) {
          unreadableObjectsByGroup.set(groupId, (unreadableObjectsByGroup.get(groupId) ?? 0) + 1)
        }
      }
    }
  }
  if (unreadableObjects > 0)
    skipReasons.push({
      raw: unreadableObjectsReason(unreadableObjects),
      text: failureText('cleanup-objects', { count: unreadableObjects }),
    })
  const skipped = skippedOf(skipReasons)
  return {
    plan: {
      entries,
      bytes,
      ...(skipped === undefined ? {} : { skipped, skipReasons }),
    },
    byGroup,
    unreadableCandidatesByGroup,
    unreadableObjectsByGroup,
    candidateGroupIds,
    presentDirs,
  }
}

/** 复核结果：`plan` 是这一刻仍无引用的那一份；`recheckSkipped` 只在**复核读不出**剩余引用源时给——
 *  批驱动合成 per-id 读数按这格结构化地认领原因，不拿 `skipped` 原文子串当判据。 */
export interface RecheckedRemovalPlan {
  readonly plan: ImageRemovalPlan
  readonly recheckSkipped?: string
}

/**
 * 执行期复核：计划与真删对象之间隔着一整趟目录删除（秒级），这期间别的会话可能把同一张图（内容寻址 ⇒ 同一个 sha256 id）再引用一次，
 * 或派生存储新写一条引用。计划是数据、会过期：删对象之前用同一套剩余引用扫描再判一次，**只删这一刻仍无引用的那些**（ADR-0041）。
 *
 * 调用时机：会话 / 回收站目录已经删掉之后、`executeImageAttachmentRemoval` 之前——扫到的就是真正的"剩余"。读不出照旧 fail closed：回空计划 + `skipped`。
 * 空计划直接返回（不为零删付一次全 home 扫描）。
 */
export async function recheckImageRemovalExclusivity(
  deps: AttachmentReadDeps,
  plan: ImageRemovalPlan,
): Promise<RecheckedRemovalPlan> {
  if (plan.entries.length === 0) return { plan }
  const scanned = await remainingRefsFailClosed(deps, [], RECHECK_SKIP_REASON)
  if (!scanned.ok) {
    // 计划期的 `skipped` 不丢：两条原因说的不是同一件事（候选日志读不出 / 复核读不出），上屏时二选一等于替用户藏掉一条（ADR-0041 决定 4）。
    const skipped =
      plan.skipped === undefined ? scanned.reason : `${plan.skipped}${ATTACHMENT_SKIPPED_SEPARATOR}${scanned.reason}`
    const recheckReason = { raw: scanned.reason, text: failureText('cleanup-recheck') }
    const skipReasons =
      plan.skipReasons !== undefined
        ? [...plan.skipReasons, recheckReason]
        : plan.skipped === undefined
          ? [recheckReason]
          : undefined
    return {
      plan: { entries: [], bytes: 0, skipped, ...(skipReasons === undefined ? {} : { skipReasons }) },
      recheckSkipped: scanned.reason,
    }
  }
  const remaining = scanned.refs
  const entries = plan.entries.filter((entry) => !remaining.ids.has(entry.id))
  const bytes = entries.reduce((total, entry) => total + entry.bytes, 0)
  return {
    plan: {
      entries,
      bytes,
      ...(plan.skipped === undefined ? {} : { skipped: plan.skipped }),
      ...(plan.skipReasons === undefined ? {} : { skipReasons: plan.skipReasons }),
    },
  }
}

/**
 * 逐文件删；ENOENT 由端口的 `force` 吞掉；其他错误计数并继续。删除动作只认「`home` + `id` 自己推导出来的那一条路径」：
 * 计划是数据，手搭的/被改过的条目只要路径与推导不一致就拒绝（计数为失败，不删），源文件因此没有删除入口。
 * `failedIds` 逐个点名失败对象：批尾按组归失败读数要用（`failed` 计数保留）。
 */
export async function executeImageAttachmentRemoval(
  deps: AttachmentRemovalDeps,
  plan: ImageRemovalPlan,
): Promise<{ removed: number; freedBytes: number; failed: number; failedIds: readonly string[] }> {
  let removed = 0
  let freedBytes = 0
  let failed = 0
  const failedIds: string[] = []
  for (const entry of plan.entries) {
    let derived: string
    try {
      derived = attachmentPathOf(deps.home, 'image', entry.id)
    } catch (error) {
      failed += 1
      failedIds.push(entry.id)
      console.warn(`附件清理拒绝：计划条目的 id 形状不对：${entry.id}`, error)
      continue
    }
    if (derived !== entry.path) {
      failed += 1
      failedIds.push(entry.id)
      console.warn(`附件清理拒绝：计划路径与 id 推导不一致：${entry.id}`, entry.path)
      continue
    }
    try {
      await deps.fs.removeFile(derived)
      removed += 1
      freedBytes += entry.bytes
    } catch (error) {
      failed += 1
      failedIds.push(entry.id)
      console.warn(`附件清理失败：${entry.id}`, error)
    }
  }
  return { removed, freedBytes, failed, failedIds }
}

/** 两条清理路径共用最后一次独占判定。目录搬移、图片桶枚举和 stat 都必须在此之前完成。 */
export async function removeUnreferencedImages(deps: AttachmentRemovalDeps, candidates: ImageRemovalPlan) {
  const rechecked = await recheckImageRemovalExclusivity(deps, candidates)
  const run = await executeImageAttachmentRemoval(deps, rechecked.plan)
  return { ...rechecked, run }
}
