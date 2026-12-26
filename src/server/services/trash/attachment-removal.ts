/**
 * 附件独占计划与执行：批级候选、剩余引用复核、逐对象删除。
 */
import { failureText, type FailureText } from '../../../shared/failure-text.js'
import { ATTACHMENT_SKIPPED_SEPARATOR, type AttachmentCleanupWire } from '../../../shared/wire.js'
import { mapLimit } from '../domain/map-limit.js'
import { clearRequestImageCache } from './attachment-cache.js'
import {
  attachmentKeyOf,
  attachmentPathOf,
  hasAttachmentRef,
  isMissing,
  parseAttachmentKey,
} from './attachment-refs.js'
import { assertStorePath, listFileAliasPaths, probeAttachmentObject } from './attachment-store.js'
import {
  attachmentIdsOfDir,
  remainingRefsFailClosed,
  type AttachmentReadDeps,
  type AttachmentRemovalDeps,
  type PlannedAttachmentRemoval,
} from './attachment-scan.js'

export interface AttachmentRemovalPlan {
  entries: readonly PlannedAttachmentRemoval[]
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

/** 候选日志读不出的 skip 原因句：计划面的合计与批级句柄的 per-group 拆分（本文件 `beginBatchAttachmentCleanup` 的 `settle`）都念它——
 *  同一句只许一个家，两处各写各的措辞会让同一批回执里长出两种说法。 */
export function unreadableCandidatesReason(count: number): string {
  return `${count} 个被删会话日志读不出`
}

/** 附件对象 stat 读不出的 skip 原因句：同上，合计（计划面）与逐组拆分（本文件 `beginBatchAttachmentCleanup`）共用这一家。 */
export function unreadableObjectsReason(count: number): string {
  return `${count} 个附件对象读不出`
}

/** 执行期复核读不出剩余引用源的 fail-closed 原因：复核结果按 `recheckSkipped` 结构化交回，
 *  批级句柄合成 per-id 读数**不拿原文子串当判据**（认不出就等于把 fail-closed 的用户可见落点丢了，ADR-0041）。 */
const RECHECK_SKIP_REASON = '读不到剩余引用源，无法复核独占'

/** 批级附件计划的一组：`id` 是这一组在批里的身份（purge 按条目 id、orphan-clean 按根 id），`dirs` 是本组被删目录。 */
export interface BatchAttachmentGroup {
  readonly id: string
  readonly dirs: readonly string[]
}

/** 一批一份的独占计划：`plan` 全批一份（候选 ∪ + **一次**剩余引用扫描），`byGroup` 是候选 → 组的映射——
 *  只收进 `plan.entries` 的对象，且对象单归属（一个对象只出现在一个组的集合里）。键带 kind（图片与普通文件
 *  是两个内容寻址 store，同一个 sha256 可以同时存在两边）。 */
export interface BatchAttachmentPlan {
  readonly plan: AttachmentRemovalPlan
  readonly byGroup: ReadonlyMap<string, ReadonlySet<string>>
  /** 每组候选日志读不出的次数：skipped 按组归因——随自己组的回执落（成功回执的 `value.attachments` 或失败信封的
   *  `error.details.attachments`），不串台（ADR-0070 边界）。 */
  readonly unreadableCandidatesByGroup: ReadonlyMap<string, number>
  /** 每组 stat / 别名枚举读不出的附件对象数（按 `owner` 的单归属记）：同样是逐组归因，不进 `sharedSkipped`。 */
  readonly unreadableObjectsByGroup: ReadonlyMap<string, number>
  /** 全批共享的 skip 原因：只有「剩余引用证明失败」这一种——候选与对象的读不出都逐组记。 */
  readonly sharedSkipped?: string
  /** 计划期确实发现过候选附件 id 的组（按 `group.id`；空集 = 没有任何组有候选）：`sharedSkipped` 提前
   *  返回时 `byGroup` 为空，批级句柄 `settle` 用这格把全批证明失败只落到真正有候选的组，不误挂 `absent` 或无候选组。 */
  readonly candidateGroupIds: ReadonlySet<string>
  /** 扫描时确认在场的目录；第二波只按路径 membership 放行不够，缺席时读成空集不算扫过。 */
  readonly presentDirs: ReadonlySet<string>
}

/**
 * 批级独占计划：候选 = 各组被删目录日志里的图片 / 普通文件 id（逐组 `attachmentIdsOfDir`）；剩余引用 = 活动会话
 * （含宿主活体语料读出的未落盘事件）+ 全部 `sessions/` 日志 + 全部未删 `session-trash` 目录，**全批只扫一趟**
 * （排除面 = 全部被删目录）。宿主没有会话语料读面时回退旧的 storages/cache JSON 保守扫描。剩余引用源读不出 ⇒ 整体跳过；
 * 候选日志读不出 / 附件对象 stat 或别名枚举失败 ⇒ 只跳过那一部分，其余照常。
 * 对象单归属：一个对象被多组候选命中时只归**第一组**（组序先到先得）——批尾拆回逐条读数时批内相加才不双计。
 * 同 id 的两组按**并集**合并候选（调用点保证 id 唯一；重复时丢后一组等于静默漏删，宁可合并不静默）。
 */
export async function planBatchAttachmentRemoval(
  deps: AttachmentReadDeps,
  groups: readonly BatchAttachmentGroup[],
): Promise<BatchAttachmentPlan> {
  const candidatesByGroup = new Map<string, Set<string>>()
  const unreadableCandidatesByGroup = new Map<string, number>()
  const presentDirs = new Set<string>()
  const uniqueDirs = [...new Set(groups.flatMap((group) => group.dirs))]
  const dirResults = await mapLimit(uniqueDirs, 8, async (dir) => ({ dir, read: await attachmentIdsOfDir(deps, dir) }))
  const readsByDir = new Map(dirResults.map(({ dir, read }) => [dir, read]))
  const countedUnreadableDirs = new Set<string>()
  let unreadableCandidates = 0
  for (const group of groups) {
    const keys = new Set<string>()
    let groupUnreadable = 0
    for (const dir of new Set(group.dirs)) {
      const read = readsByDir.get(dir)
      if (read === undefined) continue
      if (read.present) presentDirs.add(dir)
      if (read.unreadable !== undefined) {
        if (!countedUnreadableDirs.has(dir)) {
          countedUnreadableDirs.add(dir)
          unreadableCandidates += 1
        }
        groupUnreadable += 1
        continue
      }
      for (const id of read.refs.images) keys.add(attachmentKeyOf('image', id))
      if (deps.attachmentScope !== 'images') {
        for (const id of read.refs.files) keys.add(attachmentKeyOf('file', id))
      }
    }
    if (groupUnreadable > 0) {
      unreadableCandidatesByGroup.set(group.id, (unreadableCandidatesByGroup.get(group.id) ?? 0) + groupUnreadable)
    }
    const previous = candidatesByGroup.get(group.id)
    if (previous === undefined) candidatesByGroup.set(group.id, keys)
    else for (const key of keys) previous.add(key)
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
  for (const [groupId, keys] of candidatesByGroup) {
    if (keys.size > 0) candidateGroupIds.add(groupId)
    for (const key of keys) candidates.add(key)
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
    for (const key of candidatesByGroup.get(group.id) ?? []) {
      if (!owner.has(key)) owner.set(key, group.id)
    }
  }

  const unreferenced: Array<{ readonly key: string; readonly kind: 'image' | 'file'; readonly id: string }> = []
  for (const key of candidates) {
    const parsed = parseAttachmentKey(key)
    if (parsed === undefined) continue
    if (hasAttachmentRef(remaining.refs, parsed.kind, parsed.id)) continue
    unreferenced.push({ key, kind: parsed.kind, id: parsed.id })
  }
  const probedResults = await mapLimit(unreferenced, 16, async (item) => {
    try {
      return { ok: true as const, item, probed: await probeAttachmentObject(deps, item.kind, item.id) }
    } catch (error) {
      return { ok: false as const, item, error }
    }
  })

  const entries: PlannedAttachmentRemoval[] = []
  const byGroup = new Map<string, Set<string>>()
  let bytes = 0
  let unreadableObjects = 0
  for (const outcome of probedResults) {
    const { key, kind, id } = outcome.item
    const primaryOwner = owner.get(key)
    if (outcome.ok) {
      const { probed } = outcome
      entries.push({
        kind,
        id,
        path: probed.path,
        bytes: probed.bytes,
        ...(probed.name === undefined ? {} : { name: probed.name }),
      })
      bytes += probed.bytes
      if (primaryOwner !== undefined) {
        const owned = byGroup.get(primaryOwner) ?? new Set<string>()
        owned.add(key)
        byGroup.set(primaryOwner, owned)
      }
    } else if (!isMissing(outcome.error)) {
      // 对象已经不在：没有可删的字节，也不算失败。别的 stat / 别名枚举失败（权限/盘挂）**不是"不在"**：
      // 这一件这次没敢删，按单归属记进**它自己的组**（`unreadableObjectsByGroup`），合计句进 `skipped`——
      // 逐组归因不串台（ADR-0070）。
      unreadableObjects += 1
      if (primaryOwner !== undefined) {
        unreadableObjectsByGroup.set(primaryOwner, (unreadableObjectsByGroup.get(primaryOwner) ?? 0) + 1)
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
 *  批级句柄合成 per-id 读数按这格结构化地认领原因，不拿 `skipped` 原文子串当判据。 */
export interface RecheckedRemovalPlan {
  readonly plan: AttachmentRemovalPlan
  readonly recheckSkipped?: string
}

/**
 * 执行期复核：计划与真删对象之间隔着一整趟目录删除（秒级），这期间别的会话可能把同一份内容（内容寻址 ⇒ 同一个
 * sha256 id）再引用一次。计划是数据、会过期：删对象之前用同一套剩余引用扫描再判一次，**只删这一刻仍无引用的那些**
 * （ADR-0041）。图片与普通文件各按自己的 store 判，裸 id 相同也不会互相保护。
 *
 * 调用时机：会话 / 回收站目录已经删掉之后、`executeAttachmentRemoval` 之前——扫到的就是真正的"剩余"。读不出照旧
 * fail closed：回空计划 + `skipped`。空计划直接返回（不为零删付一次全 home 扫描）。
 */
export async function recheckAttachmentRemovalExclusivity(
  deps: AttachmentReadDeps,
  plan: AttachmentRemovalPlan,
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
  const entries = plan.entries.filter((entry) => !hasAttachmentRef(remaining.refs, entry.kind, entry.id))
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
 * 逐对象删；ENOENT 由端口的 `force` 吞掉；其他错误计数并继续。删除动作只认「`home` + kind + id 自己推导出来的路径」：
 * 计划是数据，手搭的/被改过的条目只要路径与推导不一致就拒绝（计数为失败，不删），源文件因此没有删除入口。
 * 普通文件对象要连同 `files/<2hex>/<sha>/*` 的全部文件名别名一起删——别名是硬链接，只删一处不会释放空间。
 * `failedKeys` 逐个点名失败对象的 `kind:id` 键：批尾按组归失败读数要用（`failed` 计数保留）。
 */
export async function executeAttachmentRemoval(
  deps: AttachmentRemovalDeps,
  plan: AttachmentRemovalPlan,
): Promise<{ removed: number; freedBytes: number; failed: number; failedKeys: readonly string[] }> {
  let removed = 0
  let freedBytes = 0
  let failed = 0
  const failedKeys: string[] = []
  for (const entry of plan.entries) {
    const key = attachmentKeyOf(entry.kind, entry.id)
    let derived: string
    try {
      derived = attachmentPathOf(deps.home, entry.kind, entry.id)
    } catch (error) {
      failed += 1
      failedKeys.push(key)
      console.warn(`附件清理拒绝：计划条目的 id 形状不对：${entry.id}`, error)
      continue
    }
    if (derived !== entry.path) {
      failed += 1
      failedKeys.push(key)
      console.warn(`附件清理拒绝：计划路径与 id 推导不一致：${entry.id}`, entry.path)
      continue
    }
    try {
      // 计划与执行之间目录可能被换成联接。所有校验都通过后才动该对象的第一笔写。
      // 并发消失（ENOENT）按已删吞掉，不误报为清理失败（与 `rm({ force: true })` 同口径）。
      const aliases = entry.kind === 'file' ? await listFileAliasPaths(deps, entry.id) : undefined
      if (aliases?.unreadable !== undefined) throw new Error(aliases.unreadable)
      const aliasPaths = aliases?.paths ?? []
      if (aliasPaths.length === 0 || (await deps.fs.exists(derived))) {
        try {
          await assertStorePath(deps, derived)
          await deps.fs.removeFile(derived)
        } catch (error) {
          if (!isMissing(error)) throw error
        }
      }
      for (const alias of aliasPaths) {
        try {
          await assertStorePath(deps, alias)
          await deps.fs.removeFile(alias)
        } catch (error) {
          if (!isMissing(error)) throw error
        }
      }
      removed += 1
      freedBytes += entry.bytes
    } catch (error) {
      failed += 1
      failedKeys.push(key)
      console.warn(`附件清理失败：${entry.id}`, error)
    }
  }
  return { removed, freedBytes, failed, failedKeys }
}

/** 会话删除批尾的最后一次独占判定。目录搬移、对象桶枚举和 stat 都必须在此之前完成。 */
export async function removeUnreferencedAttachments(deps: AttachmentRemovalDeps, candidates: AttachmentRemovalPlan) {
  const rechecked = await recheckAttachmentRemovalExclusivity(deps, candidates)
  const run = await executeAttachmentRemoval(deps, rechecked.plan)
  return { ...rechecked, run }
}

export interface BatchAttachmentRun {
  readonly id: string
  readonly verdict: 'ok' | 'failed' | 'carried'
}

export interface BatchAttachmentSettlement {
  readonly total: AttachmentCleanupWire
  readonly byGroup: ReadonlyMap<string, AttachmentCleanupWire>
}

export interface BatchAttachmentSession {
  readonly plan: AttachmentRemovalPlan
  hasScannedDir(dir: string): boolean
  settle(runs?: readonly BatchAttachmentRun[]): Promise<BatchAttachmentSettlement>
}

interface TallyGroupReading {
  removed: number
  freedBytes: number
  failed: number
}

/**
 * 批级附件清理的深句柄：把候选扫描、剩余引用复核（ADR-0041）、独占对象删除、请求图片缓存失效与
 * 逐组归因全部收在附件模块内部；调用方只在第二波问 `hasScannedDir`、批尾调一次 `settle`。
 */
export async function beginBatchAttachmentCleanup(
  deps: AttachmentRemovalDeps,
  groups: readonly BatchAttachmentGroup[],
  options?: { readonly onStart?: () => void },
): Promise<BatchAttachmentSession> {
  const batch = await planBatchAttachmentRemoval(deps, groups)
  return {
    plan: batch.plan,
    hasScannedDir: (dir) => batch.presentDirs.has(dir),
    async settle(runs): Promise<BatchAttachmentSettlement> {
      options?.onStart?.()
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
      // 缓存可重建，失败不翻转删除；把残留提示归首个确实删掉图片的组，便于用户在维护档重试。
      let cacheSkip: { readonly groupId: string; readonly reason: RemovalSkipReason } | undefined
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
      const total: AttachmentCleanupWire = {
        removed: run.removed,
        freedBytes: run.freedBytes,
        failed: run.failed,
        ...(skipped ? { skipped } : {}),
        ...(reasons.length > 0 ? { skipReasons: reasons } : {}),
      }

      const byGroup = new Map<string, AttachmentCleanupWire>()
      const slotOf = (id: string): AttachmentCleanupWire => {
        const found = byGroup.get(id)
        if (found !== undefined) return found
        const own = byGroupRun.get(id)
        const slot: AttachmentCleanupWire = {
          removed: own?.removed ?? 0,
          freedBytes: own?.freedBytes ?? 0,
          failed: own?.failed ?? 0,
        }
        byGroup.set(id, slot)
        return slot
      }
      const effectiveRuns: readonly BatchAttachmentRun[] =
        runs ?? groups.map((group) => ({ id: group.id, verdict: 'ok' as const }))
      for (const item of effectiveRuns) {
        if (item.verdict === 'ok' || (item.verdict === 'failed' && byGroupRun.has(item.id))) slotOf(item.id)
      }
      const withObjects = effectiveRuns.filter(
        (item) => item.verdict !== 'carried' && (batch.byGroup.get(item.id)?.size ?? 0) > 0,
      )
      const withCandidates =
        withObjects.length > 0
          ? withObjects
          : effectiveRuns.filter((item) => item.verdict !== 'carried' && batch.candidateGroupIds.has(item.id))
      const sharedTarget = new Set(
        (withCandidates.length > 0 ? withCandidates : effectiveRuns.filter((item) => item.verdict !== 'carried')).map(
          (item) => item.id,
        ),
      )
      for (const item of effectiveRuns) {
        if (item.verdict === 'carried') continue
        const parts: NonNullable<AttachmentCleanupWire['skipReasons']> = []
        const ownCandidates = batch.unreadableCandidatesByGroup.get(item.id) ?? 0
        if (ownCandidates > 0)
          parts.push({
            raw: unreadableCandidatesReason(ownCandidates),
            text: failureText('cleanup-logs', { count: ownCandidates }),
          })
        const ownObjects = batch.unreadableObjectsByGroup.get(item.id) ?? 0
        if (ownObjects > 0)
          parts.push({
            raw: unreadableObjectsReason(ownObjects),
            text: failureText('cleanup-objects', { count: ownObjects }),
          })
        if (sharedTarget.has(item.id)) {
          if (batch.sharedSkipped !== undefined)
            parts.push({ raw: batch.sharedSkipped, text: failureText('cleanup-proof') })
          if (recheckSkipped !== undefined) parts.push({ raw: recheckSkipped, text: failureText('cleanup-recheck') })
        }
        if (cacheSkip?.groupId === item.id) parts.push(cacheSkip.reason)
        if (parts.length > 0) {
          const slot = slotOf(item.id)
          slot.skipped = parts.map((part) => part.raw).join(ATTACHMENT_SKIPPED_SEPARATOR)
          slot.skipReasons = parts
        }
      }
      return { total, byGroup }
    },
  }
}
