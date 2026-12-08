/**
 * 成员离场 / 归位的通告协议：摘活体、三态判断、成对事件只在这里做；协议说错一次就是客户端留假行或删真行。
 * 批量恢复的编排归 `verbs/batch.ts`（ADR-0002）；哪个键算归位由动词在 `tail.onUndone` 里读成事实再交进来（ADR-0019）。
 * `evictLive`/`announce*` 按宿主契约不抛，这里不再叠 catch。
 *
 * **批量离场的通告要攒（ADR-0088）**：宿主客户端每收到一条 `api-session/removed` 都会把整张会话表重建一次，几千条
 * 逐条发就是 O(n×m) 的主线程风暴（实测 7400 条搬移被拖到 80s，还撞 React 的更新深度上限）。所以批量搬移先
 * `evictOnly` 逐条摘活体、把 id 记进批的 sink，整批结束再 `announceRemovedMany` 一次发完。
 */
import type { HostPresencePort } from '../ports/host-port.js'
import type { PresenceCapability } from '../ports/presence-port.js'
import type { Journal, JournalUndo } from './member-journal.js'

/** 批量通告每多少条让出一拍：既让客户端有机会提交渲染，也不把一个几万条的通告做成一个超长任务。 */
export const ANNOUNCE_REMOVED_CHUNK = 1000

/** 本模块实际用到的三条宿主能力；`Pick` 是闸：端口多出第四条时这里不会被动跟着变宽。 */
export type MemberPresenceHost = Pick<HostPresencePort, 'evictLive' | 'announceRemoved' | 'announceRestored'>

/** 本仓**唯一**盖 `PresenceCapability` 品牌的地方：品牌是类型层的（unique symbol 不导出），手拼同样三件满足不了那个面
 *  （`tests/deps.test.ts` 钉住）；`announceRestored` 直接交宿主那一手，不再包转调。 */
export function createMemberPresence(host: MemberPresenceHost): PresenceCapability {
  const impl: Pick<PresenceCapability, 'memberGone' | 'evictOnly' | 'announceRemovedMany' | 'memberBack' | 'announceRestored'> = {
    async memberGone(sessionId, facts = { backInTrash: true }) {
      if (!facts.backInTrash) return
      const eviction = await host.evictLive(sessionId)
      if (eviction !== 'unknown') await host.announceRemoved(sessionId)
    },
    async evictOnly(sessionId, facts = { backInTrash: true }) {
      // 语义与 `memberGone` 的「摘活体」半格完全一致：`backInTrash:false` 时什么都不做，交回 unknown 让调用方别记通告。
      if (!facts.backInTrash) return 'unknown'
      return await host.evictLive(sessionId)
    },
    async announceRemovedMany(sessionIds) {
      let sent = 0
      for (const sessionId of sessionIds) {
        await host.announceRemoved(sessionId)
        sent += 1
        if (sent % ANNOUNCE_REMOVED_CHUNK === 0) {
          // 让出一拍（宏任务）：让客户端把刚才那批 store 变更提交成一帧，别攒成一个秒级长任务。
          await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
        }
      }
    },
    async memberBack(sessionId, facts) {
      if (!facts.diskBack || !facts.workspaceBack) return
      await host.announceRestored([sessionId])
    },
    announceRestored: host.announceRestored,
  }
  // 盖章：三条方法先按结构类型（`Pick<PresenceCapability, …>`）逐字校验，`as` 只补品牌这一格。
  return impl as PresenceCapability
}

/** 一次 undo 之后要发哪一条通告：`leave` = 成员已不在可见面，`return` = 已回到原可见状态。 */
export type PresenceAnnounce =
  | { readonly kind: 'leave'; readonly backInTrash: boolean }
  | { readonly kind: 'return'; readonly diskBack: boolean; readonly workspaceBack: boolean }

/** 动词给工厂的那一格：哪个成员、run 成不成功要不要补离场、undo 之后按逐步结果发哪一条。 */
export interface PresenceTail {
  readonly sessionId: string
  /** `run()` 成功后补离场通告（删除用）。省略 = run 不动在场（恢复的 run 本来就不该发东西）。
   *  `'leave-deferred'` = 只摘活体、把该通告的 id 记进 {@link goneSink}，由批尾一次发（ADR-0088）。 */
  readonly onDone?: 'leave' | 'leave-deferred'
  /** 延迟通告的收集处（`onDone: 'leave-deferred'` 时给；回滚会把本成员从中撤掉）。 */
  readonly goneSink?: Set<string>
  /** 这个成员在不在宿主客户端的可见面里（未归档 + 有工作区归属）。缺省 true（单条/旧行为）。
   *  无归属的冷会话与已归档会话从不上客户端侧栏（按工作区分组、归档即隐藏），给它们发 removed 只会让宿主
   *  客户端逐条重建整表（ADR-0088）；刚摘掉的**活体**例外：它可能以「运行中」出现在客户端，必须通告。 */
  readonly announceVisible?: boolean
  /** `undo()` 完成后按逐步结果发通告。 */
  onUndone(undo: JournalUndo): PresenceAnnounce
}

/**
 * 给一次成员移动的 journal 补上「在场那条尾巴」：run 完全成功之后离场，undo 之后按事实归位或离场。
 * `memberGone` 的早退与 `memberBack` 的两件齐备真值表归 `createMemberPresence`；这里只把事实原样递过去。
 */
export function withPresenceTail(presence: PresenceCapability, journal: Journal, tail: PresenceTail): Journal {
  const announce = async (undo: JournalUndo): Promise<void> => {
    const fact = tail.onUndone(undo)
    if (fact.kind === 'leave') {
      await presence.memberGone(tail.sessionId, { backInTrash: fact.backInTrash })
      return
    }
    await presence.memberBack(tail.sessionId, { diskBack: fact.diskBack, workspaceBack: fact.workspaceBack })
  }
  return {
    async run(): Promise<void> {
      await journal.run()
      if (tail.onDone === 'leave') {
        await presence.memberGone(tail.sessionId)
        return
      }
      if (tail.onDone === 'leave-deferred') {
        const outcome = await presence.evictOnly(tail.sessionId)
        if (outcome === 'unknown') return
        // 活体一律通告；客户端列表里没有的那一行跳过（通告只换一次整表重建）。
        if (outcome === 'evicted' || tail.announceVisible !== false) tail.goneSink?.add(tail.sessionId)
      }
    },
    async undo(): Promise<JournalUndo> {
      const undo = await journal.undo()
      // 回滚回来的成员不能再出现在批尾的 removed 名单里。
      tail.goneSink?.delete(tail.sessionId)
      await announce(undo)
      return undo
    },
  }
}
