/**
 * 按条件筛选预览（`POST /filter-preview`）：支持 ID 前缀、标题关键字与来源范围（未归属工作区 / 已归档），
 * 优先走单趟内存缓存（`cachedSessionRows(undefined)`），无缓存旧宿主按候选集回退。
 *
 * 写面只有一处、且是宿主派生数据：标题筛选对冷行先补暖（`coldSnapshot` 折一次并**尽力**回写宿主投影缓存，
 * ADR-0086），本插件不写清册、不写会话本体；前缀 / 来源维度完全不碰这条路。
 */
import type { CoreDeps } from '../../deps.js'
import { bareSessionId, ownedBaresOf, sessionIdShapes } from '../domain/closure.js'
import { scanGroupsWith } from './delete-groups.js'
import { FILTER_DELETE_CHUNK_SIZE } from '../../../shared/apply-actions.js'
import { foldCoveredRoots } from '../../../shared/filter-roots.js'
import type { FilterMoveScopeWire } from '../../../shared/wire.js'
import { routeError } from '../../errors.js'
import { preferredNameOf } from '../../../shared/display-name.js'
import type { CachedSessionRow, CorpusRead, CachedSessionRowsRead } from '../../adapters/ports/host-port.js'
import type { FilterPreviewGroupWire, FilterPreviewItemWire, FilterPreviewWire } from '../../../shared/wire.js'
import type { FilterPreviewBodyFields } from '../../../shared/routes.js'
import {
  activityOf,
  cachedRowOf,
  coldFillProjectionRows,
  projectSessionRows,
  type RowTarget,
  type SessionRowFact,
} from '../trash/session-rows.js'
import { parseIdPrefixes } from '../../../shared/id-prefix.js'
import { isColdRow } from '../../../shared/wire.js'

/** 确认框内最多回传的预览样本条数；统计与 `sessionIds` 仍覆盖全量命中。 */
export const FILTER_PREVIEW_LIMIT = 100

/** 小清单交回已展开的成员和覆盖它的命中项供勾选，全选清单在分块前统一折叠。 */
async function moveScopeOf(
  deps: CoreDeps,
  ids: readonly string[],
  ownedBares: ReadonlySet<string>,
  cached: CachedSessionRowsRead,
): Promise<FilterMoveScopeWire | undefined> {
  if (ids.length === 0) return { kind: 'selection', followers: [] }
  let members = cached.status === 'ready' ? cached.membersOf?.(ids) : undefined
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
  readonly unownedOnly: boolean
  readonly archivedOnly: boolean
}

/** 归一并校验筛选条件：四维全空时直接回 400，避免把全量会话一次送入批量预览。 */
export function filterBodyOf(fields: FilterPreviewBodyFields): FilterPreviewRequest {
  const prefixes = parseIdPrefixes(fields.idPrefix)
  const rawTitle = fields.titleQuery?.trim()
  const titleQuery = rawTitle === undefined || rawTitle === '' ? undefined : rawTitle.toLowerCase()
  const unownedOnly = fields.unownedOnly === true
  const archivedOnly = fields.archivedOnly === true
  if (prefixes.length === 0 && titleQuery === undefined && !unownedOnly && !archivedOnly) {
    throw routeError('bad-request', 400, '请至少设置一个筛选条件（ID 前缀、标题关键字或来源范围）')
  }
  return {
    prefixes,
    ...(titleQuery === undefined ? {} : { titleQuery }),
    unownedOnly,
    archivedOnly,
  }
}

function matchesScopeAndPrefix(
  sessionId: string,
  request: FilterPreviewRequest,
  archivedSet: ReadonlySet<string>,
  ownedBares: ReadonlySet<string>,
): boolean {
  if (request.unownedOnly && ownedBares.has(bareSessionId(sessionId))) return false
  if (request.archivedOnly && !archivedSet.has(sessionId)) return false
  if (request.prefixes.length > 0) {
    // 两代宿主写法（`session-` 前后缀）按同一组形状匹配：只拿原样 startsWith 会把另一种写法整批漏掉。
    const shapes = sessionIdShapes(sessionId)
    if (!request.prefixes.some((prefix) => shapes.some((shape) => shape.startsWith(prefix)))) return false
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
export async function runFilterPreview(deps: CoreDeps, request: FilterPreviewRequest): Promise<FilterPreviewWire> {
  const [archivedIds, ownedIds, cached] = await Promise.all([
    deps.host.archivedSessionIds(),
    deps.host.workspaceSessionIds(),
    deps.host.cachedSessionRows(undefined, { sizeFailure: 'absent', withMembers: true }),
  ])
  if (cached.status === 'corpus-missing') return { available: false }

  const archivedSet = new Set(archivedIds)
  const directOwned = new Set(ownedIds)
  let ownedBares: Set<string>

  let sourceRows: readonly CachedSessionRow[]
  if (cached.status === 'ready') {
    sourceRows = cached.rows
    ownedBares = ownedBaresOf(directOwned, sourceRows)
    // 冷判据只认服务端派生的 `cold` 格（`isColdRow`），不按「空标题」猜——暖而空标题的行会被每次重读；
    // 旧宿主整支走 `cache-missing` 回退。标题筛选不能把「没缓存标题」当成「没有这个标题」。
    // 暖行一次都不付钱；前缀 / 来源维度完全不走这里。
    if (request.titleQuery !== undefined) {
      // 先按范围 / 前缀收窄再补暖：范围外冷行即使补出标题也不会进最终匹配，补暖就是白付宿主读。
      // 与旧宿主回退分支（先 `prefiltered` 再读标题）同一口径；匹配结果不变。
      const cold = sourceRows.filter(
        (row) => isColdRow(row) && matchesScopeAndPrefix(row.sessionId, request, archivedSet, ownedBares),
      )
      if (cold.length > 0) sourceRows = await warmColdRows(deps, sourceRows, cold)
    }
  } else {
    const corpus = await deps.host.listSessions()
    if (!corpus.available) return { available: false }
    ownedBares = ownedBaresOf(directOwned, corpus.value)
    // 旧宿主无缓存时先按范围与前缀收窄候选，避免为不需要的会话白跑标题与 label 读取。
    const prefiltered = corpus.value.filter((identity) =>
      matchesScopeAndPrefix(identity.sessionId, request, archivedSet, ownedBares),
    )
    let sizes: CorpusRead<ReadonlyMap<string, number | undefined>>
    try {
      sizes = await deps.host.persistedSizes()
    } catch {
      sizes = { available: false }
    }
    // 旧宿主也读一次最后提问时间：预览的「最后活动」与快路径同口径（服务缺席时自然回落 createdAt）。
    const activity = await deps.host.sessionActivity()
    const lastPromptAtOf = (sessionId: string): number | undefined =>
      activity.available ? activity.value.get(sessionId) : undefined
    if (request.titleQuery === undefined) {
      sourceRows = prefiltered.map((identity): CachedSessionRow => {
        const sizeBytes = sizes.available ? sizes.value.get(identity.sessionId) : undefined
        const activity = activityOf(lastPromptAtOf(identity.sessionId), identity.createdAt)
        return cachedRowOf(identity, {
          sessionId: identity.sessionId,
          title: '',
          ...(activity.updatedAt === undefined ? {} : { updatedAt: activity.updatedAt }),
          ...(activity.updatedAtSource === undefined ? {} : { updatedAtSource: activity.updatedAtSource }),
          ...(sizeBytes === undefined ? {} : { sizeBytes }),
        })
      })
    } else {
      // 标题筛选必须有标题：批量面一次（`projectSessionRows` 自有旧宿主回退），行形装配仍走 `cachedRowOf`。
      const facts = await projectSessionRows(
        deps,
        prefiltered.map((identity) => ({
          sessionId: identity.sessionId,
          ...(identity.createdAt === undefined ? {} : { createdAt: identity.createdAt }),
          wantsLabel: identity.subagent,
        })),
        { sizeFailure: 'absent' },
      )
      sourceRows = prefiltered.map(
        (identity, index): CachedSessionRow =>
          cachedRowOf(identity, facts[index] ?? { sessionId: identity.sessionId, title: '' }),
      )
    }
  }

  const matched: CachedSessionRow[] = []
  for (const row of sourceRows) {
    if (!matchesScopeAndPrefix(row.sessionId, request, archivedSet, ownedBares)) continue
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
  const moveScope = await moveScopeOf(deps, sessionIds, ownedBares, cached)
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
