/**
 * 宿主服务的**窄镜像**：只声明本端口用到的成员（AGENTS.md：不装宿主类型包、不做 declare module）。
 * 成员注释写明宿主服务与出处——镜像的判据是宿主产物，不是包名；宿主换代先按这些出处复核。
 *
 * 这一层是 `ports/host-port.ts` 的**外部边界**：宿主换人只改这里，端口的六个角色与工厂不动。
 * 为什么与端口分开：镜像随宿主版本走，端口随本仓语义走，两者的变更节奏不该同一条 diff。
 */
import type { AgentHandleStore } from './agent-handles.js'

/** `ctx.workspaceRegistry.environments` 的最小面（0.4.0 起）：默认环境的主目录由这里读。 */
export interface EnvironmentStoreLike {
  mainDirectory(id: string): string
}

/** Workspace 实体的最小面：按方法面判，不按 constructor.name 判。0.4.0 起工作区只带默认环境 id，
 *  `path` 已随环境迁移删除；更早的宿主仍带 `path`，两个读法由 {@link workspaceMainDirectoryOf} 收口。 */
export interface WorkspaceEntityLike {
  readonly id: string
  /** 0.4.0 前的规范目录路径；新宿主没有这一格。 */
  readonly path?: string
  /** 0.4.0 起的默认环境 id；旧宿主没有这一格。 */
  readonly defaultEnvironmentId?: string
  readonly sessionIds: readonly string[]
  detachSession(sessionId: string): Promise<void>
  attachSession(sessionId: string): Promise<void>
}

/** `ctx.workspaceRegistry` 的最小面：`list()` 同步账本投影，`get(id)` 未知返回 `undefined`，归档集是全局的。
 *  出处：asar `dsh-workspace/lib/index.js` 的 `WorkspaceRegistry`（inject `storageDomain` / `sessionPersistence`）。 */
export interface WorkspaceRegistryLike {
  list(): WorkspaceEntityLike[]
  get(id: string): WorkspaceEntityLike | undefined
  /** 0.4.0 起的环境读面；旧宿主没有 ⇒ 回退实体的 `path`。 */
  readonly environments?: EnvironmentStoreLike | null
  readonly archivedSessionIds: readonly string[]
  unarchiveSession(sessionId: string): Promise<void>
  archiveSession(sessionId: string, options?: { readonly stopActivity?: boolean }): Promise<void>
  /** 置顶写面（旧宿主可能没有；调用方按缺席 no-op 处理）。出处同 `archiveSession`。 */
  unpinSession?(sessionId: string): Promise<void>
}

/**
 * 工作区主目录的跨代读法（`projectOrder` 的原料）：0.4.0 起改向默认环境要主目录，
 * 更早的宿主没有环境表，仍读实体自带的 `path`。两代都没有才回 `undefined`，调用方不得拿 `_no-cwd` 顶替。
 */
export function workspaceMainDirectoryOf(
  registry: WorkspaceRegistryLike,
  workspace: WorkspaceEntityLike,
): string | undefined {
  const environments = registry.environments
  const environmentId = workspace.defaultEnvironmentId
  if (
    environments !== undefined &&
    environments !== null &&
    typeof environments.mainDirectory === 'function' &&
    typeof environmentId === 'string' &&
    environmentId !== ''
  ) {
    return environments.mainDirectory(environmentId)
  }
  return workspace.path
}

/** 会话 header 的窄镜像（保留原始对象传给缓存生命周期比对）。 */
export interface SessionHeaderLike {
  readonly id?: string
  readonly cwd?: string
  readonly parentSession?: string
  readonly origin?: string
  readonly createdAt?: number
  /** 宿主持久化 header 的 fork 继承标记；旧宿主或缺失 header 不带此字段，不伪造 `false`。 */
  readonly isSeeded?: boolean
}

/** `ctx.sessions` 的最小面：`get(id)` 取会话（header 供公开 header 读面用），`liveEntryFor(session).detach()` 摘活体。
 *  出处：asar `dsh-session/lib/index.js` 的 `SessionStore.get` / `liveEntryFor` / `detachEntered`；detach 是宿主 owner 自己的摘除路
 *  （单次、幂等、会发 `session/disposed`）。宿主换代先复核这两个方法；`list()` 为可选，供单趟缓存读直接收活体
 *  （出处：asar `dsh-session/lib/index.js` 的 `SessionStore.list`，形状 `{ id?, header? }`）。 */
export interface LiveSessionsLike {
  get(id: string): unknown
  /** 返回形状按真实宿主放宽：找不到活体时可能回 null / undefined，`detach` 也未必在——「镜像钉死≠运行时必有」。 */
  liveEntryFor(session: unknown): { detach?: () => void } | null | undefined
  list?(): readonly { readonly id?: string; readonly header?: SessionHeaderLike }[]
}

/** live store 的探针：拿到 store 或一条可记录的缺席原因。`evictLive` 的 unknown 诊断依赖这一格，
 *  其余读面只关心 store 本身（{@link liveSessionsOf}）。 */
export type LiveSessionsProbe =
  | { readonly ok: true; readonly store: LiveSessionsLike }
  | { readonly ok: false; readonly reason: string }

/** live store 的最小方法面判据（同 `projectionReadOf` 的手法：按方法面判，不按 constructor.name）。 */
export function liveSessionsProbe(ctx: HostCtxLike): LiveSessionsProbe {
  const candidate = ctx.get('sessions') as Partial<LiveSessionsLike> | null | undefined
  // 宿主 `ctx.get` 可能回 null（镜像钉死≠运行时必有），空值判据连同 null 一起写。
  if (candidate === undefined) return { ok: false, reason: 'sessions service is absent' }
  if (candidate === null) return { ok: false, reason: 'sessions service returned null' }
  const missing: string[] = []
  if (typeof candidate.get !== 'function') missing.push('get')
  if (typeof candidate.liveEntryFor !== 'function') missing.push('liveEntryFor')
  if (missing.length > 0) {
    return { ok: false, reason: `sessions service shape mismatch (missing ${missing.join(' / ')})` }
  }
  return { ok: true, store: candidate as LiveSessionsLike }
}

export function liveSessionsOf(ctx: HostCtxLike): LiveSessionsLike | undefined {
  const probe = liveSessionsProbe(ctx)
  return probe.ok ? probe.store : undefined
}

/** 在场诊断只写宿主日志：unknown / agent 收尾失败是排查用的观测，不是用户面上的新状态。 */
export function warnPresence(message: string, detail?: unknown): void {
  if (detail === undefined) {
    console.warn(`[dsh-session-delete] presence: ${message}`)
    return
  }
  console.warn(`[dsh-session-delete] presence: ${message}:`, detail)
}

/** agent 收尾是**附属写**：它失败不改变 live store 是否已无这条会话这一事实；失败单独记录。 */
export async function disposeAgentBestEffort(handles: AgentHandleStore, sessionId: string): Promise<void> {
  try {
    await handles.dispose(sessionId)
  } catch (error: unknown) {
    warnPresence(`agent handle dispose failed for "${sessionId}" (session presence unchanged)`, error)
  }
}

/** `ctx.sessionPersistence` 的最小面：公开的单条会话元数据读面。出处：`@deepseek-ai/dsh-session-persistence` 的 `SessionPersistence.stat`
 *  （快照 `header` 带 `cwd`）。它是 `workspaceRegistry` 的硬注入服务（标准组合必有），按 `ctx.get` 可选读、不进 inject。
 *  `list` 是批量快照读（`SessionPersistenceSnapshot` 带可选 `sizeBytes`——JSONL 后端给物理工件字节，其他后端可能不给）。 */
export interface SessionPersistenceLike {
  /** 0.4.0-alpha.2 起与 session-persistence/flush 一起提供，仅用于探测能力。 */
  drainFlushed?(): void
  capabilities?(): { readonly delete?: boolean }
  reserveDeletion?(id: string): Promise<{ release(): Promise<void> }>
  stat(
    id: string,
    options?: unknown,
  ): Promise<{ readonly header?: SessionHeaderLike; readonly location?: { kind: string; path?: string } } | undefined>
  list?(): Promise<readonly { readonly header?: SessionHeaderLike; readonly sizeBytes?: unknown }[]>
  /** 只读打开一本日志（补暖面用）；旧宿主或别的 composition 可能没有这一面。 */
  open?(id: string, access: 'read'): Promise<SessionHandleLike>
}

/** 只读句柄的窄面：补暖只要不可变的头、继承切点与一次完整事件流；关句柄是调用方的 finally。 */
export interface SessionHandleLike {
  readonly header: unknown
  readonly inheritedEventCount: number
  read(): Promise<{ readonly events?: unknown }>
  close(): Promise<void>
}

/**
 * 会话 header 的**公开**读面：live `sessions.get(id).header` 优先，否则 `sessionPersistence.stat(id).header`。未知会话回 `undefined`；
 * 需要落到持久化时服务缺席 / 形状不符抛错，由调用方决定是响亮失败（projectDirOf）还是降级（titleOf 的空串）。
 */
export async function headerOf(host: HostCtxLike, sessionId: string): Promise<SessionHeaderLike | undefined> {
  const store = liveSessionsOf(host)
  if (store !== undefined) {
    try {
      const live = store.get(sessionId) as { header?: SessionHeaderLike } | null | undefined
      if (live?.header !== undefined) return live.header
    } catch {
      // live 读面失败不改走"未命中"：交给持久化再答一次
    }
  }
  const persistence = host.get('sessionPersistence') as SessionPersistenceLike | null | undefined
  if (persistence === undefined || persistence === null || typeof persistence.stat !== 'function') {
    throw new Error('session-delete: sessionPersistence 服务缺席')
  }
  const snapshot = await persistence.stat(sessionId)
  return snapshot?.header
}

/** 一块投影读数：本模块只消费 `values`，`meta` / `asOfSeq` / `error` 归宿主面自己保留。 */
export interface ProjectionBlock {
  readonly values: Record<string, unknown>
}

/** 0.2.x 的投影缓存服务（`ctx.sessionProjectionCache`）：`cachedSnapshot` 读当前代记录、`cachedPredecessorTitle` 读低代次标题、
 *  `coldSnapshot` 折冷日志并回写。**0.3.0 起这组方法全部删除**，缓存只提供 `checkpointRowsForHeader`（原始行、不解码），
 *  上层读面移到 `ctx.sessionProjections.getProjectionsFromCache`——所以这一支只作旧宿主回退（ADR-0104）。 */
export interface ProjectionCacheLike {
  cachedSnapshot(header: unknown, keys?: readonly string[]): ProjectionBlock | undefined
  cachedPredecessorTitle(header: unknown): ProjectionBlock | undefined
  /** 冷读 + 回写面：折完整本日志并刷新记录（写回由宿主自己 fail-soft）。0.3.0 不再提供（宿主明说 no cache-side cold refold）。 */
  coldSnapshot?(meta: unknown, inheritedEventCount: number, events: readonly unknown[]): ProjectionBlock
}

/** 投影注册表（`ctx.sessionProjections`）：0.2.x 只有活体 `snapshot`；0.3.0 起改为 `getProjections`，并新增零 I/O 的
 *  `getProjectionsFromCache`（按 header 读持久记录，替代缓存服务的两个 `cached*` 面）。成员全按可选声明，版本差异由
 *  `projectionReadOf` 一处收口。 */
export interface SessionProjectionsLike {
  snapshot?(session: unknown, keys?: readonly string[]): ProjectionBlock | undefined
  getProjections?(session: unknown, keys?: readonly string[]): ProjectionBlock | undefined
  getProjectionsFromCache?(
    header: unknown,
    keys?: readonly string[],
    options?: { readonly acceptLowerFormatVersion?: boolean },
  ): ProjectionBlock | undefined
}

/** 两种宿主代次折成同一组投影动作：活体读、缓存读、predecessor 标题回退，以及旧宿主独有的冷补暖。 */
export interface ProjectionRead {
  live(session: unknown, keys?: readonly string[]): ProjectionBlock | undefined
  cached(header: unknown, keys?: readonly string[]): ProjectionBlock | undefined
  /** 只回退标题一格：0.3.0 走 `acceptLowerFormatVersion`，0.2.x 走 `cachedPredecessorTitle`。 */
  predecessorTitle(header: unknown): ProjectionBlock | undefined
  /** 冷日志折并写回：只有 0.2.x 的缓存服务提供；缺席即补暖不可用。 */
  cold?(header: unknown, inheritedEventCount: number, events: readonly unknown[]): ProjectionBlock
}

export const PROJECTION_ROW_KEYS = ['title', 'subagent'] as const
/** 可选格单独一次读：宿主若不认这个键，只丢最后提问时间，不连累同一批的标题与 label。 */
export const PROJECTION_METADATA_KEYS = ['sessionListMetadata'] as const

/** `subagent` 投影行里的 label：形状不符 / 空串一律当没有（降级，不响亮失败）。 */
export function subagentLabelOf(value: unknown): string {
  if (typeof value !== 'object' || value === null) return ''
  const label = (value as { label?: unknown }).label
  return typeof label === 'string' ? label : ''
}

/** `sessionListMetadata` 投影行里的最后提问时间：只接受有限正数，其余视作缺席。 */
export function lastPromptAtOf(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const lastPromptAt = (value as { readonly lastPromptAt?: unknown }).lastPromptAt
  return typeof lastPromptAt === 'number' && Number.isFinite(lastPromptAt) && lastPromptAt > 0
    ? lastPromptAt
    : undefined
}

/** 从投影快照取出日志标题。快照这一格缺席时回退 predecessor 标题缓存；`liveFallback`（快照来自活体投影）时
 *  先回看持久化缓存快照——活体投影尚未算出标题不该盖掉盘上已有的那一格。 */
export function cachedTitleOf(
  read: ProjectionRead | undefined,
  header: unknown,
  snapshot: ProjectionBlock | undefined,
  liveFallback = false,
): string {
  if (snapshot !== undefined && snapshot.values.title !== undefined) {
    const title = snapshot.values.title
    return typeof title === 'string' ? title : ''
  }
  const cached = liveFallback ? read?.cached(header, ['title']) : undefined
  const block = cached !== undefined && cached.values.title !== undefined ? cached : read?.predecessorTitle(header)
  const title = block?.values.title
  return typeof title === 'string' ? title : ''
}

/** 只取已有投影。缺失或损坏的缓存不能触发回放，也不影响其他会话。 */
export function cachedNameOf(read: ProjectionRead | undefined, header: SessionHeaderLike, live?: unknown): string {
  if (!read) return ''
  try {
    const snapshot = live == null ? read.cached(header, PROJECTION_ROW_KEYS) : read.live(live, PROJECTION_ROW_KEYS)
    return subagentLabelOf(snapshot?.values.subagent) || cachedTitleOf(read, header, snapshot, live != null)
  } catch {
    return ''
  }
}

/** `storageDomain` facility 的最小面：`get(name)` 取**已经打开**的域。官方 `.d.ts` 把它标成 diagnostic surface；但缓存服务自己没有
 *  删除面，这是当前唯一一条仍走域写链的落盘入口。`session_projcache` 由宿主的缓存服务以 `per-record` 布局打开，本插件只 `get`、不 `open`
 *  （同名域第二次 `open` 会抛 `already-open`）。 */
export interface ProjectionCacheTableLike {
  keys(): IterableIterator<string>
  deleteMany(keys: readonly string[]): Promise<number>
}

export interface ProjectionCacheDomainLike {
  /** 运行时可能回 null / undefined（镜像钉死≠运行时必有）；调用方按方法面判。 */
  table(name: string): ProjectionCacheTableLike | null | undefined
}

export interface StorageDomainFacilityLike {
  /** 运行时可能回 null（镜像钉死≠运行时必有）；调用方按形状判。 */
  get?(name: string): ProjectionCacheDomainLike | null | undefined
}

export const PROJECTION_CACHE_DOMAIN = 'session_projcache'
export const PROJECTION_CACHE_TABLE = 'sessions'

/** 取已打开的投影缓存表；域未打开 / 形状不符 ⇒ `undefined`。**缓存服务缺席不是一条判据**：旧版本可能留下记录，
 *  只要域已打开就照读；读面回显式缺席，删除收尾降级为 warning。 */
export function projectionCacheTableOf(host: HostCtxLike): ProjectionCacheTableLike | undefined {
  const facility = host.get('storageDomain') as StorageDomainFacilityLike | null | undefined
  if (facility === undefined || facility === null || typeof facility.get !== 'function') return undefined
  let domain: ProjectionCacheDomainLike | null | undefined
  try {
    domain = facility.get(PROJECTION_CACHE_DOMAIN)
  } catch {
    return undefined
  }
  if (domain === undefined || domain === null) return undefined
  let table: ProjectionCacheTableLike | null | undefined
  try {
    table = domain.table(PROJECTION_CACHE_TABLE)
  } catch {
    return undefined
  }
  if (typeof table?.keys !== 'function' || typeof table.deleteMany !== 'function') return undefined
  return table
}

/** 端口实际读到的 ctx 面（一次强转的落点）。 */
export interface HostCtxLike {
  readonly workspaceRegistry: WorkspaceRegistryLike
  waterfall(
    name: string,
    args: { readonly sessionId: string },
    next: () => Promise<readonly unknown[]>,
  ): Promise<readonly unknown[]>
  /** cordis 的可选服务读法（`ctx.get(name)`），官方用它读可选服务。 */
  get(name: string): unknown
  /** cordis 的卸载钩子：`effect` 当场跑交回的工厂、把返回的清理挂在插件作用域上。`agent-handles.ts` 用它登记 wrapper 的恢复；
   *  缺席（旧 ctx / 假件）时只是没有恢复。 */
  effect?(execute: () => () => unknown, label?: string): unknown
  /** cordis 事件发送：首参不是对象/函数时不带 carrier，全量派发到转发器；announce* 依赖这一点。
   *  出处：asar `@deepseek-ai/cordis/lib/index.js` 的 `dispatch`（`const filter = thisArg?.[Context.filter]`）。 */
  parallel?(name: 'workspace/session-deleted', request: { sessionIds: string[] }): Promise<unknown>
  emit(name: string, ...args: readonly unknown[]): void
}

/** `ctx.get('sessionQuery')` 的最小面；可选服务，不进 inject。出处：asar `dsh-session-query/lib/index.js` 的 `sessionPredicate`
 *  （`filterSessions` 按 `header.parentSession` 取直接孩子，宿主换代先复核这一支）；`readTitleSnapshots` 与 `readSession`
 *  供归档档读面，两者都是可选成员（旧宿主缺席，降级/失败口径归 `HostCorpusPort` 的成员注释）。 */
export interface SessionQueryLike {
  listSessions(signal?: unknown): Promise<
    readonly {
      readonly live?: boolean
      readonly header?: {
        readonly id?: string
        readonly cwd?: string
        readonly parentSession?: string
        readonly origin?: string
        readonly createdAt?: number
        readonly isSeeded?: boolean
      }
    }[]
  >
  filterSessions(filters: readonly { readonly kind: string; readonly values: readonly string[] }[]): Promise<
    readonly {
      readonly header?: {
        readonly id?: string
        readonly cwd?: string
        readonly parentSession?: string
        readonly origin?: string
      }
    }[]
  >
  readTitleSnapshots?(ids: readonly string[], signal?: unknown): Promise<readonly unknown[]>
  readSession?(sessionId: string, signal?: unknown): Promise<unknown>
}

/** 官方的「这些父的孩子」那一支：`kind:'parent'` 只按 `parentSession` 原样匹配，**不是**子会话分类器——旧宿主（≤0.2.1-rc.5）
 *  的普通 fork 也写 `parentSession`，0.2.2-alpha.2 起才不写。依赖子会话的判据是 `origin` 为 `subagent` 或 `side`，所以调用方必须再筛一遍。 */
export async function filterChildrenOf(
  sessionQuery: SessionQueryLike,
  values: readonly string[],
): Promise<
  readonly {
    readonly header?: {
      readonly id?: string
      readonly cwd?: string
      readonly parentSession?: string
      readonly origin?: string
    }
  }[]
> {
  return sessionQuery.filterSessions([{ kind: 'parent', values: [...values].sort() }])
}
