/**
 * 按条件筛选预览（`POST /filter-preview`）：支持 ID 前缀、标题关键字、项目、闲置天数 / 活动日期范围、
 * 日志体积下限与来源范围（未归属工作区 / 已归档），优先走单趟内存缓存（`cachedSessionRows(undefined)`），
 * 无缓存旧宿主按候选集回退。
 *
 * 写面只有一处、且是宿主派生数据：标题筛选对冷行先补暖（`coldSnapshot` 折一次并**尽力**回写宿主投影缓存，
 * ADR-0086），本插件不写清册、不写会话本体；其余维度完全不碰这条路。
 */
import type { CoreDeps } from '../../deps.js'
import { bareSessionId, ownedBaresOf, sessionIdShapes } from '../domain/closure.js'
import { scanGroupsWith } from './delete-groups.js'
import { FILTER_DELETE_CHUNK_SIZE } from '../../../shared/apply-actions.js'
import { foldCoveredRoots } from '../../../shared/filter-roots.js'
import { unescapeProjectKey } from '../../../shared/project-key.js'
import type { FilterMoveScopeWire } from '../../../shared/wire.js'
import { routeError } from '../../errors.js'
import { preferredNameOf } from '../../../shared/display-name.js'
import type { BatchSessionSnapshot, CachedSessionRow } from '../../adapters/ports/host-port.js'
import type { FilterPreviewGroupWire, FilterPreviewItemWire, FilterPreviewWire } from '../../../shared/wire.js'
import type { FilterPreviewBodyFields } from '../../../shared/routes.js'
import {
  activityOf,
  coldFillProjectionRows,
  projectSessionRows,
  querySessionRows,
  type RowTarget,
  type SessionRowFact,
} from '../trash/session-rows.js'
import { parseIdPrefixes } from '../../../shared/id-prefix.js'
import { isColdRow } from '../../../shared/wire.js'

/** 确认框内最多回传的预览样本条数；统计与 `sessionIds` 仍覆盖全量命中。 */
export const FILTER_PREVIEW_LIMIT = 100

const DAY_MS = 86_400_000

/** 小清单交回已展开的成员和覆盖它的命中项供勾选，全选清单在分块前统一折叠。 */
async function moveScopeOf(
  deps: CoreDeps,
  ids: readonly string[],
  ownedBares: ReadonlySet<string>,
  membersOf?: (ids: readonly string[]) => BatchSessionSnapshot['members'],
): Promise<FilterMoveScopeWire | undefined> {
  if (ids.length === 0) return { kind: 'selection', followers: [] }
  let members = membersOf?.(ids)
  if (members === undefined) {
    const read = await deps.host.subagentMembersOf(ids)
    if (!read.available) return undefined
    members = read.value
  }
  const scan = await scanGroupsWith(deps, ids, members)
  const matched = new Map(ids.map((id) => [bareSessionId(id), id]))
  if (ids.length > FILTER_PREVIEW_LIMIT) {
    const allRoots = foldCoveredRoots(ids, scan.moved, bareSessionId)
    const chunks = []
    for (let offset = 0; offset < allRoots.length; ) {
      // 末块只剩一个 id 时借一条，保留跨块「随父移入」的幂等语义。
      const remaining = allRoots.length - offset
      const size =
        allRoots.length > FILTER_DELETE_CHUNK_SIZE && remaining === FILTER_DELETE_CHUNK_SIZE + 1
          ? FILTER_DELETE_CHUNK_SIZE - 1
          : Math.min(remaining, FILTER_DELETE_CHUNK_SIZE)
      const roots = allRoots.slice(offset, offset + size)
      const block = new Map(roots.map((id) => [bareSessionId(id), id]))
      const extraIds: string[] = []
      for (const root of roots) {
        for (const id of scan.moved.get(root) ?? []) {
          const bare = bareSessionId(id)
          if (block.has(bare)) continue
          const sessionId = matched.get(bare) ?? id
          block.set(bare, sessionId)
          matched.set(bare, sessionId)
          extraIds.push(sessionId)
        }
      }
      chunks.push({
        ids: roots,
        guard: { extraIds, ownedIds: [...block.values()].filter((id) => ownedBares.has(bareSessionId(id))) },
      })
      offset += size
    }
    let owned = 0
    for (const id of matched.values()) if (ownedBares.has(bareSessionId(id))) owned++
    return { kind: 'all', total: matched.size, owned, chunks }
  }
  const followers = new Map<string, { sessionId: string; owned: boolean; via: string[] }>()
  for (const [parent, members] of scan.moved) {
    for (const id of members) {
      const bare = bareSessionId(id)
      if (bare === bareSessionId(parent)) continue
      const sessionId = matched.get(bare) ?? id
      const child = followers.get(bare) ?? {
        sessionId,
        owned: ownedBares.has(bareSessionId(sessionId)),
        via: [],
      }
      if (!child.via.includes(parent)) child.via.push(parent)
      followers.set(bare, child)
    }
  }
  return { kind: 'selection', followers: [...followers.values()] }
}

export interface FilterPreviewRequest {
  readonly prefixes: readonly string[]
  readonly titleQuery?: string
  readonly projectQuery?: string
  readonly idleDays?: number
  readonly activityAfter?: number
  readonly activityBefore?: number
  readonly minBytes?: number
  readonly unownedOnly: boolean
  readonly archivedOnly: boolean
}

/** 归一并校验筛选条件：全部维度均空时回 400，避免把全量会话一次送入批量预览；时间范围倒置同样回 400。 */
export function filterBodyOf(fields: FilterPreviewBodyFields): FilterPreviewRequest {
  const prefixes = parseIdPrefixes(fields.idPrefix)
  const rawTitle = fields.titleQuery?.trim()
  const titleQuery = rawTitle === undefined || rawTitle === '' ? undefined : rawTitle.toLowerCase()
  const rawProject = fields.projectQuery?.trim()
  const projectQuery = rawProject === undefined || rawProject === '' ? undefined : rawProject.toLowerCase()
  const idleDays = fields.idleDays
  const activityAfter = fields.activityAfter
  const activityBefore = fields.activityBefore
  const minBytes = fields.minBytes
  const unownedOnly = fields.unownedOnly === true
  const archivedOnly = fields.archivedOnly === true
  if (activityAfter !== undefined && activityBefore !== undefined && activityAfter > activityBefore) {
    throw routeError('bad-request', 400, '开始时间不能晚于结束时间')
  }
  if (
    prefixes.length === 0 &&
    titleQuery === undefined &&
    projectQuery === undefined &&
    idleDays === undefined &&
    activityAfter === undefined &&
    activityBefore === undefined &&
    minBytes === undefined &&
    !unownedOnly &&
    !archivedOnly
  ) {
    throw routeError('bad-request', 400, '请至少设置一个筛选条件（ID 前缀、标题关键字、项目、时间、体积或来源范围）')
  }
  return {
    prefixes,
    ...(titleQuery === undefined ? {} : { titleQuery }),
    ...(projectQuery === undefined ? {} : { projectQuery }),
    ...(idleDays === undefined ? {} : { idleDays }),
    ...(activityAfter === undefined ? {} : { activityAfter }),
    ...(activityBefore === undefined ? {} : { activityBefore }),
    ...(minBytes === undefined ? {} : { minBytes }),
    unownedOnly,
    archivedOnly,
  }
}

/** 项目筛选：兼容目录名片段、转义还原后的中文名以及直接粘贴的 Windows/POSIX 路径（分隔符折为 `-`）。 */
function matchesProject(projectDir: string, projectQuery: string): boolean {
  const raw = projectDir.toLowerCase()
  const decoded = unescapeProjectKey(projectDir.replace(/^--/, '').replace(/--$/, '')).toLowerCase()
  if (decoded.includes(projectQuery) || raw.includes(projectQuery)) return true
  const normalized = projectQuery.replace(/[/\\:]+/gu, '-').replace(/^-+|-+$/gu, '')
  return normalized !== '' && decoded.includes(normalized)
}

function matchesIdentity(
  row: { readonly sessionId: string; readonly projectDir: string },
  request: FilterPreviewRequest,
  archivedSet: ReadonlySet<string>,
  ownedBares: ReadonlySet<string>,
): boolean {
  if (request.unownedOnly && ownedBares.has(bareSessionId(row.sessionId))) return false
  if (request.archivedOnly && !archivedSet.has(row.sessionId)) return false
  if (request.prefixes.length > 0) {
    // 两代宿主写法（`session-` 前后缀）按同一组形状匹配：只拿原样 startsWith 会把另一种写法整批漏掉。
    const shapes = sessionIdShapes(row.sessionId)
    if (!request.prefixes.some((prefix) => shapes.some((shape) => shape.startsWith(prefix)))) return false
  }
  if (request.projectQuery !== undefined && !matchesProject(row.projectDir, request.projectQuery)) return false
  return true
}

/** 时间与体积筛选：按诚实口径，缺失时间或大小读数的行不命中对应阈值，绝不拿 0 冒充；
 *  缓存未命中的冷行在缺少 `lastPromptAt` 时不拿 `createdAt` 冒充最后活动，避免把近期活跃的老会话误判为闲置。 */
function matchesRowMetrics(
  row: Pick<CachedSessionRow, 'lastPromptAt' | 'createdAt' | 'sizeBytes' | 'cold'>,
  request: FilterPreviewRequest,
  idleCutoff: number | undefined,
): boolean {
  if (request.minBytes !== undefined) {
    if (row.sizeBytes === undefined || row.sizeBytes < request.minBytes) return false
  }
  if (idleCutoff !== undefined || request.activityAfter !== undefined || request.activityBefore !== undefined) {
    if (isColdRow(row) && row.lastPromptAt === undefined) return false
    const { updatedAt } = activityOf(row.lastPromptAt, row.createdAt)
    if (updatedAt === undefined) return false
    if (idleCutoff !== undefined && updatedAt > idleCutoff) return false
    if (request.activityAfter !== undefined && updatedAt < request.activityAfter) return false
    if (request.activityBefore !== undefined && updatedAt > request.activityBefore) return false
  }
  return true
}

/** 旧宿主回退路的行合并：逐行面折出的标题覆盖行上的值，但**空标题不抹掉行上已有的**——冷行可以带
 *  predecessor 标题（投影读面的低代次回退），把它抹成「未命名」是信息损失。 */
function mergeFacts(rows: readonly CachedSessionRow[], facts: readonly SessionRowFact[]): readonly CachedSessionRow[] {
  const byId = new Map(facts.map((fact) => [fact.sessionId, fact]))
  return rows.map((row) => {
    const fact = byId.get(row.sessionId)
    return fact === undefined
      ? row
      : {
          ...row,
          title: fact.title === '' ? row.title : fact.title,
          ...(fact.label === undefined ? {} : { label: fact.label }),
        }
  })
}

/** 冷行的逐行读目标：`createdAt` 是「读不到提问时间时回落什么」，`wantsLabel` 决定要不要读 label。 */
function coldTargetsOf(rows: readonly CachedSessionRow[]): readonly RowTarget[] {
  return rows.map((row) => ({
    sessionId: row.sessionId,
    ...(row.createdAt === undefined ? {} : { createdAt: row.createdAt }),
    wantsLabel: row.subagent,
  }))
}

/** 三段落面：补暖面在场 ⇒ 合并折出的标题 / label；整批缺席（旧宿主）⇒ 今日的逐行面；单行失败 ⇒
 *  **只对失败那批**走一次 `projectSessionRows` 批面回退（标题一次批读、只为子会话补 label），不逐行调宿主、
 *  不失败整档。折出空标题时不抹掉行上已有的标题（predecessor 标题也是信息）。 */
async function warmColdRows(
  deps: CoreDeps,
  rows: readonly CachedSessionRow[],
  cold: readonly CachedSessionRow[],
): Promise<readonly CachedSessionRow[]> {
  const batch = await coldFillProjectionRows(
    deps,
    cold.map((row) => row.sessionId),
  )
  if (batch.unavailable) {
    return mergeFacts(rows, await projectSessionRows(deps, coldTargetsOf(cold), { sizeFailure: 'absent' }))
  }
  // 失败行仍要 label：子会话的显示名是 label 优先，只回标题会让按 label 关键字的筛选漏掉它们。
  const failedIds = new Set(batch.failedIds)
  const failed = cold.filter((row) => failedIds.has(row.sessionId))
  const byFallback = new Map<string, SessionRowFact>(
    failed.length === 0
      ? []
      : (await projectSessionRows(deps, coldTargetsOf(failed), { sizeFailure: 'absent' })).map(
          (fact): [string, SessionRowFact] => [fact.sessionId, fact],
        ),
  )
  const coldIds = new Set(cold.map((row) => row.sessionId))
  return rows.map((row) => {
    if (!coldIds.has(row.sessionId)) return row
    const filled = batch.values.get(row.sessionId)
    if (filled !== undefined) {
      return {
        ...row,
        title: filled.title === '' ? row.title : filled.title,
        ...(filled.label === undefined ? {} : { label: filled.label }),
      }
    }
    const fact = byFallback.get(row.sessionId)
    if (fact === undefined) return row
    return {
      ...row,
      title: fact.title === '' ? row.title : fact.title,
      ...(fact.label === undefined ? {} : { label: fact.label }),
    }
  })
}

/** 执行一次纯读筛选预览，返回完整待处理 id 列表、聚合读数与前 `FILTER_PREVIEW_LIMIT` 条预览样本。 */
export async function runFilterPreview(
  deps: CoreDeps,
  request: FilterPreviewRequest,
  now: () => number = Date.now,
): Promise<FilterPreviewWire> {
  const idleCutoff = request.idleDays === undefined ? undefined : now() - request.idleDays * DAY_MS
  const [archivedIds, ownedIds] = await Promise.all([deps.host.archivedSessionIds(), deps.host.workspaceSessionIds()])
  const archivedSet = new Set(archivedIds)
  const directOwned = new Set(ownedIds)
  let fallbackOwned: Set<string> | undefined

  const queried = await querySessionRows(deps, {
    sizeFailure: 'absent',
    withMembers: true,
    includeTitles: request.titleQuery !== undefined,
    selectFallback: (corpus) => {
      const owned = ownedBaresOf(directOwned, corpus)
      fallbackOwned = owned
      return corpus.filter((identity) => matchesIdentity(identity, request, archivedSet, owned))
    },
  })
  if (queried.status === 'corpus-missing') return { available: false }

  let sourceRows: readonly CachedSessionRow[] = queried.rows
  const ownedBares = fallbackOwned ?? ownedBaresOf(directOwned, sourceRows)
  const hasTimeFilter =
    idleCutoff !== undefined || request.activityAfter !== undefined || request.activityBefore !== undefined
  if (
    queried.source === 'cache' &&
    hasTimeFilter &&
    sourceRows.some(
      (row) =>
        isColdRow(row) &&
        row.lastPromptAt === undefined &&
        matchesIdentity(row, request, archivedSet, ownedBares) &&
        (request.minBytes === undefined || (row.sizeBytes !== undefined && row.sizeBytes >= request.minBytes)),
    )
  ) {
    // 冷行缺 `lastPromptAt` 时先从宿主活动表批读补齐；仍缺席的行在 `matchesRowMetrics` 中保守跳过。
    const activity = await deps.host.sessionActivity()
    if (activity.available && activity.value.size > 0) {
      sourceRows = sourceRows.map((row) => {
        if (!isColdRow(row) || row.lastPromptAt !== undefined) return row
        const promptAt = activity.value.get(row.sessionId)
        return promptAt === undefined ? row : { ...row, lastPromptAt: promptAt }
      })
    }
  }
  if (queried.source === 'cache' && request.titleQuery !== undefined) {
    // 先按范围 / 前缀 / 项目 / 时间 / 体积收窄再补暖：范围外冷行即使补出标题也不会进最终匹配，补暖就是白付宿主读。
    const cold = sourceRows.filter(
      (row) =>
        isColdRow(row) &&
        matchesIdentity(row, request, archivedSet, ownedBares) &&
        matchesRowMetrics(row, request, idleCutoff),
    )
    if (cold.length > 0) sourceRows = await warmColdRows(deps, sourceRows, cold)
  }

  const matched: CachedSessionRow[] = []
  for (const row of sourceRows) {
    if (!matchesIdentity(row, request, archivedSet, ownedBares)) continue
    if (!matchesRowMetrics(row, request, idleCutoff)) continue
    if (request.titleQuery !== undefined) {
      const displayName = preferredNameOf(row)
      if (!displayName.toLowerCase().includes(request.titleQuery)) continue
    }
    matched.push(row)
  }

  const groupBuckets = new Map<string, { count: number; bytes: number }>()
  let totalBytes = 0
  let missingSizeCount = 0
  let archivedCount = 0
  let unownedCount = 0
  let subagentCount = 0

  for (const row of matched) {
    if (row.sizeBytes === undefined) missingSizeCount += 1
    else totalBytes += row.sizeBytes
    if (archivedSet.has(row.sessionId)) archivedCount += 1
    if (!ownedBares.has(bareSessionId(row.sessionId))) unownedCount += 1
    if (row.subagent) subagentCount += 1

    const bucket = groupBuckets.get(row.projectDir) ?? { count: 0, bytes: 0 }
    bucket.count += 1
    bucket.bytes += row.sizeBytes ?? 0
    groupBuckets.set(row.projectDir, bucket)
  }

  const groups: FilterPreviewGroupWire[] = [...groupBuckets]
    .map(([projectDir, bucket]) => ({ projectDir, count: bucket.count, bytes: bucket.bytes }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count
      if (b.bytes !== a.bytes) return b.bytes - a.bytes
      if (a.projectDir < b.projectDir) return -1
      if (a.projectDir > b.projectDir) return 1
      return 0
    })

  const preview: FilterPreviewItemWire[] = matched.slice(0, FILTER_PREVIEW_LIMIT).map((row) => {
    const activity = activityOf(row.lastPromptAt, row.createdAt)
    return {
      sessionId: row.sessionId,
      projectDir: row.projectDir,
      title: row.title,
      ...(row.label === undefined ? {} : { label: row.label }),
      ...(activity.updatedAt === undefined ? {} : { updatedAt: activity.updatedAt }),
      ...(activity.updatedAtSource === undefined ? {} : { updatedAtSource: activity.updatedAtSource }),
      ...(row.sizeBytes === undefined ? {} : { sizeBytes: row.sizeBytes }),
      archived: archivedSet.has(row.sessionId),
      owned: ownedBares.has(bareSessionId(row.sessionId)),
      subagent: row.subagent,
    }
  })

  const sessionIds = matched.map((row) => row.sessionId)
  const moveScope = await moveScopeOf(deps, sessionIds, ownedBares, queried.membersOf)
  if (moveScope === undefined) return { available: false }
  return {
    available: true,
    sessionIds,
    moveScope,
    totalSessions: matched.length,
    totalBytes,
    missingSizeCount,
    archivedCount,
    unownedCount,
    subagentCount,
    groups,
    preview,
  }
}
