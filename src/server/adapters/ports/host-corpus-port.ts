/**
 * 宿主端口 · 会话语料切面：整表身份、缓存投影读与子会话闭包。
 * 缺席写成显式的 `CorpusRead`；缺席之后怎么办归调用方（ADR-0007）。
 */
import type { OwnershipNode } from '../../services/domain/closure.js'
import type { IndependentBranch, SessionIdentity, SubagentMember } from './host-identity-port.js'

/**
 * 一次语料读的结果：**缺席显式化**——`available: false` 说的是"这一趟看不见语料"（服务没挂或读面方法缺席），
 * 与"读到了、里面是空的"是两件事。**不带原因串**：调用点的策略已经决定了怎么处理，带一个字就会有人去断言那个字。
 */
export type CorpusRead<T> = { readonly available: true; readonly value: T } | { readonly available: false }

/** 单趟缓存投影读出的会话行（只给列表/检索/子会话投影用，零逐条重放）。 */
export interface CachedSessionRow {
  readonly sessionId: string
  /** 依赖子会话 HEADER 上的直接父会话 id；归属回溯从 `subagent` 或 `side` 的行出发。 */
  readonly parentSessionId?: string
  readonly projectDir: string
  readonly subagent: boolean
  /** `origin === 'side'`：隐藏的 side conversation，随父进入组与孤儿扫描。 */
  readonly side?: boolean
  readonly createdAt?: number
  /** `header.isSeeded`（是否含 fork 继承的事件前缀）；缺席不落键，不伪造 `false`。 */
  readonly isSeeded?: boolean
  readonly title: string
  readonly label?: string
  readonly lastPromptAt?: number
  readonly sizeBytes?: number
  /** 这一行在宿主投影缓存里没有当前代记录（非活体、探针读成功却回 undefined）；只由 `cachedSessionRows` 派生。 */
  readonly cold?: true
}

/** 单趟缓存投影读的三态：语料缺席 / 投影缓存服务缺席（交调用方回退旧路径） / 就绪。 */
export type CachedSessionRowsRead =
  | { readonly status: 'corpus-missing' }
  | { readonly status: 'cache-missing' }
  | {
      readonly status: 'ready'
      readonly rows: readonly CachedSessionRow[]
      readonly membersOf?: (ids: readonly string[]) => BatchSessionSnapshot['members']
    }

export interface CachedSessionRowsPolicy {
  /** 筛选预览对整表按命中项求闭包，复用投影的同一份 header。 */
  readonly withMembers?: boolean
  /** 持久化列表抛错：`throw` ⇒ 原样上抛；`absent` ⇒ 回退语料列表、缺大小。 */
  readonly sizeFailure: 'throw' | 'absent'
}

/** 批级会话快照（写路径专用）：一次全量语料读同时交出请求 id 的显示投影预取、请求父的后代闭包与归属节点。
 *  `rows` 只含请求 id；`members` 的键按调用方写法回（与 `subagentMembersOf` 同口径）。 */
export interface BatchSessionSnapshot {
  readonly rows: ReadonlyMap<string, CachedSessionRow>
  readonly members: Readonly<Record<string, readonly SubagentMember[]>>
  readonly ownership?: readonly OwnershipNode[]
}

/** 批级快照的三种落面：缺席两态与 `cachedSessionRows` 同名同义，调用方回退既有路径。 */
export type BatchSessionSnapshotRead =
  | { readonly status: 'corpus-missing' }
  | { readonly status: 'cache-missing' }
  | { readonly status: 'ready'; readonly snapshot: BatchSessionSnapshot }

/**
 * 角色三：**会话语料**——整表身份与子会话闭包。可缺席的读面都把"这一趟看不见语料"写成显式的 {@link CorpusRead}；
 * **缺席之后怎么办归调用方（`CorpusRead<T>` 的显式缺席）**。`readSession` 是整本读：方法缺席与读失败都抛，不折成缺席。
 */
export interface HostCorpusPort {
  /** 整个会话语料（live ∪ persisted）的只读身份表。**服务缺席是显式的**：不拿空数组冒充“这个家没有会话”。 */
  listSessions(options?: {
    readonly titleFor: (id: string) => boolean
  }): Promise<CorpusRead<readonly SessionIdentity[]>>
  /** 单趟缓存投影读：优先一趟读 `sessionPersistence.list()` + `sessions.list()` 并从内存投影缓存读出标题、label、最后提问时间与大小，零逐条日志重放；`ids` 缺席表示全量语料。 */
  cachedSessionRows(ids: readonly string[] | undefined, policy: CachedSessionRowsPolicy): Promise<CachedSessionRowsRead>
  /** 批级会话快照：同一次语料采集（`sessionPersistence.list()` + `sessions.list()`，缺持久化侧时回退 `listSessions`）
   *  同时给出请求 id 的行预取与请求父的后代闭包。写路径（批量 delete 的预裁决 + 预取）专用；列表读面仍走
   *  {@link cachedSessionRows}。闭包判据与 {@link subagentMembersOf} 同源（`origin:'subagent' | 'side'`、bare 归一、传递闭包）。 */
  batchSessionSnapshot(ids: readonly string[]): Promise<BatchSessionSnapshotRead>
  /** 一次 BFS 点出多个父的全部后代（传递闭包）。**缺席是显式的，且优先于空入参**：不拿空表冒充"盘上没有后代"。
   *  服务在场时，空入参 ⇒ `{ available: true, value: {} }`，一次宿主调用都不发；键按调用方传进来的写法回。 */
  subagentMembersOf(parentIds: readonly string[]): Promise<CorpusRead<Record<string, readonly SubagentMember[]>>>
  /** 查出宿主通过 `parentSession` 记录的非依赖分支（排除 `subagent` / `side`）；只供预览展示关系，不进入删除/移入闭包。 */
  independentBranchesOf(parentIds: readonly string[]): Promise<CorpusRead<Record<string, readonly IndependentBranch[]>>>
  /** 批量读日志标题：id → 标题；无标题 / 单条 rejected ⇒ **该 id 不在 map**（不失败整张表）。方法缺席或整次读抛错 ⇒ `{ available: false }`。 */
  titleSnapshots(ids: readonly string[]): Promise<CorpusRead<ReadonlyMap<string, string>>>
  /** 提问时间表（`sessionController.list()` 的 `updatedAt`）：id → 最后提问时间；服务缺席 / 抛错 ⇒ `{ available: false }`（调用方回退 `createdAt`）。 */
  sessionActivity(): Promise<CorpusRead<ReadonlyMap<string, number>>>
  /** 持久化日志工件字节表（`sessionPersistence.list()` 的 `sizeBytes`）；值 `undefined` = 该行**没有可信读数**（不是 0）。
   *  服务缺席 ⇒ `{ available: false }`；`list()` 抛错 ⇒ 抛（调用方整档 `io`，不拿 0 冒充没有大小）。 */
  persistedSizes(): Promise<CorpusRead<ReadonlyMap<string, number | undefined>>>
  /** 持久化服务是否挂载（只探服务，不读列表）：用来区分「没有持久化服务」与「服务在场但列表读面坏了」——
   *  后者可能有看不见的会话，必须失败关闭（ADR-0062）；单看 `persistedSizes()` 的 `available:false` 分不出来。 */
  persistenceMounted(): boolean
  /** 整本读（replay 校验、不 make live）：header 事实 + 完整事件流。**事件流不含 `session` 头记录**——调用方自己合成头。
   *  方法缺席（旧宿主）⇒ 抛；读失败**原样抛**（含 `SESSION_QUERY_SESSION_NOT_FOUND`，折 `not-found` 归上层）。 */
  readSession(sessionId: string): Promise<CorpusLogRead>
}

/** `readSession` 的窄读面：header 事实三格 + 事件流。多余字段留在原对象上，类型面只声明消费方用到的。 */
export interface CorpusLogRead {
  readonly session: {
    readonly createdAt?: number
    readonly cwd?: string
    readonly parentSession?: string
  }
  readonly events: readonly CorpusEvent[]
}

/** 一条事件的窄读面（宿主 `SessionEvent` 的 `{ type, seq, time, data }` 信封；`seq` 等多余字段原样留着）。 */
export interface CorpusEvent {
  readonly type: string
  readonly time: number
  readonly data?: unknown
}
