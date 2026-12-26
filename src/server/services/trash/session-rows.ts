/**
 * 一批会话的**行读数装配**（Node 半），三层拆开：**批量面**（{@link readRowSurfaces}：标题 / 最后活动 / 大小三个读面各预读一次）、
 * **逐行面**（{@link projectRowFacts}：旧宿主标题回退与 label 两种逐行读，共用一份有界并发预算）、**合计**（{@link sizeTotalsForIds} /
 * {@link sizeTotals}）。归档清单（`routes/read-models.ts`）、筛选预览、归档检索、预览元数据与归档详情的子会话段共用这一份；
 * 缓存优先的统一查询入口是 {@link querySessionRows}，子会话摘要面是 {@link querySubagentRows}。
 *
 * 为什么逐行读要有界：孩子段一屏两百行、清单一档上千行，无界地把整批同时挂起是拿宿主的并发换自己的省事——`ROW_READ_CONCURRENCY` 是唯一旋钮。
 * 为什么按输出计划读：归档详情只画前 N 条，显示外的孩子一条逐行读都不该付；摘要条的合计另按全量 id 算（报的是全部孩子的和）。
 *
 * 四条口径住这里，且只住这里：**标题**（批量面缺席 ⇒ 逐条回退 `titleOf`；批量在场 ⇒ map 里没有就是空串；这一格永不失败整档）；
 * **最后活动**（只有 `sessionActivity` 一份读数，`RowTarget.createdAt` 给了才回落，不给就整格缺席）；**大小**（服务缺席 ⇒ 逐行缺大小；
 * 抛错怎么办是调用方的 `sizeFailure`：清单整档 `io`，详情只逐行缺）；**label**（一次投影读，只为 `wantsLabel` 的行付钱；空串 = 没有 ⇒ 键不落）。
 * 输出与 `targets` **同序同长**：调用方按 index 或 `sessionId` 对齐都行，不另建一份身份表。
 */
import type { CoreDeps } from '../../deps.js'
import { mapLimit } from '../domain/map-limit.js'
import type {
  BatchSessionSnapshot,
  CachedSessionRow,
  ColdFillResult,
  CorpusRead,
  SessionIdentity,
} from '../../adapters/ports/host-port.js'

/** 一行要读哪些格：`createdAt` 是「没有提问时间时回落什么」，`wantsLabel` 决定要不要读 label 那格。 */
export interface RowTarget {
  readonly sessionId: string
  readonly createdAt?: number
  readonly wantsLabel?: boolean
}

/** 一行的读数：缺席的格**不落键**（`exactOptionalPropertyTypes` 下 `undefined` 与缺席是两件事）。 */
export interface SessionRowFact {
  readonly sessionId: string
  readonly title: string
  readonly label?: string
  readonly updatedAt?: number
  readonly updatedAtSource?: 'prompt' | 'created'
  readonly sizeBytes?: number
}

export interface RowReadPolicy {
  /** 大小读面抛错：`throw` ⇒ 原样上抛（整档 `io`）；`absent` ⇒ 折成逐行缺大小。 */
  readonly sizeFailure: 'throw' | 'absent'
}

/** 逐行读的并发预算：label 与旧宿主标题回退共用这一份——「逐行读」是一个概念，不是一种读法一扇窗。 */
export const ROW_READ_CONCURRENCY = 8

/** 补暖一批冷行的并发预算，**与 {@link ROW_READ_CONCURRENCY} 同族但独立取值**：轻读的预算是按 label / 旧宿主标题
 *  定的，补暖每条要整本日志读出 + 折，量级差一个数量级；调共享常数会顺带改现有轻读的并发，违「纯正向」。 */
export const COLD_FILL_CONCURRENCY = 8

/** 批量面的一次预读快照（{@link readRowSurfaces} 的结果）：逐行面只消费它，不再发批量读。 */
export interface RowSurfaces {
  readonly titles: CorpusRead<ReadonlyMap<string, string>>
  readonly activity: CorpusRead<ReadonlyMap<string, number>>
  /** 抛错被策略折掉时为 null（与逐行缺同义）；服务缺席照旧是显式的 `CorpusRead` 缺席。 */
  readonly sizes: CorpusRead<ReadonlyMap<string, number | undefined>> | null
}

/** 批量面：三个读面并发各读一次、零逐行读；大小读面抛错按策略折成整档缺席（null）或原样上抛。 */
export async function readRowSurfaces(
  deps: CoreDeps,
  ids: readonly string[],
  policy: RowReadPolicy,
): Promise<RowSurfaces> {
  const [titles, activity, sizes] = await Promise.all([
    deps.host.titleSnapshots(ids),
    deps.host.sessionActivity(),
    sizesOf(deps, policy),
  ])
  return { titles, activity, sizes }
}

/** 逐行面：旧宿主标题回退与 label 共用同一份有界并发，顺序与 `targets` 对齐、输出同序同长，缺席的格不落键。 */
export async function projectRowFacts(
  deps: CoreDeps,
  surfaces: RowSurfaces,
  targets: readonly RowTarget[],
): Promise<SessionRowFact[]> {
  // 标题的批量面缺席 ⇒ 逐条回退 `titleOf`（旧宿主没有 `titleSnapshots`，不是这一条读不出）。
  // 降级口径：旧宿主 `titleOf` 对子会话可能回 label 优先的显示名，与线上 `title` 的「日志标题」语义差一格——显示名本就不看 title，用户无感。
  const cells = await mapLimit(targets, ROW_READ_CONCURRENCY, async (target) => {
    const title = surfaces.titles.available
      ? (surfaces.titles.value.get(target.sessionId) ?? '')
      : await deps.host.titleOf(target.sessionId)
    const label = target.wantsLabel === true ? await deps.host.labelOf(target.sessionId) : ''
    return { title, label }
  })
  return targets.map((target, index) => {
    const { sessionId } = target
    const promptAt = surfaces.activity.available ? surfaces.activity.value.get(sessionId) : undefined
    // 最后活动与单趟缓存同一口径（`activityOf`）：提问时间存在时与 createdAt 取大，缺席回退 createdAt。
    const activity = activityOf(promptAt, target.createdAt)
    const sizeBytes =
      surfaces.sizes === null || !surfaces.sizes.available ? undefined : surfaces.sizes.value.get(sessionId)
    const cell = cells[index]
    const label = cell?.label ?? ''
    return {
      sessionId,
      title: cell?.title ?? '',
      ...(label === '' ? {} : { label }),
      ...(activity.updatedAt === undefined ? {} : { updatedAt: activity.updatedAt }),
      ...(activity.updatedAtSource === undefined ? {} : { updatedAtSource: activity.updatedAtSource }),
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
    }
  })
}

/** 一批补暖的落面：`values` 只装折成功的行（标题可为空串——补的是「有记录」）；`failedIds` 交回调用方
 *  走一次批面回退；`unavailable` = 宿主没有冷日志回写面（0.3.0 起如此；整批走今日路径，不响亮失败）。
 *  `values` 与 `failedIds` 都按**输入 id 序**落面，不受各条完成先后影响（回包顺序才可钉）。 */
export interface ColdFillBatch {
  readonly values: ReadonlyMap<string, { readonly title: string; readonly label?: string }>
  readonly failedIds: readonly string[]
  readonly unavailable: boolean
}

/** 复数补暖：与 {@link projectRowFacts} 同构的逐行读——同一个 `mapLimit`、同序、有界预算；**每条在回调体内自兜错误**，
 *  所以 `mapLimit` 看不到抛错、不会首错掐断其余行。引擎不做冷判据也不 probe：调用方只喂 `cold` 行。 */
export async function coldFillProjectionRows(deps: CoreDeps, ids: readonly string[]): Promise<ColdFillBatch> {
  const unique = [...new Set(ids)]
  /** 中间表按 id 收结果：`mapLimit` 的完成序不是输入序，先按 id 存、最后按 `unique` 重排。 */
  const outcomes = new Map<string, { readonly title: string; readonly label?: string } | 'failed'>()
  let unavailable = false
  await mapLimit(unique, COLD_FILL_CONCURRENCY, async (id) => {
    let result: ColdFillResult
    try {
      result = await deps.host.coldFillProjectionRow(id)
    } catch {
      outcomes.set(id, 'failed')
      return
    }
    if (result.status === 'filled') {
      outcomes.set(id, { title: result.title, ...(result.label === undefined ? {} : { label: result.label }) })
      return
    }
    if (result.status === 'unavailable') unavailable = true
    else outcomes.set(id, 'failed')
  })
  const values = new Map<string, { readonly title: string; readonly label?: string }>()
  const failedIds: string[] = []
  for (const id of unique) {
    const outcome = outcomes.get(id)
    if (outcome === undefined) continue
    if (outcome === 'failed') failedIds.push(id)
    else values.set(id, outcome)
  }
  return { values, failedIds, unavailable }
}

/** 最后活动时间的唯一收敛口径（两路读数与单趟缓存共用）：提问时间与 `createdAt` 取大；来源标出取大的那一格。
 *  取大而不是“提问优先”，是为了让创建时间晚于最后提问的会话不被排序/显示成更早；缓存与回退两条路径同口径。 */
export function activityOf(
  lastPromptAt: number | undefined,
  createdAt: number | undefined,
): { readonly updatedAt?: number; readonly updatedAtSource?: 'prompt' | 'created' } {
  const created = createdAt !== undefined && Number.isFinite(createdAt) && createdAt > 0 ? createdAt : undefined
  if (lastPromptAt !== undefined && Number.isFinite(lastPromptAt) && lastPromptAt > 0) {
    if (created !== undefined && created > lastPromptAt) {
      return { updatedAt: created, updatedAtSource: 'created' }
    }
    return { updatedAt: lastPromptAt, updatedAtSource: 'prompt' }
  }
  if (created !== undefined) return { updatedAt: created, updatedAtSource: 'created' }
  return {}
}

/** 行身份那几格：回退路径与冷标题补读共用（项目目录与子会话标记不从行事实里推）。 */
export interface RowIdentity {
  readonly sessionId: string
  readonly parentSessionId?: string
  readonly projectDir: string
  readonly subagent: boolean
  readonly side?: boolean
  readonly createdAt?: number
  readonly isSeeded?: boolean
}

/** 身份 + 统一行事实 → 缓存行形：`prompt` 来源才落 `lastPromptAt`，其余格原样投影。
 *  旧宿主回退面与冷标题补读都走这一份，不各自重拼 `CachedSessionRow`。 */
export function cachedRowOf(identity: RowIdentity, fact: SessionRowFact): CachedSessionRow {
  return {
    sessionId: identity.sessionId,
    projectDir: identity.projectDir,
    subagent: identity.subagent,
    ...(identity.side === true ? { side: true } : {}),
    ...(identity.parentSessionId === undefined ? {} : { parentSessionId: identity.parentSessionId }),
    ...(identity.createdAt === undefined ? {} : { createdAt: identity.createdAt }),
    ...(identity.isSeeded === undefined ? {} : { isSeeded: identity.isSeeded }),
    title: fact.title,
    ...(fact.label === undefined ? {} : { label: fact.label }),
    ...(fact.updatedAtSource !== 'prompt' || fact.updatedAt === undefined ? {} : { lastPromptAt: fact.updatedAt }),
    ...(fact.sizeBytes === undefined ? {} : { sizeBytes: fact.sizeBytes }),
  }
}

/** 单趟缓存行 → 统一行事实（缺席格不落键），供归档清单与归档详情子会话段共用。 */
export function cachedRowToFact(row: CachedSessionRow): SessionRowFact {
  const activity = activityOf(row.lastPromptAt, row.createdAt)
  return {
    sessionId: row.sessionId,
    title: row.title,
    ...(row.label === undefined ? {} : { label: row.label }),
    ...(activity.updatedAt === undefined ? {} : { updatedAt: activity.updatedAt }),
    ...(activity.updatedAtSource === undefined ? {} : { updatedAtSource: activity.updatedAtSource }),
    ...(row.sizeBytes === undefined ? {} : { sizeBytes: row.sizeBytes }),
  }
}

/** 兼容包装：一次调用走「批量面 + 逐行面」（无缓存宿主的回退路径继续用它）。 */
export async function projectSessionRows(
  deps: CoreDeps,
  targets: readonly RowTarget[],
  policy: RowReadPolicy,
): Promise<SessionRowFact[]> {
  const surfaces = await readRowSurfaces(
    deps,
    targets.map((target) => target.sessionId),
    policy,
  )
  return projectRowFacts(deps, surfaces, targets)
}

/** 合计按 id 集合算（输出计划外的行也进合计）：缺席按**传入的每个 id** 计数——读面缺席、或某 id 在表里没有值，都算缺。 */
export function sizeTotalsForIds(
  ids: readonly string[],
  sizes: RowSurfaces['sizes'],
): { totalBytes: number; missingSizeCount: number } {
  let totalBytes = 0
  let missingSizeCount = 0
  for (const id of ids) {
    const sizeBytes = sizes === null || !sizes.available ? undefined : sizes.value.get(id)
    if (sizeBytes === undefined) missingSizeCount += 1
    else totalBytes += sizeBytes
  }
  return { totalBytes, missingSizeCount }
}

/** 大小的合计口径：只加已知的那几行，缺大小的行数单独报（副标题要念「N 条大小缺席」）。 */
export function sizeTotals(facts: readonly SessionRowFact[]): { totalBytes: number; missingSizeCount: number } {
  let totalBytes = 0
  let missingSizeCount = 0
  for (const fact of facts) {
    if (fact.sizeBytes === undefined) missingSizeCount += 1
    else totalBytes += fact.sizeBytes
  }
  return { totalBytes, missingSizeCount }
}

/** 读面抛错按策略折成「逐行都缺」（`absent`）或原样上抛（`throw`）。 */
async function sizesOf(
  deps: CoreDeps,
  policy: RowReadPolicy,
): Promise<CorpusRead<ReadonlyMap<string, number | undefined>> | null> {
  try {
    return await deps.host.persistedSizes()
  } catch (error) {
    if (policy.sizeFailure === 'throw') throw error
    return null
  }
}

/** 统一会话行查询的入参：把 `cachedSessionRows` 快路径与旧宿主 `cache-missing` 回退收进这一家。 */
export interface SessionRowQuery {
  readonly ids?: readonly string[]
  readonly sizeFailure: 'throw' | 'absent'
  readonly withMembers?: boolean
  /** 回退路径是否读标题与 label（默认 true）。 */
  readonly includeTitles?: boolean
  /** 回退路径是否读持久化大小（默认 true）。 */
  readonly includeSizes?: boolean
  /** 回退路径是否读最后提问时间（默认 true）。 */
  readonly includeActivity?: boolean
  /** 回退路径对 `sessionActivity` 严格判 `promptAt > createdAt`（预览元数据不拿等于 createdAt 的值冒充提问时间）。 */
  readonly strictPromptOnly?: boolean
  /** 回退路径在逐行读前收窄语料（如按范围/前缀过滤），同时允许调用方观察完整语料。 */
  readonly selectFallback?: (corpus: readonly SessionIdentity[]) => readonly SessionIdentity[]
  /** 尽力读：缓存与回退读面抛错均折成缺席，不抛异常（预览元信息专用）。 */
  readonly bestEffort?: boolean
}

export type SessionRowQueryResult =
  | { readonly status: 'corpus-missing' }
  | {
      readonly status: 'ready'
      readonly source: 'cache' | 'fallback'
      readonly rows: readonly CachedSessionRow[]
      readonly membersOf?: (ids: readonly string[]) => BatchSessionSnapshot['members']
    }

function strictPromptAt(rawPromptAt: number | undefined, createdAt: number | undefined): number | undefined {
  return createdAt !== undefined &&
    typeof rawPromptAt === 'number' &&
    Number.isFinite(rawPromptAt) &&
    rawPromptAt > createdAt
    ? rawPromptAt
    : undefined
}

/** 唯一会话行读入口：优先走 `cachedSessionRows` 单趟缓存，缺席时按同一份口径回退旧宿主读面。 */
export async function querySessionRows(deps: CoreDeps, query: SessionRowQuery): Promise<SessionRowQueryResult> {
  const bestEffort = query.bestEffort === true
  const policy = {
    sizeFailure: query.sizeFailure,
    ...(query.withMembers ? { withMembers: true } : {}),
  }
  const cached = bestEffort
    ? await deps.host.cachedSessionRows(query.ids, policy).catch(() => undefined)
    : await deps.host.cachedSessionRows(query.ids, policy)
  if (cached?.status === 'corpus-missing') return { status: 'corpus-missing' }
  if (cached?.status === 'ready') {
    return {
      status: 'ready',
      source: 'cache',
      rows: cached.rows,
      ...(cached.membersOf === undefined ? {} : { membersOf: cached.membersOf }),
    }
  }

  const corpus = bestEffort
    ? await deps.host.listSessions().catch(() => ({ available: false as const }))
    : await deps.host.listSessions()
  if (!corpus.available) return { status: 'corpus-missing' }

  const matched =
    query.selectFallback !== undefined
      ? query.selectFallback(corpus.value)
      : query.ids !== undefined
        ? (() => {
            const wanted = new Set(query.ids)
            return corpus.value.filter((identity) => wanted.has(identity.sessionId))
          })()
        : corpus.value

  const includeTitles = query.includeTitles !== false
  const includeSizes = query.includeSizes !== false
  const includeActivity = query.includeActivity !== false
  const matchedIds = matched.map((identity) => identity.sessionId)

  const [titles, activity, sizes] = await Promise.all([
    includeTitles
      ? bestEffort
        ? deps.host.titleSnapshots(matchedIds).catch(() => ({ available: false as const }))
        : deps.host.titleSnapshots(matchedIds)
      : Promise.resolve<CorpusRead<ReadonlyMap<string, string>>>({ available: true, value: new Map() }),
    includeActivity
      ? bestEffort
        ? deps.host.sessionActivity().catch(() => ({ available: false as const }))
        : deps.host.sessionActivity()
      : Promise.resolve<CorpusRead<ReadonlyMap<string, number>>>({ available: false }),
    includeSizes
      ? sizesOf(deps, { sizeFailure: bestEffort ? 'absent' : query.sizeFailure })
      : Promise.resolve<RowSurfaces['sizes']>(null),
  ])

  const cells = includeTitles
    ? await mapLimit(matched, ROW_READ_CONCURRENCY, async (identity) => {
        const title = titles.available
          ? (titles.value.get(identity.sessionId) ?? '')
          : bestEffort
            ? await deps.host.titleOf(identity.sessionId).catch(() => '')
            : await deps.host.titleOf(identity.sessionId)
        const label = identity.subagent
          ? bestEffort
            ? await deps.host.labelOf(identity.sessionId).catch(() => '')
            : await deps.host.labelOf(identity.sessionId)
          : ''
        return { title, label }
      })
    : undefined

  const rows: readonly CachedSessionRow[] = matched.map((identity, index): CachedSessionRow => {
    const { sessionId } = identity
    const rawPromptAt = activity.available ? activity.value.get(sessionId) : undefined
    const promptAt = query.strictPromptOnly ? strictPromptAt(rawPromptAt, identity.createdAt) : rawPromptAt
    const resolvedActivity = query.strictPromptOnly
      ? promptAt === undefined
        ? {}
        : { updatedAt: promptAt, updatedAtSource: 'prompt' as const }
      : activityOf(promptAt, identity.createdAt)
    const rawSize = sizes === null || !sizes.available ? undefined : sizes.value.get(sessionId)
    const sizeBytes = typeof rawSize === 'number' && Number.isFinite(rawSize) ? rawSize : undefined
    const cell = cells?.[index]
    const label = cell?.label ?? ''
    return cachedRowOf(identity, {
      sessionId,
      title: cell?.title ?? '',
      ...(label === '' ? {} : { label }),
      ...(resolvedActivity.updatedAt === undefined ? {} : { updatedAt: resolvedActivity.updatedAt }),
      ...(resolvedActivity.updatedAtSource === undefined ? {} : { updatedAtSource: resolvedActivity.updatedAtSource }),
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
    })
  })

  return { status: 'ready', source: 'fallback', rows }
}

/** 归档详情子会话段专用查询（ADR-0064）：只为显示窗口 `displayedIds` 付标题 / label 读，摘要合计覆盖 `allIds`；
 *  子会话不拿 `createdAt` 冒充最后活动，缓存与回退共用这一条口径。 */
export async function querySubagentRows(
  deps: CoreDeps,
  allIds: readonly string[],
  displayedIds: readonly string[],
): Promise<{
  readonly facts: readonly SessionRowFact[]
  readonly totalBytes: number
  readonly missingSizeCount: number
}> {
  const cached = await deps.host.cachedSessionRows(allIds, { sizeFailure: 'absent' })
  if (cached.status === 'ready') {
    const byId = new Map(cached.rows.map((row) => [row.sessionId, row]))
    const facts = displayedIds.map((sessionId): SessionRowFact => {
      const hit = byId.get(sessionId)
      if (hit === undefined) return { sessionId, title: '' }
      const promptAt = activityOf(hit.lastPromptAt, undefined)
      return {
        sessionId: hit.sessionId,
        title: hit.title,
        ...(hit.label === undefined ? {} : { label: hit.label }),
        ...(promptAt.updatedAt === undefined
          ? {}
          : { updatedAt: promptAt.updatedAt, updatedAtSource: 'prompt' as const }),
        ...(hit.sizeBytes === undefined ? {} : { sizeBytes: hit.sizeBytes }),
      }
    })
    let totalBytes = 0
    let missingSizeCount = 0
    for (const sessionId of allIds) {
      const sizeBytes = byId.get(sessionId)?.sizeBytes
      if (sizeBytes === undefined) missingSizeCount += 1
      else totalBytes += sizeBytes
    }
    return { facts, totalBytes, missingSizeCount }
  }

  const surfaces = await readRowSurfaces(deps, displayedIds, { sizeFailure: 'absent' })
  const facts = await projectRowFacts(
    deps,
    surfaces,
    displayedIds.map((sessionId) => ({ sessionId, wantsLabel: true })),
  )
  const { totalBytes, missingSizeCount } = sizeTotalsForIds(allIds, surfaces.sizes)
  return { facts, totalBytes, missingSizeCount }
}
