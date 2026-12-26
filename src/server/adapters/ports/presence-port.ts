/**
 * 在场能力：动词记录目录变动和成员离场 / 归位，宿主的 `evictLive` / `announce*` 由实现持有。
 * 生产实现住 `src/server/services/verbs/member-move.ts`，组合根装配一次挂在 `CoreDeps.presence`——「谁可以摘活体、谁可以发通告」由依赖面回答。
 * 品牌字段不导出：形状对了但没盖章的对象满足不了 `PresenceCapability`（`tests/server/deps.test.ts` 钉住），唯一盖章处是 `createMemberPresence`。
 */
import type { EvictionOutcome } from './host-port.js'

declare const PRESENCE_BRAND: unique symbol

export interface MemberBackFacts {
  readonly diskBack: boolean
  readonly workspaceBack: boolean
}

export type PersistenceChange = 'remove' | 'restore'

export interface PresenceCapability {
  /** 品牌字段：值不承载语义，只为让手拼对象满足不了这一面（键名是不导出的 unique symbol）；唯一的盖章处住 `src/server/services/verbs/member-move.ts`。 */
  readonly [PRESENCE_BRAND]: true
  /** 登记 sessions/ 的变更方向。回滚后按最终落点覆盖。 */
  recordPersistenceChange(sessionId: string, change: PersistenceChange): void
  /** 到达序链上本批的操作与回滚都已结束，交宿主按 id 复查。 */
  flushPersistenceChanges(): Promise<void>
  /** 成员已经不在宿主可见列表：摘活体；三态不是 unknown 时发 removed。`backInTrash:false`（恢复回滚失败）时什么都不做；
   *  `facts` 缺席按「正常退回」处理（`createMemberPresence` 的缺省）。 */
  memberGone(sessionId: string, facts?: { readonly backInTrash: boolean }): Promise<void>
  /** 只摘活体、**不发** removed 通告，返回三态让调用方自己记「该通告谁」。批量搬移用它把逐条 removed 攒到批尾一次发：
   *  宿主客户端每收到一条 removed 都会整表重建一次，几千条逐条发会把浏览器主线程按在 O(n×m) 上。 */
  evictOnly(sessionId: string, facts?: { readonly backInTrash: boolean }): Promise<EvictionOutcome>
  /** 一次发多条 removed（宿主只有单条事件，这里按批一鼓作气发；每 {@link ANNOUNCE_REMOVED_CHUNK} 条让出一拍）。 */
  announceRemovedMany(sessionIds: Iterable<string>): Promise<void>
  /** 目录与账本都回去才发 added。批量回滚先收集，统一读取一次宿主会话表。 */
  memberBack(sessionId: string, facts: MemberBackFacts, deferred?: Set<string>): Promise<void>
  /** 批量恢复的「回来了」通告；单条就是长度为 1 的批。 */
  announceRestored(ids: readonly string[]): Promise<void>
}
