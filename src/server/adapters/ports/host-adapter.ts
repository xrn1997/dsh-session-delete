/**
 * 宿主端口的真实绑定：把宿主服务折成 `HostPort` 的六个角色切面。
 * 采集 / 投影助手住 `host-collect.ts`；出错原样抛，由 `toRemoteFailure` 按 name 映射。
 */
import { realpath } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { captureAgentHandles } from './agent-handles.js'
import {
  cachedNameOf,
  liveSessionsOf,
  disposeAgentBestEffort,
  headerOf,
  liveSessionsProbe,
  projectionCacheTableOf,
  warnPresence,
  subagentLabelOf,
  workspaceMainDirectoryOf,
  type HostCtxLike,
  type SessionHandleLike,
  type SessionPersistenceLike,
  type SessionQueryLike,
} from './host-mirror.js'
import { projectDirOfCwd, type SessionIdentity } from './host-identity-port.js'
import {
  collectSessionHeaders,
  controllerItems,
  independentBranchesFor,
  isCorpusEvent,
  membersFor,
  membersFromCollected,
  ownershipFromCollected,
  projectCollectedRows,
  projectionReadOf,
  tryControllerItems,
  WORKSPACE_MISSING_MESSAGE,
} from './host-collect.js'
import type { HostPort } from './host-port.js'

/** 搜索服务会重试每个 stat 抛错的 id。手工放入回收站的日志可能损坏或版本过新，
 *  恢复后仅通知宿主能读的会话。批量用一次持久化清单，避免逐条遍历所有项目目录。 */
async function readableRestores(persistence: SessionPersistenceLike, ids: readonly string[]): Promise<string[]> {
  if (ids.length > 1 && typeof persistence.list === 'function') {
    try {
      const stored = new Set((await persistence.list()).map((row) => row.header?.id))
      return ids.filter((id) => stored.has(id))
    } catch {
      // 其他项目读失败时，仍可按本批 id 单独核实。
    }
  }
  const readable: string[] = []
  for (const id of ids) {
    try {
      if ((await persistence.stat(id))?.header?.id === id) readable.push(id)
    } catch {
      // 这一条暂时不能交给搜索服务，后续由宿主的常规扫描接手。
    }
  }
  return readable
}

async function sameDir(a: string, b: string): Promise<boolean> {
  const left = resolve(a)
  const right = resolve(b)
  if (left === right) return true
  if (process.platform === 'win32' && left.toLowerCase() === right.toLowerCase()) return true
  try {
    const [realLeft, realRight] = await Promise.all([realpath(left), realpath(right)])
    return process.platform === 'win32' ? realLeft.toLowerCase() === realRight.toLowerCase() : realLeft === realRight
  } catch {
    return false
  }
}

export function createHostPort(ctx: unknown): HostPort {
  const host = ctx as HostCtxLike
  const registry = host.workspaceRegistry
  const agentHandles = captureAgentHandles(host)
  /** 会话当前挂在哪个工作区（`registry.list()` 的实体 `sessionIds`；同一个判据 `workspaceOf` 也读它）。 */
  const ownerOf = (sessionId: string) =>
    registry.list().find((workspace) => workspace.sessionIds.includes(sessionId))?.id

  return {
    hasLiveCopy(id) {
      return Boolean(liveSessionsOf(host)?.get(id))
    },
    async announceDeleted(ids) {
      const persistence = host.get('sessionPersistence') as SessionPersistenceLike | undefined
      const live = liveSessionsOf(host)
      if (!host.parallel || !live || !persistence?.capabilities?.().delete || !persistence.reserveDeletion) return
      // 只用宿主的永久删除完成事件，不请求停止任务。监听者自行决定是否具备清理所需的预取状态。
      const gone: string[] = []
      for (const id of ids) {
        try {
          if (!(await persistence.stat(id)) && !live.get(id)) gone.push(id)
        } catch (error) {
          warnPresence(`无法核实已删除会话 ${id}`, error)
        }
      }
      const sessionIds = gone.filter((id) => !live.get(id))
      if (sessionIds.length) await host.parallel('workspace/session-deleted', { sessionIds })
    },
    async reserveDeletion(id, dir) {
      const persistence = host.get('sessionPersistence') as SessionPersistenceLike | undefined
      if (!persistence?.capabilities?.().delete) return undefined
      if (!persistence.reserveDeletion) throw new Error('宿主没有提供删除写锁')
      // 目录缺席时 reserveDeletion 也会成功，但只占用进程内的 ID。核准锁保护的 JSONL 原位。
      const lock = await persistence.reserveDeletion(id)
      try {
        const row = await persistence.stat(id)
        if (
          row?.header?.id !== id ||
          row.location?.kind !== 'jsonl' ||
          !row.location.path ||
          !(await sameDir(dirname(row.location.path), dir))
        )
          throw new Error(`无法核实会话写锁对应的目录：${id}`)
        return lock
      } catch (error) {
        try {
          await lock.release()
        } catch (releaseError) {
          warnPresence(`释放会话写锁失败（${id}）`, releaseError)
        }
        throw error
      }
    },
    /** 工作区按实体的 sessionIds 认领会话。多个工作区可共用主目录，成员的 cwd 也可以不同。 */
    // eslint-disable-next-line @typescript-eslint/require-await -- 账本读面按 Promise 声明（与在场其余成员同形），这一问是 `registry.list()` 的同步 getter。
    async workspaceOf(sessionId) {
      return ownerOf(sessionId)
    },

    /** 账本里还有这个工作区吗：`registry.get(id)` 是同步 Map 查找，未知 id 回 `undefined` ⇒ 只做一次判别，不抛。 */
    // eslint-disable-next-line @typescript-eslint/require-await -- 上面那条说的就是它：同步直通，Promise 只来自成员面的统一形状。
    async workspaceExists(workspaceId) {
      return registry.get(workspaceId) !== undefined
    },

    /**
     * cwd → 宿主项目目录名；没有 cwd 落到 `_no-cwd`。header 走公开面（live `sessions` → `sessionPersistence.stat`）；
     * 未知会话回 `undefined`（未命中，不是故障），服务缺席/真存储故障照抛。未命中由 `delete-session.ts` 折成 `not-found`，真故障留 `io`。
     */
    async projectDirOf(sessionId) {
      const header = await headerOf(host, sessionId)
      if (header === undefined) return undefined
      return projectDirOfCwd(header.cwd)
    },

    /** 宿主工作区显示顺序 → 项目目录名。`registry.list()` 的顺序就是宿主持久的显示顺序，照抄、不排序。
     *  0.4.0 起目录在默认环境里（`workspaceMainDirectoryOf` 读），旧宿主仍读 `Workspace.path`。 */
    // eslint-disable-next-line @typescript-eslint/require-await -- registry.list() 是同步账本投影，Promise 只来自成员面的统一形状。
    async projectOrder() {
      return registry.list().flatMap((workspace) => {
        const directory = workspaceMainDirectoryOf(registry, workspace)
        return directory === undefined ? [] : [projectDirOfCwd(directory)]
      })
    },

    /** 显示名走宿主投影读面（与工作中同名）：子会话取 `subagent` 投影的 label，其余取 `title` 行的**视图值**（整条未命中才回落 predecessor）。
     *  header 来自公开的 live/持久化读面，尽力取，取不到返回空串。0.3.0 起读面在 `sessionProjections`，0.2.x 在缓存服务（ADR-0104）。 */
    async titleOf(sessionId) {
      try {
        const header = await headerOf(host, sessionId)
        if (header === undefined) return ''
        return cachedNameOf(projectionReadOf(host), header)
      } catch {
        return ''
      }
    },

    /** 子会话 label 的单问面：`subagent` 投影行的 `label` 本体，空串 = 没有（不回落标题，见接口注释）。 */
    async labelOf(sessionId) {
      try {
        const header = await headerOf(host, sessionId)
        if (header === undefined) return ''
        const read = projectionReadOf(host)
        return subagentLabelOf(read?.cached(header, ['subagent'])?.values.subagent)
      } catch {
        return ''
      }
    },

    /** 活跃判据走宿主 `workspace/session-activity` waterfall：空数组 = 无活动，与宿主 archiveSession 的准入同源。
     *  family 不止 turn（后台 job / 活动定时任务也会回条目），所以只判"非空"，不按某一个 family 现推。 */
    async isLive(sessionId) {
      const activity = await host.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
      return activity.length > 0
    },

    /** registry 全局归档集（数组，`state.archivedSessionIds`）。 */
    // eslint-disable-next-line @typescript-eslint/require-await -- 归档集是同步数组读，Promise 只来自在场其余成员的统一形状。
    async isArchived(sessionId) {
      return registry.archivedSessionIds.includes(sessionId)
    },

    /** registry 全局归档集去重保序副本（防止重复 id 让分页 `findIndex` 死循环）。 */
    // eslint-disable-next-line @typescript-eslint/require-await -- 归档集是同步数组读，Promise 只来自在场其余成员的统一形状。
    async archivedSessionIds() {
      return [...new Set(registry.archivedSessionIds)]
    },

    /** 全部工作区当前认领的会话 id 集合（与 `workspaceOf` 同源：`registry.list()` 的 `sessionIds`）。 */
    // eslint-disable-next-line @typescript-eslint/require-await -- 与 archivedSessionIds 同口径：同步内存读外包 Promise 保持端口形状统一。
    async workspaceSessionIds() {
      return registry.list().flatMap((workspace) => workspace.sessionIds)
    },

    hasWorkspaceSession(ids) {
      return registry.list().some((workspace) => workspace.sessionIds.some((id) => ids.has(id)))
    },

    /**
     * 从 `ctx.sessions` 摘掉会话，并关闭捕获到的 agent handle。会话列表 = 磁盘持久化 ∪ 内存活体，搬走文件只清掉一侧；宿主
     * 未提供按 ID 单独释放 `AgentHandle` 的公共方法。`agent-handles.ts` 按会话 id 留住 handle，这里先 detach 再 dispose。
     * 捕获不到 handle（插件激活前已启动，或 `ctx.agents` 形状变化）时只能摘 session，这是已知限制，不拿归档兜底（ADR-0008）。
     *
     * 三态只由 **live store** 判：读不到 store / 形状不符 / `get` 或 `detach` 抛 / detach 后 store 仍有这条 ⇒ `unknown`（不通告）；
     * 内存里本来没有 ⇒ `not-live`；摘成功且复读已无 ⇒ `evicted`。任何一步都不抛。
     *
     * agent handle 的 `dispose` 是**附属写**：它失败（典型是目录已搬走、写句柄 drain 找不到路径）不改变 live store 已经
     * 没有这条会话的事实；只记一条诊断，不把 `not-live`/`evicted` 折成 `unknown`。否则 memberGone 会跳过通告，冷会话那
     * 一行就留在客户端（见 ADR-0008 的在场三态与真机 issue #10）。
     */
    async evictLive(sessionId) {
      try {
        const probe = liveSessionsProbe(host)
        if (!probe.ok) {
          warnPresence(`cannot read the live session store: ${probe.reason}`)
          return 'unknown'
        }
        const store = probe.store
        const session = store.get(sessionId)
        if (session === undefined || session === null) {
          // session 已不在 store，但捕获到 handle（前一次半摘/宿主自己摘过）⇒ 仍把 agent 关掉。
          await disposeAgentBestEffort(agentHandles, sessionId)
          // dispose 可能让一个并发的 resume 落了地；通告前按 store 再核一次。
          const remaining = store.get(sessionId)
          if (remaining !== undefined && remaining !== null) {
            warnPresence(`session "${sessionId}" reappeared after agent dispose`)
            return 'unknown'
          }
          return 'not-live'
        }
        const entry = store.liveEntryFor(session)
        if (entry === undefined || entry === null || typeof entry.detach !== 'function') {
          warnPresence(`live entry for "${sessionId}" has no detach`)
          return 'unknown'
        }
        entry.detach()
        await disposeAgentBestEffort(agentHandles, sessionId)
        // live store 是「宿主列表还有没有它」的权威：延迟摘除或并发重新进入会在这里留下一条。
        const remaining = store.get(sessionId)
        if (remaining !== undefined && remaining !== null) {
          warnPresence(`session "${sessionId}" is still live after detach`)
          return 'unknown'
        }
        return 'evicted'
      } catch (error) {
        warnPresence(`evictLive failed for "${sessionId}"`, error)
        return 'unknown'
      }
    },

    /** 直接搬目录绕过了持久化后端的写通知。搜索服务在下次查询时按这批 id 做 stat，包含没有活体的会话。
     *  宿主契约见 https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-alpha.2/packages/session/session-persistence/src/index.ts */
    async announcePersistenceChanges(removed, restored) {
      if (removed.length === 0 && restored.length === 0) return
      try {
        const persistence = host.get('sessionPersistence') as SessionPersistenceLike | undefined
        if (typeof persistence?.drainFlushed !== 'function') return
        const readable = await readableRestores(persistence, restored)
        if (removed.length || readable.length) host.emit('session-persistence/flush', [...removed, ...readable])
      } catch (error) {
        warnPresence('session-persistence/flush failed', error)
      }
    },

    /**
     * 通告客户端这个会话没了：发宿主自己转发的 `api-session/removed`，客户端当场删行。冷会话没有 `session/disposed`，不发这条就只能等重连。
     * 只在宿主列表确实已不含它时调用（调用方按 {@link EvictionOutcome} 判）；不发假通告。
     */
    // eslint-disable-next-line @typescript-eslint/require-await -- `host.emit` 是同步派发，没有要等的一问；下面的 catch 只收成「监听者抛错不翻掉已完成的移入回收站」。
    async announceRemoved(sessionId) {
      try {
        host.emit('api-session/removed', sessionId)
      } catch {
        // 通告是收尾：某个监听者抛错不该把已经完成的移入回收站翻成失败
      }
    },

    /**
     * 恢复通告只收 id 列表（ADR-0019）。每次调用读一次宿主会话表，只为有摘要的 id 发 `api-session/added`。
     * 单独提供批量入口或让调用方传预取表，都容易因选错入口或漏传而逐条扫描全表。
     * 批量恢复和批量移入的回滚都只调用一次，仅传入已确认归位的成员（ADR-0005）。
     */
    async announceRestored(sessionIds) {
      if (sessionIds.length === 0) return
      const summaryById = new Map<string, unknown>()
      for (const item of await controllerItems(host)) {
        const row = item as { readonly sessionId?: unknown } | null
        const sessionId = row?.sessionId
        if (typeof sessionId === 'string') summaryById.set(sessionId, row)
      }
      for (const id of sessionIds) {
        const summary = summaryById.get(id)
        if (summary === undefined) continue
        try {
          // 过一遍 JSON：转发器对转发事件做 lossless-JSON 断言（`assertJsonArgs`），`undefined` 字段在 stringify 时自然消失，正是客户端要的形状。
          host.emit('api-session/added', JSON.parse(JSON.stringify(summary)))
        } catch {
          // 通告是收尾：某个监听者抛错不该把已经完成的恢复翻成失败
        }
      }
    },

    /** 官方 `unarchiveSession(sessionId)`：未归档是幂等 no-op。 */
    async unarchive(sessionId) {
      await registry.unarchiveSession(sessionId)
    },

    /** 摘账本：实体方法 `detachSession`（顶层没有）；未知工作区**响亮失败**，不静默当成功。 */
    async detach(sessionId, workspaceId) {
      const workspace = registry.get(workspaceId)
      if (workspace === undefined) throw new Error(`${WORKSPACE_MISSING_MESSAGE} (detach): ${workspaceId}`)
      await workspace.detachSession(sessionId)
    },

    /** 挂账本：实体方法 `attachSession`（顶层没有）。`if-unassigned` 只在失败回滚用（见接口注释）。 */
    async attach(sessionId, workspaceId, when) {
      const workspace = registry.get(workspaceId)
      // 回滚不是"重新分配"：原工作区没了、或用户已经把它归到别处，就保持现状，不覆盖也不造幽灵归属。
      if (when === 'if-unassigned' && (workspace === undefined || ownerOf(sessionId) !== undefined)) return
      if (workspace === undefined) throw new Error(`${WORKSPACE_MISSING_MESSAGE} (attach): ${workspaceId}`)
      await workspace.attachSession(sessionId)
    },

    /** 确保归档：官方 `archiveSession(sessionId)`。归档是 registry **全局**的，与工作区账目无关
     *  （JSDoc 原文 "its workspace accounting — or lack of one — is irrelevant"）⇒ 没有工作区入参，调用方也不许再传。
     *  不带 `stopActivity` ⇒ 有活动即抛 `WorkspaceActiveSessionError`（→ `sessiondelete/live`，src/shared/errors.ts）。 */
    async archive(sessionId) {
      await registry.archiveSession(sessionId)
    },

    /** 清掉永久删除会话的置顶记录；旧宿主没有 `unpinSession` 时安静跳过，不把删除翻成失败。 */
    async unpin(sessionId) {
      if (typeof registry.unpinSession === 'function') await registry.unpinSession(sessionId)
    },

    async listSessions(options) {
      const sessionQuery = host.get('sessionQuery') as SessionQueryLike | undefined
      if (typeof sessionQuery?.listSessions !== 'function') return { available: false }
      const records = await sessionQuery.listSessions()
      const out: SessionIdentity[] = []
      const projection = options && projectionReadOf(host)
      const liveStore = projection && liveSessionsOf(host)
      for (const record of records) {
        const id = record.header?.id
        // 活体的未落盘事件只能按 id 补读。丢掉这条记录会把不完整的引用面误报为可用。
        if (record.live === true && (typeof id !== 'string' || id.trim() === '')) {
          throw new Error('session-delete: 活体会话缺少 sessionId')
        }
        if (typeof id !== 'string' || id === '') continue
        const parent = record.header?.parentSession
        const cwd = record.header?.cwd
        let title = ''
        if (record.header && projection && options.titleFor(id)) {
          try {
            title = cachedNameOf(projection, record.header, record.live ? liveStore?.get(id) : undefined)
          } catch {
            // 活体刚好退出，身份仍以本次清单为准。
          }
        }
        out.push({
          ...(title ? { title } : {}),
          sessionId: id,
          ...(typeof parent === 'string' && parent !== '' ? { parentSessionId: parent } : {}),
          projectDir: projectDirOfCwd(cwd),
          subagent: record.header?.origin === 'subagent',
          ...(record.header?.origin === 'side' ? { side: true } : {}),
          ...(typeof record.header?.createdAt === 'number' && record.header.createdAt > 0
            ? { createdAt: record.header.createdAt }
            : {}),
          ...(typeof record.header?.isSeeded === 'boolean' ? { isSeeded: record.header.isSeeded } : {}),
          ...(record.live === true ? { live: true } : {}),
        })
      }
      return { available: true, value: out }
    },

    /** 单趟缓存投影读：优先一次 `sessionPersistence.list()` + 同步 `sessions.list()`，直接从内存缓存取标题/label/提问时间与大小，避开全量日志重放与逐行 stat；省略 `ids` 时扫全量语料。 */
    async cachedSessionRows(ids, policy) {
      const read = await collectSessionHeaders(host, ids, policy)
      if (read.status !== 'ready') return read
      const rows = projectCollectedRows(read.collected, read.projection)
      // 与 listSessions 的最新创建优先序保持一致，并以 sessionId 打破平手保证跨页游标稳定。
      rows.sort((a, b) => {
        const diff = (b.createdAt ?? 0) - (a.createdAt ?? 0)
        if (diff !== 0) return diff
        if (a.sessionId < b.sessionId) return -1
        if (a.sessionId > b.sessionId) return 1
        return 0
      })
      if (policy.withMembers && ids === undefined) {
        return {
          status: 'ready',
          rows,
          membersOf: (parents: readonly string[]) => membersFromCollected(read.collected, parents),
        }
      }
      return { status: 'ready', rows }
    },

    /** 批级会话快照：一次全量采集同时产出请求 id 的行预取与请求父的后代闭包（写路径专用）。 */
    async batchSessionSnapshot(ids) {
      // 空清单与 `cachedSessionRows([], …)` 同口径：服务与缓存判过之后零宿主读。
      // 写路径只要 header 与闭包：不补 size，回退路径也只剩一趟语料列表读。
      const read = await collectSessionHeaders(
        host,
        ids.length === 0 ? [] : undefined,
        { sizeFailure: 'absent' },
        false,
      )
      if (read.status !== 'ready') return read
      const wanted = new Set(ids)
      const wantedCollected = new Map()
      for (const [id, item] of read.collected) if (wanted.has(id)) wantedCollected.set(id, item)
      const rows = new Map()
      for (const row of projectCollectedRows(wantedCollected, read.projection)) rows.set(row.sessionId, row)
      return {
        status: 'ready',
        snapshot: {
          rows,
          members: membersFromCollected(read.collected, ids),
          ownership: ownershipFromCollected(read.collected),
        },
      }
    },

    /**
     * 官方 `sessionQuery.filterSessions([{kind:'parent', values}])`，不自扫 `~/.dsh/sessions`。数传递闭包（孩子与孙代），
     *  `session-` 前缀两边都去掉再比，按调用方给的写法回键。`sessionQuery` 缺席或方法缺失 ⇒ `{available:false}`；服务在场时空入参零宿主调用。
     */
    async subagentMembersOf(parentIds) {
      const sessionQuery = host.get('sessionQuery') as SessionQueryLike | undefined
      if (typeof sessionQuery?.filterSessions !== 'function') return { available: false }
      return { available: true, value: await membersFor(sessionQuery, parentIds) }
    },

    async independentBranchesOf(parentIds) {
      const sessionQuery = host.get('sessionQuery') as SessionQueryLike | undefined
      if (typeof sessionQuery?.filterSessions !== 'function') return { available: false }
      return { available: true, value: await independentBranchesFor(sessionQuery, parentIds) }
    },

    /** 批量折日志标题：无标题与 rejected 同落「不在 map」；方法缺席或整次读抛错 ⇒ `{available:false}`——调用方逐条回退 `titleOf`，标题问题永不失败整档。 */
    async titleSnapshots(ids) {
      const sessionQuery = host.get('sessionQuery') as SessionQueryLike | undefined
      if (typeof sessionQuery?.readTitleSnapshots !== 'function') return { available: false }
      try {
        const out = new Map()
        for (const item of await sessionQuery.readTitleSnapshots([...new Set(ids)])) {
          const row = item as {
            readonly sessionId?: unknown
            readonly status?: unknown
            readonly value?: { readonly title?: { readonly title?: unknown } }
          } | null
          if (typeof row?.sessionId !== 'string' || row.status !== 'fulfilled') continue
          const title = row.value?.title?.title
          if (typeof title === 'string' && title !== '') out.set(row.sessionId, title)
        }
        return { available: true, value: out }
      } catch {
        return { available: false }
      }
    },

    /** 提问时间表：`sessionController.list()` 逐条 `sessionId`/`updatedAt`（正数才收；0 不是「1970 年提问过」）；服务缺席或抛错 ⇒ `{available:false}`。 */
    async sessionActivity() {
      const items = await tryControllerItems(host)
      if (items === undefined) return { available: false }
      const out = new Map<string, number>()
      for (const item of items) {
        if (typeof item !== 'object' || item === null) continue
        const row = item as { readonly sessionId?: unknown; readonly updatedAt?: unknown }
        if (typeof row.sessionId !== 'string') continue
        if (typeof row.updatedAt !== 'number' || !Number.isFinite(row.updatedAt) || row.updatedAt <= 0) continue
        out.set(row.sessionId, row.updatedAt)
      }
      return { available: true, value: out }
    },

    /** 持久化字节表：`sessionPersistence.list()` 的 `sizeBytes`（缺席 = 没有可信读数）。服务缺席 ⇒ `{ available: false }`；
     *  `list()` 抛错照抛——调用方整档 `io`，不拿空表冒充"没有大小"。 */
    async persistedSizes() {
      const persistence = host.get('sessionPersistence') as SessionPersistenceLike | null | undefined
      if (persistence === undefined || persistence === null || typeof persistence.list !== 'function') {
        return { available: false }
      }
      const out = new Map()
      for (const snapshot of await persistence.list()) {
        const id = snapshot.header?.id
        if (typeof id !== 'string' || id === '') continue
        const size = snapshot.sizeBytes
        out.set(id, typeof size === 'number' && Number.isFinite(size) ? size : undefined)
      }
      return { available: true, value: out }
    },

    /** 持久化服务是否在场：只探服务对象，不读列表。维护卡的孤儿判定需要把「服务在但列表读面坏了」失败关闭（ADR-0062）。 */
    persistenceMounted() {
      try {
        const persistence = host.get('sessionPersistence') as SessionPersistenceLike | null | undefined
        return persistence !== undefined && persistence !== null
      } catch {
        return false
      }
    },

    /** 投影缓存记录键集：只认已打开的存储域，**不拿服务缺席当空表**；域取不到/形状不符/`keys()` 抛错都回显式缺席。
     *  `keys()` 是域内存表的快照迭代器——与缓存服务读写的是同一份状态。 */
    // eslint-disable-next-line @typescript-eslint/require-await -- `keys()` 是同步内存读；Promise 只来自成员面的统一形状。
    async projectionCacheIds() {
      const table = projectionCacheTableOf(host)
      if (table === undefined) return { available: false }
      try {
        return { available: true, value: [...table.keys()] }
      } catch {
        return { available: false }
      }
    },

    /** 通过存储域批量删除投影缓存；写入失败原样抛给调用方。 */
    async dropProjectionCache(sessionIds) {
      if (sessionIds.length === 0) return { removed: 0 }
      const table = projectionCacheTableOf(host)
      if (table === undefined) {
        throw new Error('session-delete: 宿主的 session_projcache 存储域（批量删除面）不可用')
      }
      const unique = [...new Set(sessionIds)]
      return { removed: await table.deleteMany(unique) }
    },

    /** 整本读：`sessionQuery.readSession`（replay 校验、不 make live）。header 只投影折叠消费的三格；事件流原样交回，
     *  **逐条判形状**：不符就抛（上层折 `io`），不静默折成空正文。方法缺席抛「缺席」；读失败原样抛（含 `SESSION_QUERY_SESSION_NOT_FOUND`）。 */
    async readSession(sessionId) {
      const sessionQuery = host.get('sessionQuery') as SessionQueryLike | undefined
      if (typeof sessionQuery?.readSession !== 'function') {
        throw Object.assign(new Error('session-delete: sessionQuery.readSession 缺席'), {
          code: 'SESSION_REPLAY_UNAVAILABLE',
        })
      }
      const raw = (await sessionQuery.readSession(sessionId)) as {
        readonly session?: {
          readonly id?: unknown
          readonly createdAt?: number
          readonly cwd?: string
          readonly parentSession?: string
        }
        readonly events?: unknown
      } | null
      const head = raw?.session ?? {}
      if (head.id !== undefined && head.id !== sessionId)
        throw new Error('session-delete: sessionQuery.readSession 返回了其他会话')
      const listed = raw?.events
      if (!Array.isArray(listed)) {
        throw new Error('session-delete: sessionQuery.readSession 的事件流形状不符')
      }
      const events = []
      for (const item of listed) {
        if (!isCorpusEvent(item)) {
          throw new Error('session-delete: sessionQuery.readSession 的事件流形状不符')
        }
        events.push(item)
      }
      return {
        session: {
          ...(typeof head.createdAt === 'number' ? { createdAt: head.createdAt } : {}),
          ...(typeof head.cwd === 'string' ? { cwd: head.cwd } : {}),
          ...(typeof head.parentSession === 'string' ? { parentSession: head.parentSession } : {}),
        },
        events,
      }
    },

    /** 补暖能力：同时检验冷日志回写面（`coldSnapshot`）与持久化开句柄能力（`sessionPersistence.open`）。 */
    warmAvailable() {
      const persistence = host.get('sessionPersistence') as SessionPersistenceLike | null | undefined
      const read = projectionReadOf(host)
      return Promise.resolve(
        read?.cold !== undefined &&
          persistence !== undefined &&
          persistence !== null &&
          typeof persistence.open === 'function',
      )
    },

    /** 单条补暖：打开读句柄 → 一次读完整事件流 → 宿主 `coldSnapshot` 折并写回（fail-soft、fire-and-forget）。
     *  **快照返回值即终值**：`put` 是 durability 之后才改内存，事后按读面复查读不到这一行。
     *  0.3.0 删掉了 `coldSnapshot`、也没有替代的冷日志回写面（宿主明说 no cache-side cold refold）⇒ `unavailable`，UI 出「不支持」。
     *  句柄在 finally 里关，`close` 自己的 rejection 吞掉、不改已经折出的结果。 */
    async coldFillProjectionRow(sessionId) {
      const persistence = host.get('sessionPersistence') as SessionPersistenceLike | null | undefined
      const read = projectionReadOf(host)
      const cold = read?.cold?.bind(read)
      if (cold === undefined) return { status: 'unavailable' }
      if (persistence === undefined || persistence === null || typeof persistence.open !== 'function') {
        return { status: 'unavailable' }
      }
      let handle: SessionHandleLike | undefined
      try {
        handle = await persistence.open(sessionId, 'read')
        const { events } = await handle.read()
        if (!Array.isArray(events)) return { status: 'failed' }
        const snapshot = cold(handle.header, handle.inheritedEventCount, events)
        const title = typeof snapshot.values.title === 'string' ? snapshot.values.title : ''
        const label = subagentLabelOf(snapshot.values.subagent)
        return { status: 'filled', title, ...(label === '' ? {} : { label }) }
      } catch {
        return { status: 'failed' }
      } finally {
        // 形状判据：句柄少 `close` 时它的同步 TypeError 会盖掉上面的 return——那不是这一行折不出，
        // 是宿主形状不符（本端口一律降级不响亮失败）。
        if (handle !== undefined && typeof handle.close === 'function') {
          try {
            await handle.close()
          } catch {
            // close 的失败只多留一个句柄，不改已经折出的结果。
          }
        }
      }
    },
  }
}
