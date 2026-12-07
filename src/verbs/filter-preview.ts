/**
 * 按条件筛选预览（`POST /filter-preview`）：支持 ID 前缀、标题关键字与来源范围（未归属工作区 / 已归档），
 * 优先走单趟内存缓存（`cachedSessionRows(undefined)`），无缓存旧宿主按候选集回退，只读不写任何字节。
 */
import type { CoreDeps } from '../deps.js'
import { sessionIdShapes } from '../domain/closure.js'
import { routeError } from '../errors.js'
import { preferredNameOf } from '../shared/display-name.js'
import type { CachedSessionRow, CorpusRead } from '../ports/host-port.js'
import type {
  FilterPreviewBodyFields,
  FilterPreviewGroupWire,
  FilterPreviewItemWire,
  FilterPreviewWire,
} from '../shared/wire.js'
import { activityOf, cachedRowOf, projectSessionRows } from '../trash/session-rows.js'
import { parseIdPrefixes } from '../shared/id-prefix.js'

/** 确认框内最多回传的预览样本条数；统计与 `sessionIds` 仍覆盖全量命中。 */
export const FILTER_PREVIEW_LIMIT = 100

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
  ownedSet: ReadonlySet<string>,
): boolean {
  if (request.unownedOnly && ownedSet.has(sessionId)) return false
  if (request.archivedOnly && !archivedSet.has(sessionId)) return false
  if (request.prefixes.length > 0) {
    // 两代宿主写法（`session-` 前后缀）按同一组形状匹配：只拿原样 startsWith 会把另一种写法整批漏掉。
    const shapes = sessionIdShapes(sessionId)
    if (!request.prefixes.some((prefix) => shapes.some((shape) => shape.startsWith(prefix)))) return false
  }
  return true
}

/** 执行一次纯读筛选预览，返回完整待处理 id 列表、聚合读数与前 `FILTER_PREVIEW_LIMIT` 条预览样本。 */
export async function runFilterPreview(
  deps: CoreDeps,
  request: FilterPreviewRequest,
): Promise<FilterPreviewWire> {
  const [archivedIds, ownedIds, cached] = await Promise.all([
    deps.host.archivedSessionIds(),
    deps.host.workspaceSessionIds(),
    deps.host.cachedSessionRows(undefined, { sizeFailure: 'absent' }),
  ])
  if (cached.status === 'corpus-missing') return { available: false }

  const archivedSet = new Set(archivedIds)
  const ownedSet = new Set(ownedIds)

  let sourceRows: readonly CachedSessionRow[]
  if (cached.status === 'ready') {
    sourceRows = cached.rows
    // 冷缓存行的标题是空串；标题筛选不能把「没缓存标题」当成「没有这个标题」。只对这一批补读标题，不动前缀/范围快路径。
    if (request.titleQuery !== undefined) {
      const cold = sourceRows.filter((row) => row.title === '')
      if (cold.length > 0) {
        const facts = await projectSessionRows(deps, cold.map((row) => ({
          sessionId: row.sessionId,
          ...(row.createdAt === undefined ? {} : { createdAt: row.createdAt }),
          wantsLabel: row.subagent,
        })), { sizeFailure: 'absent' })
        const byId = new Map(facts.map((fact) => [fact.sessionId, fact]))
        sourceRows = sourceRows.map((row) => {
          const fact = byId.get(row.sessionId)
          return fact === undefined
            ? row
            : { ...row, title: fact.title, ...(fact.label === undefined ? {} : { label: fact.label }) }
        })
      }
    }
  } else {
    const corpus = await deps.host.listSessions()
    if (!corpus.available) return { available: false }
    // 旧宿主无缓存时先按范围与前缀收窄候选，避免为不需要的会话白跑标题与 label 读取。
    const prefiltered = corpus.value.filter((identity) =>
      matchesScopeAndPrefix(identity.sessionId, request, archivedSet, ownedSet))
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
      sourceRows = prefiltered.map((identity, index): CachedSessionRow =>
        cachedRowOf(identity, facts[index] ?? { sessionId: identity.sessionId, title: '' }))
    }
  }

  const matched: CachedSessionRow[] = []
  for (const row of sourceRows) {
    if (!matchesScopeAndPrefix(row.sessionId, request, archivedSet, ownedSet)) continue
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
    if (!ownedSet.has(row.sessionId)) unownedCount += 1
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
      owned: ownedSet.has(row.sessionId),
      subagent: row.subagent,
    }
  })

  return {
    available: true,
    sessionIds: matched.map((row) => row.sessionId),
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
