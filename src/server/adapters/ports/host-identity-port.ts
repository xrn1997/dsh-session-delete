/**
 * 宿主端口 · 身份 / 在场切面：会话是谁、落在哪个项目 / 工作区、活不活 / 归档没有，
 * 以及摘活体与通告。只切类型，adapter 仍是同一颗对象。
 */
import { NO_CWD_PROJECT_DIR, escapeProjectKey } from '../../../shared/project-key.js'

/** 摘内存的三种落地（见 {@link HostPort.evictLive}）：`not-live` / `evicted` 都意味着**宿主列表已经不含它**；
 *  `unknown` 意味着读不到或摘不掉，**不能**据此通告客户端（发了就是假话，重连后那一行会自己长回来）。 */
export type EvictionOutcome = 'evicted' | 'not-live' | 'unknown'

/** 角色一：身份与归属——会话是谁、落在哪个项目/工作区、活不活/归档没有，以及账本与归档的写面。只切类型，adapter 仍是同一颗对象。 */
export interface HostIdentityPort {
  workspaceOf(sessionId: string): Promise<string | undefined>
  /** 账本里还有这个工作区吗：只读判别，不抛。宿主的「删除工作区」只删注册、保留目录与日志；恢复这类会话时跳过 attach，归入「未分组」。 */
  workspaceExists(workspaceId: string): Promise<boolean>
  /** 会话落盘的**项目目录名**（`<sessions>/<projectKey(cwd)>`）；账本里没有这个会话 ⇒ `undefined`。header 走公开 live/持久化读面；
   *  与 `workspaceOf` 同一口径：**未命中是正常的 no-op，不是故障**（存储真故障照抛）。 */
  projectDirOf(sessionId: string): Promise<string | undefined>
  /** 宿主工作区**显示顺序**：`registry.list()` 的项目目录名序列（宿主持久的手动顺序；新工作区前插、重排只经显式动作）。
   *  清单行上的 `projectRank` 由它派生。`list()` 抛错照抛——顺序读不出来不静默换一种排法。 */
  projectOrder(): Promise<readonly string[]>
  /** 移入回收站时**尽力**取的会话显示名，**与宿主工作中同名**：子会话（`subagent` 投影有 label）取 label，其余取 `title` 投影；取不到返回空串，
   *  绝不因此让删除失败。子会话不按 `title` 起名：同批子会话会撞成同名分不清。名字只存在于宿主自己的账本/缓存里 ⇒ 取数面归宿主端口。 */
  titleOf(sessionId: string): Promise<string>
  /** 子会话显示名的**投影 label 本体**（`subagent` 行的 `label`）：空串 = 没有，**不回落标题**——回落是 {@link HostIdentityPort.titleOf} 的口径。 */
  labelOf(sessionId: string): Promise<string>
  isLive(sessionId: string): Promise<boolean>
  /** 会话此刻是否已加载在宿主内存 live store 中（纯只读同步探针，与活动 turn 区分）。 */
  hasLiveCopy(id: string): boolean
  isArchived(sessionId: string): Promise<boolean>
  /** registry **全局**归档集原样（同步数组读；Promise 外壳与其余成员同形）。 */
  archivedSessionIds(): Promise<readonly string[]>
  /** 当前挂在任意工作区账本里的会话 id 集合（内存同步投影）。 */
  workspaceSessionIds(): Promise<readonly string[]>
  /** 写前复核候选 id 是否有任一被当前账本认领。只比较传入的原始写法。 */
  hasWorkspaceSession(ids: ReadonlySet<string>): boolean
  unarchive(sessionId: string): Promise<void>
  detach(sessionId: string, workspaceId: string): Promise<void>
  /** 挂账本。`when: 'if-unassigned'` 用于失败回滚与中断恢复：会话已经被用户重新归到别的工作区、或原工作区
   *  已经不在了，就**安静跳过**——回滚不许把用户的重新归属覆盖掉，也不许在 registry 里造幽灵归属。 */
  attach(sessionId: string, workspaceId: string, when?: 'if-unassigned'): Promise<void>
  /** 归档是 registry **全局**的，与工作区账目无关 ⇒ 只收 `sessionId`（未分组的会话同样只有这一条归档路）。 */
  archive(sessionId: string): Promise<void>
  /** 清掉会话的置顶记录（幂等，旧宿主没有该写面时 adapter 安静跳过）。移入回收站保留置顶，
   *  恢复后仍是置顶；只有永久删除才调用，避免在 registry 里留下不会复活的幽灵 pin。 */
  unpin(sessionId: string): Promise<void>
}

/**
 * 角色二：**在场通告**——摘掉宿主内存里的活体，并如实通告客户端"这个会话没了 / 回来了"。
 * 这一组的方法按契约**不抛**（`evictLive` 三态、`announce*` 内部吞异常）：收尾失败不把已经完成的那件事翻成失败。
 */
export interface HostPresencePort {
  /** 宿主派生索引按 id 复查持久化状态。与是否在侧栏显示、能否取得摘要无关。 */
  announcePersistenceChanges(removed: readonly string[], restored: readonly string[]): Promise<void>
  /** 尽力把会话从宿主**内存里的 live store** 摘掉；三态见 {@link EvictionOutcome}。**这是本仓走宿主内部入口的几处之一**：
   *  "磁盘上的持久化"我们搬得走，"内存里 attach 着的活体"只有这一条路能请掉。 */
  evictLive(sessionId: string): Promise<EvictionOutcome>
  /** **如实通告**客户端"这个会话没了"：发宿主自己声明并转发的 `api-session/removed`，客户端当场删行。冷会话没有活体可摘，同样需要这一条。 */
  announceRemoved(sessionId: string): Promise<void>
  /** 一组会话的「回来了」通告：宿主会话表拉一次，按 id 逐条发 added。单条就是长度为 1 的批；缺席 id 不发，不影响已完成的恢复。 */
  announceRestored(sessionIds: readonly string[]): Promise<void>
}
export interface SessionIdentity {
  readonly sessionId: string
  /** 仅按请求从已有投影取名；缺席时不回放正文。 */
  readonly title?: string
  readonly parentSessionId?: string
  readonly projectDir: string
  readonly subagent: boolean
  /** `origin === 'side'`：宿主侧栏隐藏、跟随源会话的 side conversation。组员与孤儿扫描与 `subagent` 同口径收。 */
  readonly side?: boolean
  /** 会话此刻在宿主内存里（`sessionQuery.listSessions()` 的 `live`）。
   *  活会话当前事件流可能还没落盘，附件独占判定必须能读到它。 */
  readonly live?: boolean
  /** `header.createdAt`（归档行「创建于」回退与排序的原料）；header 上真缺席或非正数 ⇒ **不落键**（不拿 0 冒充 1970）。 */
  readonly createdAt?: number
  /** `header.isSeeded`（是否含 fork 继承的事件前缀）；旧宿主没有这一格时**不落键**，不伪造 `false`。 */
  readonly isSeeded?: boolean
}

/** 闭包里的一条依赖子会话（`origin:'subagent'` 或 `'side'`）：`sessionId` 是宿主交回的原写法（身份只认它，归一比对交给闭包部件）。 */
export interface SubagentMember {
  readonly sessionId: string
  readonly projectDir: string
}
/** 宿主通过 `parentSession` 记录的非依赖分支（如 `rewind` 或记录了 `parentSession` 的 fork）：仅用于预览展示关系，不跟随移入或删除。 */
export interface IndependentBranch {
  readonly sessionId: string
  readonly parentSessionId: string
  readonly projectDir: string
  readonly origin?: string
}
/**
 * 语料读面的父 id 清单归一：**丢空 id、重复只算第一次、保序**，返回新数组（不改入参）。**为什么导出**：`subagentMembersOf` 的键集
 * 与 `tests/support/fake-deps.ts` 的假 adapter 是同一件事——两边调同一个函数，改口径时生产与假件一起红。
 */
export function normalizeParentIds(parentIds: readonly string[]): string[] {
  const seen = new Set<string>()
  const wanted: string[] = []
  for (const id of parentIds) {
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)
    wanted.push(id)
  }
  return wanted
}
/** 宿主 `projectKey(cwd)` 的逐字镜像：编码与解码配对住在 `src/shared/project-key.ts`（字母表只有一份）；`projectDirOf` 与回收站对账重建共用。 */
export const projectKey = escapeProjectKey

/**
 * cwd（可缺席）→ 会话落盘的项目目录名：**只有缺席**（`undefined`）落 `_no-cwd`；空串照常编码——`''` 不是"没有这一格"。
 * 删除计划、会话列表投影与对账重建**共用这一处**：三处各写一遍三元式，`''` 迟早有一处落成 `_no-cwd`，同一条会话就会指向两个目录。
 */
export function projectDirOfCwd(cwd: string | undefined): string {
  return cwd === undefined ? NO_CWD_PROJECT_DIR : projectKey(cwd)
}

/** 仅永久删除取得原位写锁，锁不授予删除未确认目录的能力。 */
export interface DeletionLock {
  release(): Promise<void>
}
export interface HostDeletionPort {
  announceDeleted(sessionIds: readonly string[]): Promise<void>
  reserveDeletion(sessionId: string, dir: string): Promise<DeletionLock | undefined>
}
