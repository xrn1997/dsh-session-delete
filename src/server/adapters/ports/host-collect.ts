/**
 * 宿主端口的采集与投影助手：一次语料采集、行投影、闭包索引与键集判据。
 * 这些是 adapter 的实现细节，不是端口面；`host-adapter.ts` 只负责把它们绑成 `HostPort`。
 */
import {
  PROJECTION_METADATA_KEYS,
  PROJECTION_ROW_KEYS,
  cachedTitleOf,
  filterChildrenOf,
  lastPromptAtOf,
  liveSessionsOf,
  subagentLabelOf,
  type HostCtxLike,
  type ProjectionCacheLike,
  type SessionHeaderLike,
  type SessionPersistenceLike,
  type SessionProjectionsLike,
  type SessionQueryLike,
} from './host-mirror.js'
import { bareSessionId, closureOf, sessionIdShapes } from '../../services/domain/closure.js'
import { normalizeParentIds, projectDirOfCwd, type SubagentMember } from './host-identity-port.js'
import type { CachedSessionRow, CachedSessionRowsPolicy, CorpusEvent } from './host-corpus-port.js'

/**
 * 从若干根逐层向下问出后代，交回 `父（bare）→ 孩子` 的索引。用 `kind:'parent'` 而不是 traceSession：父进回收站后 traceSession
 * 认不出目标（`SESSION_QUERY_SESSION_NOT_FOUND`），而这里要的正是父不在宿主列表之后仍留在盘上的那批。官方那一支的判据逐字是
 * `values.includes(record.header.parentSession ?? null)`，只按原样匹配、不是子会话分类器（旧宿主的普通 fork 也写它）。一层一次宿主调用，问空即停；
 * `seen` 防环；没有 `header.id` 的记录整条跳过（无法作为身份继续下问）。
 */
async function descendantsByParent(
  sessionQuery: SessionQueryLike,
  roots: readonly string[],
): Promise<Map<string, SubagentMember[]>> {
  const children = new Map<string, SubagentMember[]>()
  // 请求根也要能被父根发现：预先把所有根塞进 seen 会把「父+子同批」的子根从父闭包里抹掉。
  const seen = new Set<string>()
  let frontier = [...new Set(roots.map(bareSessionId))]
  while (frontier.length > 0) {
    const values: string[] = []
    for (const bare of frontier) {
      for (const shape of sessionIdShapes(bare)) if (!values.includes(shape)) values.push(shape)
    }
    const next: string[] = []
    for (const record of await filterChildrenOf(sessionQuery, values)) {
      const id = record.header?.id
      const parent = record.header?.parentSession
      if (typeof id !== 'string' || id.length === 0) continue
      if (typeof parent !== 'string' || parent.length === 0) continue
      // 只有 subagent 才是组员；普通 fork 的 parentSession 只是来源记录。非 subagent 不穿透：它的 subagent 孩子属于它，不属于正在删的父。
      if (record.header?.origin !== 'subagent') continue
      const bare = bareSessionId(id)
      if (seen.has(bare)) continue
      seen.add(bare)
      const cwd = record.header.cwd
      const descendant: SubagentMember = {
        sessionId: id,
        projectDir: projectDirOfCwd(cwd),
      }
      const parentBare = bareSessionId(parent)
      const siblings = children.get(parentBare)
      if (siblings === undefined) children.set(parentBare, [descendant])
      else siblings.push(descendant)
      next.push(bare)
    }
    frontier = next
  }
  return children
}

/** {@link HostCorpusPort.subagentMembersOf} 的那一次 BFS：这里只负责问宿主，某个根的后代闭包由纯部件的 `closureOf` 在交回的索引上收
 *  （深度不设上限、防环、首见去重都在那一处）；空清单在调用宿主之前就返回。 */
export async function membersFor(
  sessionQuery: SessionQueryLike,
  parentIds: readonly string[],
): Promise<Record<string, readonly SubagentMember[]>> {
  const wanted = normalizeParentIds(parentIds)
  if (wanted.length === 0) return {}
  const children = await descendantsByParent(sessionQuery, wanted)
  const out: Record<string, readonly SubagentMember[]> = {}
  for (const id of wanted) out[id] = closureOf(children, id)
  return out
}

/** `ctx.sessionController` 的最小面：`list()` 回会话摘要；数组与 `{items}` 两种形状都接受。出处：asar `dsh-api-session-controller/lib/index.js` 的 `listState.list`。 */
interface SessionListLike {
  list(signal?: unknown): Promise<unknown>
}

/** 投影缓存服务的最小方法面判据（按方法面判，不按 `constructor.name` 判）。 */
export function projectionCacheOf(ctx: HostCtxLike): ProjectionCacheLike | undefined {
  const cache = ctx.get('sessionProjectionCache') as ProjectionCacheLike | null | undefined
  // 同 `liveSessionsOf`：镜像钉死≠运行时必有，null 也是缺席的一种。
  if (cache === undefined || cache === null) return undefined
  if (typeof cache.cachedSnapshot !== 'function' || typeof cache.cachedPredecessorTitle !== 'function') return undefined
  return cache
}

/** 活体投影服务的最小方法面判据：缺席或形状不符时只影响活体会话的实时快照，不失败整批。 */
function sessionProjectionsOf(ctx: HostCtxLike): SessionProjectionsLike | undefined {
  const projections = ctx.get('sessionProjections') as SessionProjectionsLike | null | undefined
  if (projections === undefined || projections === null) return undefined
  if (typeof projections.snapshot !== 'function') return undefined
  return projections
}

/** 宿主会话表的一次取数（`ctx.sessionController.list()` 的两种返回形状都折成数组）。服务没挂 / 形状不对 / 抛错 ⇒ 空表——
 *  **这条不替宿主兜错误**：调用方拿空表的语义都是"少发一条通告"，不是"恢复失败"。 */
export async function controllerItems(host: HostCtxLike): Promise<readonly unknown[]> {
  try {
    const controller = host.get('sessionController') as SessionListLike | null | undefined
    // 宿主读面可能回 null（镜像钉死≠运行时必有），空值判据必须认它。
    if (controller === undefined || controller === null || typeof controller.list !== 'function') return []
    const listed = await controller.list()
    const items: unknown = Array.isArray(listed) ? listed : (listed as { items?: unknown } | null)?.items
    // `Array.isArray` 只证明"是数组"，元素仍是 any：逐个过一遍把它交成 unknown[]，不断言形状。
    return Array.isArray(items) ? items.map((item: unknown) => item) : []
  } catch {
    return []
  }
}

/** 一条事件的形状判据：折叠要读 `type` 与 `time` 两格，判过就把原对象交出去（信封多余字段留着）。 */
export function isCorpusEvent(item: unknown): item is CorpusEvent {
  if (typeof item !== 'object' || item === null) return false
  const { type, time } = item as { readonly type?: unknown; readonly time?: unknown }
  return typeof type === 'string' && typeof time === 'number'
}

/** 账本里没有那个工作区时 {@link HostPort.attach} / {@link HostPort.detach} 抛的原话开头。**原话与判据同住这里**：调用方不许另抄一份字符串。 */
export const WORKSPACE_MISSING_MESSAGE = 'workspace not found'

/** 这次失败是不是"账本里没那个工作区"（而不是另有故障）：前者按「未分组」收，后者照旧回滚报 `io`——不给真故障静默改归属的机会。 */
export function isWorkspaceMissingError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(WORKSPACE_MISSING_MESSAGE)
}

/** 语料采集面的一条：header 与可选的活体 / 持久化字节。 */
interface CollectedSession {
  readonly header: SessionHeaderLike
  live?: unknown
  sizeBytes?: number
}

/** 一次语料采集的落面：`ids` 只筛收集范围；闭包需要全量 header，所以批快照传 `undefined` 再自行投影。 */
type SessionCollection =
  | { readonly status: 'corpus-missing' }
  | { readonly status: 'cache-missing' }
  | { readonly status: 'ready'; readonly collected: Map<string, CollectedSession>; readonly cache: ProjectionCacheLike }

/**
 * `cachedSessionRows` 与 `batchSessionSnapshot` 共用的**一次采集**：优先 `sessionPersistence.list()` + 同步
 * `sessions.list()`，缺任一就回退 `sessionQuery.listSessions()`；此后只读内存投影缓存，零逐条日志重放。
 * `ids` 缺席 = 全量；空清单在服务与缓存判过之后零宿主读。
 */
export async function collectSessionHeaders(
  host: HostCtxLike,
  ids: readonly string[] | undefined,
  policy: CachedSessionRowsPolicy,
  /** 写路径快照不需要大小：回退路径因此不再为补大小多扫一趟持久化列表。 */
  includeSizes = true,
): Promise<SessionCollection> {
  const sessionQuery = host.get('sessionQuery') as SessionQueryLike | undefined
  if (typeof sessionQuery?.listSessions !== 'function') return { status: 'corpus-missing' }
  const cache = projectionCacheOf(host)
  if (cache === undefined) return { status: 'cache-missing' }
  if (ids !== undefined && ids.length === 0) return { status: 'ready', collected: new Map(), cache }

  const wanted = ids === undefined ? undefined : new Set(ids)
  const wantId = (id: string): boolean => wanted === undefined || wanted.has(id)
  const collected = new Map<string, CollectedSession>()
  const persistence = host.get('sessionPersistence') as SessionPersistenceLike | null | undefined
  const persistenceList =
    persistence !== undefined && persistence !== null && typeof persistence.list === 'function'
      ? persistence.list.bind(persistence)
      : undefined
  const liveStore = liveSessionsOf(host)
  const liveList =
    liveStore !== undefined && typeof liveStore.list === 'function' ? liveStore.list.bind(liveStore) : undefined

  const collectFromQuery = async (): Promise<void> => {
    for (const record of await sessionQuery.listSessions()) {
      const header = record.header
      const id = header?.id
      if (header === undefined || typeof id !== 'string' || id === '' || !wantId(id)) continue
      let live: unknown
      try {
        live = liveStore?.get(id)
      } catch {
        // live 读面失败只丢活体实时引用，保留持久化 header（与 headerOf 口径一致）。
      }
      collected.set(id, { header, ...(live === undefined || live === null ? {} : { live }) })
    }
  }

  if (persistenceList !== undefined && liveList !== undefined) {
    let persistenceOk = false
    try {
      for (const snapshot of await persistenceList()) {
        const header = snapshot.header
        const id = header?.id
        if (header === undefined || typeof id !== 'string' || id === '' || !wantId(id)) continue
        const size = snapshot.sizeBytes
        const sizeBytes = includeSizes && typeof size === 'number' && Number.isFinite(size) ? size : undefined
        collected.set(id, { header, ...(sizeBytes === undefined ? {} : { sizeBytes }) })
      }
      persistenceOk = true
    } catch (error) {
      if (policy.sizeFailure === 'throw') throw error
      await collectFromQuery()
    }
    if (persistenceOk) {
      try {
        for (const live of liveList()) {
          const liveId = typeof live.id === 'string' && live.id !== '' ? live.id : live.header?.id
          if (typeof liveId !== 'string' || liveId === '' || !wantId(liveId)) continue
          const prev = collected.get(liveId)
          const header = live.header ?? prev?.header
          if (header === undefined) continue
          collected.set(liveId, {
            header,
            live,
            ...(prev?.sizeBytes === undefined ? {} : { sizeBytes: prev.sizeBytes }),
          })
        }
      } catch (error) {
        console.warn(
          '[dsh-session-delete] corpus: sessions.list() failed, falling back to sessionQuery.listSessions():',
          error,
        )
        const sizesById = includeSizes
          ? new Map(
              [...collected].flatMap(([id, item]) =>
                item.sizeBytes === undefined ? [] : [[id, item.sizeBytes] as const],
              ),
            )
          : undefined
        collected.clear()
        await collectFromQuery()
        if (sizesById !== undefined) {
          for (const [id, sizeBytes] of sizesById) {
            const existing = collected.get(id)
            if (existing !== undefined) existing.sizeBytes = sizeBytes
          }
        }
      }
    }
  } else {
    await collectFromQuery()
    if (includeSizes && persistenceList !== undefined) {
      try {
        for (const snapshot of await persistenceList()) {
          const id = snapshot.header?.id
          if (typeof id !== 'string' || id === '') continue
          const existing = collected.get(id)
          if (existing === undefined) continue
          const size = snapshot.sizeBytes
          if (typeof size === 'number' && Number.isFinite(size)) existing.sizeBytes = size
        }
      } catch (error) {
        if (policy.sizeFailure === 'throw') throw error
      }
    }
  }

  return { status: 'ready', collected, cache }
}

/** 采集面 → 行投影（`cachedSessionRows` 与批快照共用）：逐行投影读只降级该行，不失败整批。 */
export function projectCollectedRows(
  host: HostCtxLike,
  collected: ReadonlyMap<string, CollectedSession>,
  cache: ProjectionCacheLike,
): CachedSessionRow[] {
  const projections = sessionProjectionsOf(host)
  const rows: CachedSessionRow[] = []
  for (const [sessionId, item] of collected) {
    const { header, live, sizeBytes } = item
    const subagent = header.origin === 'subagent'
    const createdAt =
      typeof header.createdAt === 'number' && Number.isFinite(header.createdAt) && header.createdAt > 0
        ? header.createdAt
        : undefined
    const projectDir = projectDirOfCwd(header.cwd)
    let title = ''
    let label = ''
    let lastPromptAt: number | undefined
    /** 只有当「非活体 + 缓存探针这一趟**成功**却回 undefined」才算冷：读抛错是读错误，不是缺席（ADR-0039 同一口径）。 */
    let cold = false
    try {
      const fromLive = live !== undefined && projections !== undefined
      const snapshot = fromLive
        ? projections.snapshot(live, PROJECTION_ROW_KEYS)
        : cache.cachedSnapshot(header, PROJECTION_ROW_KEYS)
      // 活体行一律不标冷：`sessionProjections` 是可选服务，它缺席时 `fromLive` 也是 false，但活体
      // 本来就不在读缓存的路上——拿「没读到缓存」标冷会让补读为一本活日志白折一次（ADR-0086 决定 1）。
      if (live === undefined && snapshot === undefined) cold = true
      title = cachedTitleOf(cache, header, snapshot, live !== undefined && projections !== undefined)
      if (subagent) label = subagentLabelOf(snapshot?.values.subagent)
    } catch {
      // 单条缓存投影读取异常只降级该行（空标题 / 无 label），不失败整批。
    }
    try {
      const metadata =
        live !== undefined && projections !== undefined
          ? projections.snapshot(live, PROJECTION_METADATA_KEYS)
          : cache.cachedSnapshot(header, PROJECTION_METADATA_KEYS)
      lastPromptAt = lastPromptAtOf(metadata?.values.sessionListMetadata)
    } catch {
      // 可选的最后提问时间读不出只回落 createdAt，不影响标题与 label。
    }
    rows.push({
      sessionId,
      projectDir,
      subagent,
      ...(createdAt === undefined ? {} : { createdAt }),
      title,
      ...(label === '' ? {} : { label }),
      ...(lastPromptAt === undefined ? {} : { lastPromptAt }),
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
      ...(cold ? { cold: true as const } : {}),
    })
  }
  return rows
}

/** 全量 header → 请求父的后代闭包：判据与 `subagentMembersOf` 的 BFS 同源（只有 `origin:'subagent'` 进组，
 *  父键按 bare 归一，空 id / 空父跳过）；`closureOf` 负责传递闭包、防环与首见去重。 */
export function membersFromCollected(
  collected: ReadonlyMap<string, CollectedSession>,
  parentIds: readonly string[],
): Record<string, readonly SubagentMember[]> {
  const children = new Map<string, SubagentMember[]>()
  for (const [sessionId, item] of collected) {
    const header = item.header
    if (header.origin !== 'subagent') continue
    const parent = header.parentSession
    if (typeof parent !== 'string' || parent.length === 0) continue
    const member: SubagentMember = { sessionId, projectDir: projectDirOfCwd(header.cwd) }
    const key = bareSessionId(parent)
    const siblings = children.get(key)
    if (siblings === undefined) children.set(key, [member])
    else siblings.push(member)
  }
  const out: Record<string, readonly SubagentMember[]> = {}
  for (const id of normalizeParentIds(parentIds)) out[id] = closureOf(children, id)
  return out
}
