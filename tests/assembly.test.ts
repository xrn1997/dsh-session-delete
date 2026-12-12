import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as plugin from '../src/index.js'
import { createHostPort, projectDirOfCwd, projectKey } from '../src/ports/host-port.js'
import { createMemberPresence } from '../src/verbs/member-presence.js'
import { createHostStorageManifest } from '../src/trash/storage-manifest.js'
import { reconcileTrash } from '../src/trash/reconcile.js'
import { OFFICIAL_SESSION_DELETE_API_PREFIX, ROUTES } from '../src/shared/wire.js'
import { unescapeProjectKey } from '../src/shared/project-key.js'
import { deleteSession } from '../src/verbs/delete-session.js'
import type { DeleteDeps } from '../src/deps.js'
import type { TrashEntry } from '../src/trash/entry.js'
import { must } from './support/fixture.js'
import { trashEntry } from './support/world.js'

/**
 * 两个「接线用例」的共用夹具：**默认的窄镜像 ctx**、不是宿主模拟器。
 *
 * `createHostPort` / `createHostStorageManifest` 的真实绑定要起宿主才验得了（本轮不起宿主），
 * 这两组用例钉的是**接线形状**：
 *  - 宿主成员被调到（哪个服务、哪个方法、什么入参、什么顺序），
 *  - 纯算法（projectKey / 兜底 / 排序 / key 映射）的行为。
 * 夹具只声明被接线代码真正声明的东西（`host-port.ts` 的 `HostCtxLike`、`trash/storage-manifest.ts` 的 `StorageDomainCtxLike`），
 * 所以它不会替实现兜住一个不存在的宿主成员——写错的成员名会让用例红而不是被夹具喂绿。
 */

/* ------------------------------------------------------------------ *
 * 宿主服务层端口（createHostPort）
 * ------------------------------------------------------------------ */

function makeEnv(over: {
  workspaces?: Array<{ id: string; sessionIds: string[] }>
  archived?: string[]
  headers?: Record<string, { cwd?: string }>
  activity?: unknown[]
  projectionCache?: unknown
  /** `ctx.get('sessions')` 的替身（live store 的窄面：`get` + `liveEntryFor`）。 */
  sessions?: unknown
  /** `ctx.get('agents')` 的替身（捕获 `resume`/`create` 返回的 AgentHandle）。 */
  agents?: unknown
  /** `ctx.inject` 的替身：捕获延迟挂载的 agents 服务。 */
  inject?: (names: readonly string[], callback: (ctx: { get(name: string): unknown }) => void) => void
  /** `ctx.get('sessionController')` 的替身（通告"加回"时取摘要的那一处）。 */
  sessionController?: unknown
  /** `ctx.get('sessionQuery')` 的替身。`listSessions` 给无主子会话扫描；`filterSessions` 给闭包。
   *  `filterSessions` 可缺席：用例要钉「服务在场、方法不在」那一支的缺席（不是空表）。 */
  sessionQuery?: {
    listSessions?: () => Promise<Array<{ header?: { id?: string; cwd?: string; parentSession?: string; origin?: string } }>>
    filterSessions?: (filters: Array<{ kind: string; values: string[] }>) => Promise<Array<{ header: { id?: string; cwd?: string; parentSession?: string; origin?: string } }>>
  }
  /** `ctx.emit` 的替身（通告走的就是它）。 */
  emit?: (name: string, ...args: unknown[]) => void
} = {}) {
  const calls: string[] = []
  const workspaces = (over.workspaces ?? []).map(w => ({
    id: w.id,
    sessionIds: w.sessionIds,
    detachSession: async (id: string) => { calls.push(`detachSession(${w.id},${id})`) },
    attachSession: async (id: string) => { calls.push(`attachSession(${w.id},${id})`) },
  }))
  const ctx = {
    workspaceRegistry: {
      list: () => { calls.push('registry.list()'); return workspaces },
      get: (id: string) => { calls.push(`registry.get(${id})`); return workspaces.find(w => w.id === id) },
      archivedSessionIds: over.archived ?? [],
      unarchiveSession: async (id: string) => { calls.push(`registry.unarchiveSession(${id})`) },
      archiveSession: async (id: string) => { calls.push(`registry.archiveSession(${id})`) },
    },
    waterfall: async (name: string, args: { sessionId: string }, next: () => Promise<unknown[]>) => {
      calls.push(`waterfall(${name},${args.sessionId})`)
      return over.activity ?? (await next())
    },
    get: (name: string) => {
      calls.push(`get(${name})`)
      if (name === 'sessionProjectionCache') return over.projectionCache
      if (name === 'sessions') return over.sessions
      if (name === 'sessionPersistence') {
        return {
          stat: async (id: string) => {
            calls.push(`sessionPersistence.stat(${id})`)
            const header = (over.headers ?? {})[id]
            return header === undefined ? undefined : { header }
          },
        }
      }
      if (name === 'agents') return over.agents
      if (name === 'sessionController') return over.sessionController
      if (name === 'sessionQuery') return over.sessionQuery
      return undefined
    },
    emit: (name: string, ...args: unknown[]) => {
      calls.push(`emit(${name})`)
      over.emit?.(name, ...args)
    },
    inject: over.inject,
  }
  return { ctx, calls }
}

describe('宿主服务层端口的接线', () => {
  it('十五个方法都返回 Promise，且没有一个还停在 not wired yet', async () => {
    const { ctx } = makeEnv({ workspaces: [{ id: 'ws-1', sessionIds: ['s1'] }], headers: { s1: { cwd: 'C:/p' } } })
    const host = createHostPort(ctx)
    const results = [
      host.workspaceOf('s1'), host.projectDirOf('s1'), host.titleOf('s1'),
      host.isLive('s1'), host.isArchived('s1'), host.unarchive('s1'),
      host.detach('s1', 'ws-1'), host.attach('s1', 'ws-1'), host.archive('s1'),
      host.workspaceExists('ws-1'),
      // 后面这几个是收尾用的（摘活体 + 两条如实通告 + 清单的两个只读/取数面），契约都是"不抛"。
      // 一组会话的通告只走一条路：单条就是长度为 1 的批。
      host.evictLive('s1'), host.announceRemoved('s1'), host.announceRestored(['s1']),
      host.subagentMembersOf(['s1']), host.listSessions(),
    ]
    expect(results.length).toBe(15)
    for (const r of results) expect(r).toBeInstanceOf(Promise)
    await expect(Promise.all(results)).resolves.toBeDefined()
  })

  it('projectDirOf 用宿主的 projectKey 算法（`--<cwd 里的分隔符换成 ->--`），undefined cwd 走 _no-cwd', async () => {
    const { ctx } = makeEnv({ headers: {
      a: { cwd: 'C:/Users/dev' },
      b: {},
      c: { cwd: 'C:\\develop\\GitHub\\dsh-session-delete' },
      d: { cwd: '/home/dev/project' },
    } })
    const host = createHostPort(ctx)
    // 分隔符（`/` `\` `:`）**连续出现只折成一个 `-`**（`C:\` 两字符 → 一个 `-`），两端再裹 `--`；cwd 缺席落 `_no-cwd`。
    expect(await host.projectDirOf('a')).toBe('--C-Users-dev--')
    expect(await host.projectDirOf('b')).toBe('_no-cwd')
    expect(await host.projectDirOf('c')).toBe('--C-develop-GitHub-dsh-session-delete--')
    // Linux 的绝对路径没有盘符、开头就是 `/`：折出来的名字不能以 `-` 开头（那是 `--` 包裹的东西）
    expect(await host.projectDirOf('d')).toBe('--home-dev-project--')
  })

  // 编码（Node 半，逐字镜像宿主）与解码（`shared/project-key.ts`，客户端用它渲染回收站组头）是**一对**：
  // 只钉一边等于没钉——字母表在任一侧漂了，组头就会静默显示错。分隔符折叠是有损的，
  // 所以往返只断言**非分隔符字符**（中文、空格、字面 `~`）能原样回来。
  it('projectKey 的转义与 shared 的还原配对（往返）', async () => {
    const { ctx } = makeEnv({ headers: { s1: { cwd: 'D:/develop/中文 目录/~literal' } } })
    const key = await createHostPort(ctx).projectDirOf('s1')
    expect(key).toBeDefined()
    const back = unescapeProjectKey(key as string)
    expect(back).toContain('中文')      // 多字节字符走 ~XXXX
    expect(back).toContain(' 目录')     // 空格同样走转义，还原后仍是空格
    expect(back).toContain('~literal')  // 字面 `~` 编成 ~007E，还原后不许变成别的字符
  })

  // 删除计划、列表投影与对账重建共用这一支：只有**缺席** cwd 才落 `_no-cwd`；空串是"读到了一个
  // 空路径"，照常编码。三处各写一遍三元式时，`''` 迟早有一处落成 `_no-cwd`，同一条会话在
  // 删除、恢复与孤儿扫描里就会指向两个目录。
  // 期望值写绝对值，不写 `projectKey('')`：自指的断言换一份同样自洽、但与宿主漂开的算法也照样绿。
  // 宿主那条 `projectKey` 对空串直接抛（`cannot encode an empty project path`）；这里是有意兜底
  // （见 `src/shared/project-key.ts` 头注）。
  it('项目目录名只有一支判据（`projectDirOfCwd`）：缺席 ⇒ `_no-cwd`，空串照常编码', () => {
    expect(projectDirOfCwd(undefined)).toBe('_no-cwd')
    expect(projectDirOfCwd('')).toBe('--root--')
    expect(projectDirOfCwd('')).not.toBe('_no-cwd')
    expect(projectDirOfCwd('D:/develop/GitHub/dsh-session-delete')).toBe('--D-develop-GitHub-dsh-session-delete--')
    expect(projectKey('D:/develop/p')).toBe('--D-develop-p--')
  })

  it('projectDirOf 的 cwd 来自公开 sessionPersistence.stat（不再读私有的 readSessionHeader）', async () => {
    const { ctx, calls } = makeEnv({ headers: { s9: { cwd: 'C:/x' } } })
    await createHostPort(ctx).projectDirOf('s9')
    expect(calls).toEqual([
      'get(agents)',
      'get(sessions)',
      'get(sessionPersistence)',
      'sessionPersistence.stat(s9)',
    ])
  })

  // header 读面保留宿主原来的优先级：live 会话的 header 先答，不落持久化。
  it('header 读面优先用 live sessions.get(id).header', async () => {
    const { ctx, calls } = makeEnv({
      headers: { s1: { cwd: 'C:/persisted' } },
      sessions: {
        get: () => ({ header: { cwd: 'C:/live' } }),
        liveEntryFor: () => undefined,
      },
    })
    expect(await createHostPort(ctx).projectDirOf('s1')).toBe('--C-live--')
    expect(calls).not.toContain('sessionPersistence.stat(s1)')
  })

  // 未知会话：公开 stat 回 undefined，就是未命中；与 `workspaceOf` 同一口径回 `undefined`——
  // 否则 `delete-session.ts` 里 `if (!projectDir) throw verbError('not-found', …)` 的 `!projectDir` 永远是假。
  it('projectDirOf 对未知会话返回 undefined（stat 的 miss 不算故障）', async () => {
    const { ctx } = makeEnv({ headers: { s1: { cwd: 'C:/p' } } })
    expect(await createHostPort(ctx).projectDirOf('ghost')).toBeUndefined()
  })

  // 公开服务缺席是形状漂移，不偷偷回退私有方法：projectDirOf 响亮失败，titleOf 按契约降级空串。
  it('sessionPersistence 缺席：projectDirOf 抛错、titleOf 回空串', async () => {
    const { ctx } = makeEnv({ headers: { s1: { cwd: 'C:/p' } } })
    const host = createHostPort({
      ...ctx,
      get: (name: string) => (name === 'sessionPersistence' ? undefined : ctx.get(name)),
    })
    await expect(host.projectDirOf('s1')).rejects.toThrow(/sessionPersistence/)
    expect(await host.titleOf('s1')).toBe('')
  })

  describe('listSessions（无主子会话扫描的语料）', () => {
    it('把 header 折成 id/parent/projectDir/subagent；缺 id 的记录跳过', async () => {
      const { ctx } = makeEnv({
        sessionQuery: {
          listSessions: async () => [
            { header: { id: 'session-root', cwd: 'C:/p', origin: 'subagent', parentSession: 'session-gone' } },
            { header: { id: 'session-kid', cwd: 'C:/p', parentSession: 'session-root' } },
            { header: { cwd: 'C:/p' } },
          ],
          filterSessions: async () => [],
        },
      })
      expect(await createHostPort(ctx).listSessions()).toEqual({
        available: true,
        value: [
          { sessionId: 'session-root', parentSessionId: 'session-gone', projectDir: '--C-p--', subagent: true },
          { sessionId: 'session-kid', parentSessionId: 'session-root', projectDir: '--C-p--', subagent: false },
        ],
      })
    })

    it('sessionQuery 没挂 / 没有 listSessions ⇒ { available:false }，不冒充空语料', async () => {
      const { ctx } = makeEnv({})
      await expect(createHostPort(ctx).listSessions()).resolves.toEqual({ available: false })
      const withQuery = makeEnv({ sessionQuery: { filterSessions: async () => [] } })
      await expect(createHostPort(withQuery.ctx).listSessions()).resolves.toEqual({ available: false })
    })
  })

  // 盘上后代的两个调用点（删除带走的孩子 / 清单与 purge 的盘上残留）共用这一份读面：
  // 走官方 `sessionQuery.filterSessions` 的 `kind:'parent'` 一支（宿主判据逐字是
  // `filter.values.includes(record.header.parentSession ?? null)`），不自扫 `~/.dsh/sessions`。
  // 归堆必须**按去掉 `session-` 前缀后的 id** 算：本机实测父会话自己的 header id
  // 带前缀（`session-ac07f2bb-…`）、它的子会话写的 `parentSession` 也带前缀，而 v3 代的老 id 不带 ⇒ 两种写法是同一个父。
  describe('subagentMembersOf（批量点后代）', () => {
    it('一次 BFS 问多个父，按调用方给的写法交回成员；空清单零调用', async () => {
      const asked: string[][] = []
      const { ctx } = makeEnv({
        sessionQuery: {
          listSessions: async () => [],
          filterSessions: async (filters) => {
            const values = new Set(filters[0]?.values ?? [])
            asked.push([...values])
            return [
              { header: { id: 'session-k1', parentSession: 'session-a', origin: 'subagent' } },
              { header: { id: 'k2', parentSession: 'b', origin: 'subagent' } },
            ].filter((r) => values.has(r.header.parentSession))
          },
        },
      })
      const port = createHostPort(ctx)
      expect(await port.subagentMembersOf(['session-a', 'b'])).toEqual({
        available: true,
        value: {
          'session-a': [{ sessionId: 'session-k1', projectDir: '_no-cwd' }],
          b: [{ sessionId: 'k2', projectDir: '_no-cwd' }],
        },
      })
      expect(asked).toHaveLength(2) // 第一层 a/b，第二层 k1/k2 问空即停
      asked.length = 0
      expect(await port.subagentMembersOf([])).toEqual({ available: true, value: {} })
      expect(asked).toHaveLength(0)
    })

    it('普通 fork 不算成员：parentSession 在、origin 不在 ⇒ 不进组，也不穿透它的 subagent 孩子', async () => {
      const asked: string[][] = []
      const { ctx } = makeEnv({
        sessionQuery: {
          filterSessions: async (filters) => {
            const values = new Set(filters[0]?.values ?? [])
            asked.push([...values])
            return [
              { header: { id: 'session-fork', parentSession: 'session-parent' } },
              { header: { id: 'session-real-child', parentSession: 'session-parent', origin: 'subagent' } },
              { header: { id: 'session-fork-child', parentSession: 'session-fork', origin: 'subagent' } },
            ].filter((r) => values.has(r.header.parentSession))
          },
        },
      })
      const read = await createHostPort(ctx).subagentMembersOf(['session-parent'])
      expect(read).toEqual({
        available: true,
        value: { 'session-parent': [{ sessionId: 'session-real-child', projectDir: '_no-cwd' }] },
      })
      expect(asked).toHaveLength(2)
      expect(asked[1]).not.toContain('session-fork')
    })

    it('fork 自己做根时它的 subagent 孩子照常算成员（过滤只针对遇到的非 subagent 记录）', async () => {
      const { ctx } = makeEnv({
        sessionQuery: {
          filterSessions: async (filters) => {
            const values = new Set(filters[0]?.values ?? [])
            return [
              { header: { id: 'session-fork-child', parentSession: 'session-fork', origin: 'subagent' } },
            ].filter((r) => values.has(r.header.parentSession))
          },
        },
      })
      const read = await createHostPort(ctx).subagentMembersOf(['session-fork'])
      expect(read).toEqual({
        available: true,
        value: { 'session-fork': [{ sessionId: 'session-fork-child', projectDir: '_no-cwd' }] },
      })
    })

    it('调官方 filterSessions 的 kind:"parent"，两种前缀写法归到同一个父（清单的计数就是成员长度）', async () => {
      const seen: Array<Array<{ kind: string; values: string[] }>> = []
      const { ctx } = makeEnv({
        sessionQuery: {
          filterSessions: async (filters) => {
            seen.push(filters)
            // 每条都带 `header.id`——那是宿主记录本来就有的一件（闭包靠它去重与往下问，
            // 缺 id 的记录整条跳过，见下面那条用例）
            return [
              { header: { id: 'session-k1', parentSession: 'session-a', origin: 'subagent' } },
              { header: { id: 'session-k2', parentSession: 'session-a', origin: 'subagent' } },
              { header: { id: 'k3', parentSession: 'a', origin: 'subagent' } },
              { header: { id: 'session-kz', parentSession: 'session-z' } }, // 没问它的父：不许混进结果
            ]
          },
        },
      })
      const read = await createHostPort(ctx).subagentMembersOf(['session-a', 'b'])
      // 只钉"问了什么"，不钉顺序：宿主那一支的判据是 `values.includes(...)`，顺序对它无意义
      expect(seen[0]).toEqual([{ kind: 'parent', values: ['session-a', 'a', 'session-b', 'b'].sort() }])
      expect(read.available).toBe(true)
      if (!read.available) throw new Error('sessionQuery 在场时不该缺席')
      expect(Object.fromEntries(Object.entries(read.value).map(([id, list]) => [id, list.length]))).toEqual({
        'session-a': 3,
        b: 0,
      })
    })

    it('sessionQuery 没挂（可选服务缺席）⇒ { available:false }，不拿空表冒充"没有后代"', async () => {
      const { ctx } = makeEnv({}) // get('sessionQuery') 回 undefined
      await expect(createHostPort(ctx).subagentMembersOf(['session-a'])).resolves.toEqual({ available: false })
    })

    it('sessionQuery 在场但 filterSessions 缺席（不是函数）⇒ { available:false }，同样不冒充"没有后代"', async () => {
      const { ctx } = makeEnv({ sessionQuery: { listSessions: async () => [] } })
      await expect(createHostPort(ctx).subagentMembersOf(['p'])).resolves.toEqual({ available: false })
    })

    it('入参为空 ⇒ { available:true, value:{} }，一次宿主调用都不发（别为一张空清单去扫全库）', async () => {
      let called = 0
      const { ctx } = makeEnv({
        sessionQuery: {
          filterSessions: async () => { called++; return [] },
        },
      })
      await expect(createHostPort(ctx).subagentMembersOf([])).resolves.toEqual({ available: true, value: {} })
      expect(called).toBe(0)
    })
  })

  // 删除要带走整个组，先得知道**后代是谁、目录在哪**。身份与 cwd 都取宿主自己的记录（官方 `filterSessions`
  // 的 `kind:'parent'` 那一支交回的是带 `header` 的记录克隆，而那一支只会交出**带 `parentSession`** 的记录），
  // 项目目录用我们**已在端口里逐字镜像**的 `projectKey` 从 cwd 反推（与 `projectDirOf` 同一根算法，不另起一套）。
  describe('subagentMembersOf（删除时把盘上的孩子点出来）', () => {
    it('交回每个孩子的 sessionId 与项目目录（cwd 走同一个 projectKey 算法）', async () => {
      const { ctx } = makeEnv({
        sessionQuery: {
          filterSessions: async () => [
            { header: { id: 'session-child1', parentSession: 'session-parent', cwd: 'C:/develop/p', origin: 'subagent' } },
            { header: { id: 'session-child2', parentSession: 'session-parent', cwd: 'C:\\develop\\p', origin: 'subagent' } },
          ],
        },
      })
      expect(await createHostPort(ctx).subagentMembersOf(['session-parent'])).toEqual({
        available: true,
        value: {
          'session-parent': [
            { sessionId: 'session-child1', projectDir: '--C-develop-p--' },
            { sessionId: 'session-child2', projectDir: '--C-develop-p--' },
          ],
        },
      })
    })

    it('问的是这个父：values 带上它两种写法；parent 自己不混进来（宿主按 header.parentSession 判）', async () => {
      const seen: unknown[] = []
      const { ctx } = makeEnv({
        sessionQuery: {
          filterSessions: async (filters) => { seen.push(filters); return [] },
        },
      })
      await createHostPort(ctx).subagentMembersOf(['bare-parent'])
      expect(seen[0]).toEqual([{ kind: 'parent', values: ['bare-parent', 'session-bare-parent'].sort() }])
    })

    it('header 缺 id ⇒ 这个孩子点不出来，跳过它（不拿目录名冒充身份）；缺 cwd 走 _no-cwd', async () => {
      const { ctx } = makeEnv({
        sessionQuery: {
          filterSessions: async () => [
            { header: { parentSession: 'p', cwd: 'C:/x' } },
            { header: { id: 'session-kid', parentSession: 'p', createdAt: 1, origin: 'subagent' } },
          ],
        },
      })
      expect(await createHostPort(ctx).subagentMembersOf(['p'])).toEqual({
        available: true,
        value: { p: [{ sessionId: 'session-kid', projectDir: '_no-cwd' }] },
      })
    })

    it('sessionQuery 没挂 ⇒ { available:false }（删除侧据此只删父，不因此失败）', async () => {
      const { ctx } = makeEnv({})
      await expect(createHostPort(ctx).subagentMembersOf(['p'])).resolves.toEqual({ available: false })
    })
  })

  // 级联的那个「组」是**全部后代**，不是"直接孩子"（issue #1）：宿主客户端对所有 `origin:"subagent"`
  // 一律藏行 ⇒ 深度 ≥2 上"删了父还剩多少本来看不见"原样存在。往下问只有一条路：`kind:'parent'`
  // 一次问一层——官方的 `traceSession` 在父已经进回收站时认不出目标（`SESSION_QUERY_SESSION_NOT_FOUND`）。
  describe('subagentMembersOf 走传递闭包', () => {
    /** 按 `values` 作答的替身：宿主那一支的判据逐字是 `values.includes(record.header.parentSession ?? null)`。 */
    function closing(
      records: Array<{ id: string; parentSession?: string; cwd?: string }>,
      asked: string[][],
    ) {
      return {
        filterSessions: async (filters: Array<{ kind: string; values: string[] }>) => {
          const values = new Set(filters[0]?.values ?? [])
          asked.push([...values])
          return records
            .filter(r => typeof r.parentSession === 'string' && values.has(r.parentSession))
            .map(r => ({ header: { ...r, origin: 'subagent' } }))
        },
      }
    }

    it('孩子与孙代都算进同一个数，且真的往下问到问空为止', async () => {
      const asked: string[][] = []
      const { ctx } = makeEnv({ sessionQuery: closing([
        { id: 'session-kid', parentSession: 'session-root', cwd: 'C:/p' },
        { id: 'session-grandkid', parentSession: 'session-kid', cwd: 'C:/p' },
        { id: 'session-greatkid', parentSession: 'session-grandkid', cwd: 'C:/p' },
      ], asked) })
      const read = await createHostPort(ctx).subagentMembersOf(['session-root'])
      expect(read.available).toBe(true)
      if (!read.available) throw new Error('sessionQuery 在场时不该缺席')
      expect(read.value['session-root']).toHaveLength(3)
      expect(asked.length).toBe(4) // 根 / kid / grandkid / greatkid 各问一层，第五层没有记录就停
      expect(asked[1]).toEqual(expect.arrayContaining(['kid', 'session-kid']))
    })

    it('subagentMembersOf 交回全部后代 ⇒ 删父时孙代也一起搬进回收站', async () => {
      const asked: string[][] = []
      const { ctx } = makeEnv({ sessionQuery: closing([
        { id: 'session-kid', parentSession: 'session-root', cwd: 'C:/p' },
        { id: 'session-grandkid', parentSession: 'session-kid', cwd: 'C:/p' },
        { id: 'session-greatkid', parentSession: 'session-grandkid', cwd: 'C:/p' },
      ], asked) })
      expect(await createHostPort(ctx).subagentMembersOf(['session-root'])).toEqual({
        available: true,
        value: {
          'session-root': [
            { sessionId: 'session-kid', projectDir: '--C-p--' },
            { sessionId: 'session-grandkid', projectDir: '--C-p--' },
            { sessionId: 'session-greatkid', projectDir: '--C-p--' },
          ],
        },
      })
    })

    it('多个请求根有父子关系时，父闭包仍包含子根及其后代', async () => {
      const asked: string[][] = []
      const { ctx } = makeEnv({
        sessionQuery: closing([
          { id: 'session-kid', parentSession: 'session-root' },
          { id: 'session-grand', parentSession: 'session-kid' },
        ], asked),
      })
      const read = await createHostPort(ctx).subagentMembersOf(['session-root', 'session-kid'])
      expect(read).toEqual({
        available: true,
        value: {
          'session-root': [
            { sessionId: 'session-kid', projectDir: '_no-cwd' },
            { sessionId: 'session-grand', projectDir: '_no-cwd' },
          ],
          'session-kid': [{ sessionId: 'session-grand', projectDir: '_no-cwd' }],
        },
      })
    })

    // 行数与宿主调用次数**脱钩**：一层一次，而不是每行各扫一遍库（清单可以有几百行）。
    it('多个父合在一起问 ⇒ 层数决定调用次数，与行数无关', async () => {
      const asked: string[][] = []
      const { ctx } = makeEnv({ sessionQuery: closing([
        { id: 'session-kid1', parentSession: 'session-p1' },
        { id: 'session-kid2', parentSession: 'session-p2' },
        { id: 'session-grand', parentSession: 'session-kid1' },
      ], asked) })
      const read = await createHostPort(ctx).subagentMembersOf(['session-p1', 'session-p2'])
      expect(read.available).toBe(true)
      if (!read.available) throw new Error('sessionQuery 在场时不该缺席')
      expect({
        'session-p1': read.value['session-p1']?.length,
        'session-p2': read.value['session-p2']?.length,
      }).toEqual({ 'session-p1': 2, 'session-p2': 1 })
      expect(asked.length).toBe(3) // 最深那支三层 ⇒ 三次，两行也一样
    })

    // 环本来不该出现（`parentSession` 是一条有向边），出现时（手工改过日志 / 宿主 bug）代价必须是
    // "少数一条"，而不是把清单读挂死。
    it('记录里有环 ⇒ 每个后代只数一次，且不会无限往下问', async () => {
      const asked: string[][] = []
      const { ctx } = makeEnv({ sessionQuery: closing([
        { id: 'session-a', parentSession: 'session-root' },
        { id: 'session-root', parentSession: 'session-a' },
        { id: 'session-b', parentSession: 'session-a' },
      ], asked) })
      const read = await createHostPort(ctx).subagentMembersOf(['session-root'])
      expect(read.available).toBe(true)
      if (!read.available) throw new Error('sessionQuery 在场时不该缺席')
      expect(read.value['session-root']).toHaveLength(2)
      expect(asked.length).toBe(3)
    })
  })

  // 公开 stat 的 miss 由 `undefined` 表达，读盘失败必须**照抛**——不许被伪装成「无此会话」
  // （伪装了会让读盘失败以 `not-found` 回客户端，用户以为会话不存在，实际上盘读不了）。
  it('projectDirOf 对持久化读故障照抛（miss 由 undefined 表达）', async () => {
    const { ctx } = makeEnv()
    const host = createHostPort({
      ...ctx,
      get: (name: string) => (name === 'sessionPersistence'
        ? { stat: async () => { throw new Error('ENOENT: 账本读不了') } }
        : ctx.get(name)),
    })
    await expect(host.projectDirOf('s1')).rejects.toThrow(/ENOENT/)
  })

  // 端到端：未知会话走删除动词。修复前 projectDirOf 裸抛 ⇒ 动词的 not-found 分支够不到，
  // 客户端拿到的是 `sessiondelete/io`；现在必须是 `sessiondelete/not-found`（src/shared/wire.ts）。
  // 顺带钉住「零副作用」：not-found 在**任何** fs 动作之前就抛出。
  it('未知会话走删除动词 ⇒ sessiondelete/not-found（不是 io），且没碰文件系统', async () => {
    const { ctx } = makeEnv({})
    const touched: string[] = []
    const forbidden = (name: string) => async () => { touched.push(name); return undefined }
    const host = createHostPort(ctx)
    const deps = {
      fs: {
        exists: forbidden('fs.exists'), sizeOfDir: forbidden('fs.sizeOfDir'),
        ensureDir: forbidden('fs.ensureDir'),
        rename: forbidden('fs.rename'),
      },
      host,
      // 删除路径上不该有清册读：四个面一起设伏（`raw` 也在内——它是 pure 读面的事，删除动词不该碰）。
      // 将来谁在删除路径上顺手读清册，这条用例会当场红（局部 fs 与这条不完整 ledger 靠下面的强转通过类型）。
      ledger: {
        list: forbidden('ledger.list'),
        raw: forbidden('ledger.raw'),
        add: forbidden('ledger.add'),
        remove: forbidden('ledger.remove'),
      },
      home: '/no-such-home',
      presence: createMemberPresence(host),
      now: () => 0,
    } as unknown as DeleteDeps
    await expect(deleteSession(deps)('ghost')).rejects.toMatchObject({ code: 'sessiondelete/not-found' })
    expect(touched).toEqual([])
  })

  it('workspaceOf 从 registry.list() 的实体里按 sessionIds 认领；不在任何账本里返回 undefined', async () => {
    const { ctx } = makeEnv({
      workspaces: [{ id: 'ws-a', sessionIds: ['s1'] }, { id: 'ws-b', sessionIds: ['s2', 's3'] }],
    })
    const host = createHostPort(ctx)
    expect(await host.workspaceOf('s3')).toBe('ws-b')
    expect(await host.workspaceOf('nope')).toBeUndefined()
  })

  it('isLive：waterfall("workspace/session-activity", {sessionId}) 空数组=无活动，非空=判 live；与宿主同源', async () => {
    const idle = makeEnv()
    expect(await createHostPort(idle.ctx).isLive('s1')).toBe(false)
    expect(idle.calls).toContain('waterfall(workspace/session-activity,s1)')

    const busy = makeEnv({ activity: [{ kind: 'turn' }] })
    expect(await createHostPort(busy.ctx).isLive('s1')).toBe(true)
  })

  it('isArchived 读 registry 的 archivedSessionIds 集合', async () => {
    const { ctx } = makeEnv({ archived: ['s1'] })
    const host = createHostPort(ctx)
    expect(await host.isArchived('s1')).toBe(true)
    expect(await host.isArchived('s2')).toBe(false)
  })

  it('detach / attach 走 registry.get(workspaceId) 实体上的方法（顶层没有这两个方法）', async () => {
    const { ctx, calls } = makeEnv({ workspaces: [{ id: 'ws-1', sessionIds: ['s1'] }] })
    const host = createHostPort(ctx)
    await host.detach('s1', 'ws-1')
    await host.attach('s1', 'ws-1')
    expect(calls).toEqual(['get(agents)', 'registry.get(ws-1)', 'detachSession(ws-1,s1)', 'registry.get(ws-1)', 'attachSession(ws-1,s1)'])
  })

  // 失败回滚用的窄口：不是"重新分配"——会话已被归到别处、或原工作区已删，都保持现状。
  it('attach 的 if-unassigned：已归属 / 工作区已删时安静跳过，未归属才挂', async () => {
    const { ctx, calls } = makeEnv({
      workspaces: [{ id: 'ws-1', sessionIds: ['s1'] }, { id: 'ws-2', sessionIds: ['s2'] }],
    })
    const host = createHostPort(ctx)
    const attached = (): string[] => calls.filter((call) => call.startsWith('attachSession'))

    // 已归属到**别的工作区**：保持现状，不拽回原工作区。
    await host.attach('s2', 'ws-1', 'if-unassigned')
    expect(attached()).toEqual([])

    // 原工作区在计划后消失 + 未归属：安静跳过，不抛、不造幽灵归属。
    await expect(host.attach('s3', 'gone', 'if-unassigned')).resolves.toBeUndefined()
    expect(attached()).toEqual([])

    // 未归属 + 原工作区还在：正常挂回。
    await host.attach('s3', 'ws-1', 'if-unassigned')
    expect(attached()).toEqual(['attachSession(ws-1,s3)'])
  })

  it('detach / attach 遇到未知工作区**响亮失败**，不静默当成功', async () => {
    const { ctx } = makeEnv()
    const host = createHostPort(ctx)
    await expect(host.detach('s1', 'gone')).rejects.toThrow(/workspace/)
    await expect(host.attach('s1', 'gone')).rejects.toThrow(/workspace/)
  })

  // 恢复拿它判"记下的工作区还在不在"：宿主的「删除工作区」只删注册、保留目录与日志 ⇒
  // 回收站里的老条目可能指着一个已经不存在的工作区。这个判据**不抛**（registry.get 是同步 Map 查找），
  // 才好在写任何字节之前问一遍。
  it('workspaceExists 走 registry.get：在 ⇒ true，不在 ⇒ false，不抛', async () => {
    const { ctx, calls } = makeEnv({ workspaces: [{ id: 'ws-1', sessionIds: ['s1'] }] })
    const host = createHostPort(ctx)
    expect(await host.workspaceExists('ws-1')).toBe(true)
    expect(await host.workspaceExists('gone')).toBe(false)
    expect(calls).toEqual(['get(agents)', 'registry.get(ws-1)', 'registry.get(gone)'])
  })

  // 这是本仓走宿主**内部入口**的几处之一（另见 captureAgentHandles 与 `announceRemoved` 的转发事件）——
  // `dsh-session` 的 SessionStore：会话列表 = 持久化 ∪ 活体，
  // 搬文件摘不掉活体，只有 `liveEntryFor(session).detach()` 这一条路（宿主 owner 自己用的那条）。
  // 判据是三态：`evicted`/`not-live` = 宿主列表已经不含它（可以据此如实通告客户端）；
  // `unknown` = 读不到或摘不掉 ⇒ **不通告**（发了就是假话，重连后那一行会自己长回来）。
  it('evictLive：经 ctx.get(\'sessions\') 拿 live store，liveEntryFor(session).detach() 摘掉即 evicted', async () => {
    const detached: string[] = []
    const session = { id: 's1' }
    let live = true
    const store = {
      get: (id: string) => (id === 's1' && live ? session : undefined),
      liveEntryFor: (s: unknown) => ({ detach: () => { live = false; detached.push((s as { id: string }).id) } }),
    }
    const { ctx, calls } = makeEnv({ sessions: store })
    expect(await createHostPort(ctx).evictLive('s1')).toBe('evicted')
    expect(detached).toEqual(['s1'])
    expect(calls).toContain('get(sessions)')
  })

  // `SessionController` 把 `agents.resume/create` 返回的 AgentHandle 丢掉；本端口在服务实例上包一层，
  // 按会话 id 留住 handle，删除时调用它的 dispose（宿主自己的外层 teardown：关写句柄、摘 agent/session）。
  // 没有这一步，恢复后旧 agent 会拦住 prompt（真机事故 2026-10-21）。
  it('evictLive：捕获 agents.resume 返回的 AgentHandle，连 agent 一起 dispose', async () => {
    const detached: string[] = []
    const disposed: string[] = []
    const handle = { agent: { id: 's1' }, dispose: async () => { disposed.push('s1') } }
    const agents = { resume: async () => handle, create: async () => handle }
    const session = { id: 's1' }
    let live = true
    const sessions = {
      get: (id: string) => (id === 's1' && live ? session : undefined),
      liveEntryFor: () => ({ detach: () => { live = false; detached.push('s1') } }),
    }
    const { ctx } = makeEnv({ agents, sessions })
    const port = createHostPort(ctx)
    await agents.resume()
    expect(await port.evictLive('s1')).toBe('evicted')
    expect(detached).toEqual(['s1'])
    expect(disposed).toEqual(['s1'])
  })

  // 真机事故（2026-10-21）：cordis 的 traceable 服务代理每次读函数都会新包一层（`createShadowMethod`），
  // 所以 `service[name] !== wrapped` 是**必然**的假警报。旧安装器在这里抛，循环还没走到 `create`
  // ⇒ 新建会话的 handle 一个都没捕获；恢复后旧 agent 留在 `ctx.agents` 里，`resolve()` 直接命中它。
  // 这条用例用同一个"读函数返回新代理"的形状钉住：resume 与 create 都必须真正装上。
  it('evictLive：traceable 代理读回不等于写入函数时，resume/create 仍各自装上并捕获', async () => {
    const detached: string[] = []
    const disposed: string[] = []
    const events: string[] = []
    const resumeHandle = { agent: { id: 's1' }, dispose: async () => { disposed.push('s1'); events.push('dispose:s1') } }
    const createHandle = { agent: { id: 's2' }, dispose: async () => { disposed.push('s2'); events.push('dispose:s2') } }
    const writes: string[] = []
    const raw = {
      resume: async () => resumeHandle,
      create: async () => createHandle,
    }
    const traced = new Proxy(raw, {
      // 同 `agent-handles.test.ts`：把 `Reflect.get/apply` 的 any 收在 handler 边界内。
      get(target, prop, receiver): unknown {
        const value: unknown = Reflect.get(target, prop, receiver)
        // 只模拟 cordis 对函数的那一层：读回永远是一个新代理，但调用仍落到原函数/后装 wrapper。
        return typeof value === 'function'
          ? new Proxy(value, { apply: (fn, thisArg: unknown, args: unknown[]): unknown => Reflect.apply(fn, thisArg, args) })
          : value
      },
      set(target, prop, value, receiver) {
        writes.push(String(prop))
        return Reflect.set(target, prop, value, receiver)
      },
    })
    const live = new Set(['s1', 's2'])
    const sessions = {
      get: (id: string) => (live.has(id) ? { id } : undefined),
      liveEntryFor: (session: unknown) => ({
        detach: () => {
          const id = (session as { id: string }).id
          live.delete(id)
          detached.push(id)
          events.push(`detach:${id}`)
        },
      }),
    }
    const { ctx } = makeEnv({ agents: traced, sessions })
    const port = createHostPort(ctx)
    // 第二次安装（get 与 inject 各一次）必须看见第一次留下的 symbol 标记，不能再套一层；
    // 而且第二个端口的 evictLive 必须用**第一层 wrapper 写的同一张表**（返回空表 = handle 捕捉不到）。
    const secondPort = createHostPort(ctx)

    await traced.resume()
    await traced.create()
    expect(await port.evictLive('s1')).toBe('evicted')
    expect(await secondPort.evictLive('s2')).toBe('evicted')
    expect(detached.sort()).toEqual(['s1', 's2'])
    expect(disposed.sort()).toEqual(['s1', 's2'])
    // 先摘 session、再 dispose agent（ADR-0008 的承重顺序）
    expect(events).toEqual(['detach:s1', 'dispose:s1', 'detach:s2', 'dispose:s2'])
    expect(writes.filter(name => name === 'resume')).toHaveLength(1)
    expect(writes.filter(name => name === 'create')).toHaveLength(1)
  })

  // live profile 的插件激活顺序可能早于 agents 服务就绪：createHostPort 不能在 apply 时只 get 一次就放弃。
  it('evictLive：agents 服务晚于端口创建挂载时，走 ctx.inject 补装 handle 捕获', async () => {
    const detached: string[] = []
    const disposed: string[] = []
    const handle = { agent: { id: 's1' }, dispose: async () => { disposed.push('s1') } }
    const service = { resume: async () => handle, create: async () => handle }
    let live = true
    const sessions = {
      get: (id: string) => (id === 's1' && live ? { id: 's1' } : undefined),
      liveEntryFor: () => ({ detach: () => { live = false; detached.push('s1') } }),
    }
    let late: ((ctx: { get(name: string): unknown }) => void) | undefined
    const { ctx } = makeEnv({ agents: undefined, sessions, inject: (_names, callback) => { late = callback } })
    const port = createHostPort(ctx)
    expect(late).toBeDefined()
    must(late, 'inject 送来的补装回调')({ get: (name) => (name === 'agents' ? service : undefined) })
    await service.resume()
    expect(await port.evictLive('s1')).toBe('evicted')
    expect(detached).toEqual(['s1'])
    expect(disposed).toEqual(['s1'])
  })

  it('evictLive：内存里本来就没有 ⇒ not-live；服务缺席/形状不符/liveEntryFor 或 detach 抛 ⇒ unknown，绝不抛', async () => {
    const gone = { get: () => undefined, liveEntryFor: () => ({ detach: () => {} }) }
    expect(await createHostPort(makeEnv({ sessions: gone }).ctx).evictLive('s1')).toBe('not-live')

    expect(await createHostPort(makeEnv().ctx).evictLive('s1')).toBe('unknown')

    // 旧版宿主没有 liveEntryFor（只按方法面判，不看 constructor.name）
    const shape = { get: () => ({ id: 's1' }) }
    expect(await createHostPort(makeEnv({ sessions: shape }).ctx).evictLive('s1')).toBe('unknown')

    // 摘过之后 owner 再走 flush 时宿主内部抛的就是这一句
    const throwing = {
      get: () => ({ id: 's1' }),
      liveEntryFor: () => { throw new Error('session "s1" is not live in this store') },
    }
    expect(await createHostPort(makeEnv({ sessions: throwing }).ctx).evictLive('s1')).toBe('unknown')

    // 摘除动作本身抛错也只落 unknown：catch-all 的「绝不抛」不靠调用点补 catch。
    const detachThrows = {
      get: () => ({ id: 's1' }),
      liveEntryFor: () => ({ detach: () => { throw new Error('detach failed') } }),
    }
    expect(await createHostPort(makeEnv({ sessions: detachThrows }).ctx).evictLive('s1')).toBe('unknown')
  })

  // 会话已不在 live store（not-live）时，agent 的切换只是收尾：handle.dispose 失败不能把
  // 「宿主列表已经没有它」翻成 unknown——那样 memberGone 会跳过通告，冷会话那一行就留在客户端。
  it('evictLive：not-live 的 agent dispose 失败仍是 not-live（列表已无 session）', async () => {
    const attempted: string[] = []
    const handle = { agent: { id: 's1' }, dispose: async () => { attempted.push('s1'); throw new Error('close ENOENT') } }
    const agents = { resume: async () => handle, create: async () => handle }
    const sessions = { get: () => undefined, liveEntryFor: () => ({ detach: () => {} }) }
    const { ctx } = makeEnv({ agents, sessions })
    const port = createHostPort(ctx)
    await agents.resume()
    expect(await port.evictLive('s1')).toBe('not-live')
    // 失败不等于不跑：捕获到的 agent 仍要被关一次，只是成败不进三态。
    expect(attempted).toEqual(['s1'])
  })

  // not-live 只是「第一次读时 store 没有它」；dispose 期间一个并发 resume 可能把它重新挂回。
  // 复读看见同 id 就只剩 unknown——通告 removed 会删掉一条真实存在的会话。
  it('evictLive：not-live 路径 dispose 后 store 又出现同 id ⇒ unknown', async () => {
    const attempted: string[] = []
    const handle = { agent: { id: 's1' }, dispose: async () => { attempted.push('s1') } }
    const agents = { resume: async () => handle, create: async () => handle }
    let reads = 0
    const sessions = {
      get: () => {
        reads += 1
        return reads === 1 ? undefined : { id: 's1' }
      },
      liveEntryFor: () => ({ detach: () => {} }),
    }
    const { ctx } = makeEnv({ agents, sessions })
    const port = createHostPort(ctx)
    await agents.resume()
    expect(await port.evictLive('s1')).toBe('unknown')
    expect(attempted).toEqual(['s1'])
    expect(reads).toBe(2)
  })

  // detach 已把 session 从 store 摘掉后，agent dispose 的失败也不改变「列表已干净」；
  // 但若 store 里又出现了同 id（延迟摘除/并发重新进入），仍必须判 unknown。
  it('evictLive：detach 后 agent dispose 失败仍 evicted；store 仍有同 id 则 unknown', async () => {
    const attempted: string[] = []
    const handle = { agent: { id: 's1' }, dispose: async () => { attempted.push('s1'); throw new Error('close ENOENT') } }
    const agents = { resume: async () => handle, create: async () => handle }
    let live = true
    const sessions = {
      get: () => (live ? { id: 's1' } : undefined),
      liveEntryFor: () => ({ detach: () => { live = false } }),
    }
    const { ctx } = makeEnv({ agents, sessions })
    const port = createHostPort(ctx)
    await agents.resume()
    expect(await port.evictLive('s1')).toBe('evicted')
    expect(attempted).toEqual(['s1'])

    // 延迟摘除的宿主：detach 没有真的删 store；即使 dispose 成功也不能通告。
    const deferred = {
      get: () => ({ id: 's1' }),
      liveEntryFor: () => ({ detach: () => {} }),
    }
    const { ctx: deferredCtx } = makeEnv({ sessions: deferred })
    expect(await createHostPort(deferredCtx).evictLive('s1')).toBe('unknown')
  })

  // 通告走宿主**自己声明的转发事件**（`dsh-api-remotes` 的 API_REMOTE_FORWARDED_EVENTS 里有
  // `api-session/removed` / `api-session/added`，mode 都是 emit）：转发器就是 `ctx.on(event, ...)` 的普通监听者，
  // 而 cordis 的 `dispatch` 只在 emit 带了 carrier（首参是对象/函数）时才过 filter
  //（asar `@deepseek-ai/cordis/lib/index.js`：`const filter = thisArg?.[Context.filter]`）⇒
  // 我们不带 carrier 地 emit 会被全量派发，客户端 `$on("api-session/removed")` 那一侧因此收到并删行。
  it('announceRemoved：如实发一条 api-session/removed（不带 carrier ⇒ 全量派发）', async () => {
    const events: Array<[string, unknown[]]> = []
    const { ctx } = makeEnv({ emit: (name: string, ...args: unknown[]) => { events.push([name, args]) } })
    await createHostPort(ctx).announceRemoved('s1')
    expect(events).toEqual([['api-session/removed', ['s1']]])
  })

  it('announceRestored：摘要取自宿主自己的会话列表（数组或 {items} 两种形状），发 api-session/added', async () => {
    const summary = { sessionId: 's1', updatedAt: 1, blank: false }
    for (const list of [async () => [summary], async () => ({ items: [summary] })]) {
      const events: Array<[string, unknown[]]> = []
      const { ctx } = makeEnv({
        emit: (name: string, ...args: unknown[]) => { events.push([name, args]) },
        sessionController: { list },
      })
      await createHostPort(ctx).announceRestored(['s1'])
      expect(events).toEqual([['api-session/added', [summary]]])
    }
  })

  it('announceRestored：列表里没有它 / 控制器缺席 / 抛错 —— 一条都不发，也不抛', async () => {
    const events: Array<[string, unknown[]]> = []
    const emit = (name: string, ...args: unknown[]) => { events.push([name, args]) }

    const missing = makeEnv({ emit, sessionController: { list: async () => [] } })
    await createHostPort(missing.ctx).announceRestored(['s1'])

    const absent = makeEnv({ emit })
    await createHostPort(absent.ctx).announceRestored(['s1'])

    const boom = makeEnv({ emit, sessionController: { list: async () => { throw new Error('list boom') } } })
    await createHostPort(boom.ctx).announceRestored(['s1'])

    expect(events).toEqual([])
  })

  it('announceRestored：一组 id 只拉一次会话表，按 id 逐条发 added', async () => {
    const events: Array<[string, unknown[]]> = []
    const list = vi.fn(async () => [
      { sessionId: 's1', updatedAt: 1 },
      { sessionId: 's2', updatedAt: 2 },
      { sessionId: 'other', updatedAt: 3 },
    ])
    const { ctx } = makeEnv({
      emit: (name, ...args) => { events.push([name, args]) },
      sessionController: { list },
    })
    await createHostPort(ctx).announceRestored(['s1', 's2', 'missing'])
    expect(list).toHaveBeenCalledTimes(1)
    expect(events).toEqual([
      ['api-session/added', [{ sessionId: 's1', updatedAt: 1 }]],
      ['api-session/added', [{ sessionId: 's2', updatedAt: 2 }]],
    ])
  })

  it('archive / unarchive 走 registry 的全局归档面（archive 不传 stopActivity）', async () => {
    const { ctx, calls } = makeEnv()
    const host = createHostPort(ctx)
    await host.archive('s1')
    await host.unarchive('s1')
    expect(calls).toEqual(['get(agents)', 'registry.archiveSession(s1)', 'registry.unarchiveSession(s1)'])
  })

  it('titleOf 取投影缓存 title 行的**视图值**（string）；null/缺失/没挂缓存/抛错一律空串', async () => {
    const view = (values: Record<string, unknown>) => ({
      cachedSnapshot: () => ({ values }),
      cachedPredecessorTitle: () => ({ values }),
    })
    const hit = makeEnv({ headers: { s1: { cwd: 'C:/p' } }, projectionCache: view({ title: '会话标题' }) })
    expect(await createHostPort(hit.ctx).titleOf('s1')).toBe('会话标题')

    const predecessor = makeEnv({
      headers: { s1: { cwd: 'C:/p' } },
      projectionCache: {
        cachedSnapshot: () => undefined,
        cachedPredecessorTitle: () => ({ values: { title: '上一代格式里的标题' } }),
      },
    })
    expect(await createHostPort(predecessor.ctx).titleOf('s1')).toBe('上一代格式里的标题')

    const nullTitle = makeEnv({ headers: { s1: { cwd: 'C:/p' } }, projectionCache: view({ title: null }) })
    expect(await createHostPort(nullTitle.ctx).titleOf('s1')).toBe('')

    const noCache = makeEnv({ headers: { s1: { cwd: 'C:/p' } } })
    expect(await createHostPort(noCache.ctx).titleOf('s1')).toBe('')

    const boom = makeEnv({ headers: { s1: { cwd: 'C:/p' } }, projectionCache: view({ title: 'x' }) })
    expect(await createHostPort({
      ...boom.ctx,
      get: (name: string) => (name === 'sessionPersistence'
        ? { stat: async () => { throw new Error('storage fault') } }
        : boom.ctx.get(name)),
    }).titleOf('s1')).toBe('')
  })

  it('titleOf 子会话按 `subagent` 投影的 label 起名（与工作中同名）；label 缺席才回落 title 投影', async () => {
    // 真机判据（2026-11-03 本机回收站三组实测）：子会话在工作中显示的是 subagent label
    //（`subagent/descriptor` 的 label，值来自委派 description；宿主子智能体 UI 读 `projectionValues.subagent.label`），
    // 而 title 投影是主会话那套起名法（LLM 标题 / 首句提示词截断兜底）——同批子会话会撞成同名。
    const view = (values: Record<string, unknown>) => ({
      cachedSnapshot: () => ({ values }),
      cachedPredecessorTitle: () => ({ values }),
    })

    const labeled = makeEnv({
      headers: { s1: { cwd: 'C:/p' } },
      projectionCache: view({
        title: '你是一名代码审查员，对整个',
        subagent: { mode: 'continuable', label: 'Standards 轴全仓审查', seq: 1 },
      }),
    })
    expect(await createHostPort(labeled.ctx).titleOf('s1')).toBe('Standards 轴全仓审查')

    // label 缺席（one-shot 没给 label / `subagent` 行是 null）⇒ 照旧走 title 投影
    const noLabel = makeEnv({
      headers: { s1: { cwd: 'C:/p' } },
      projectionCache: view({ title: '会话标题', subagent: { mode: 'one-shot', seq: 1 } }),
    })
    expect(await createHostPort(noLabel.ctx).titleOf('s1')).toBe('会话标题')

    const nullSubagent = makeEnv({
      headers: { s1: { cwd: 'C:/p' } },
      projectionCache: view({ title: '会话标题', subagent: null }),
    })
    expect(await createHostPort(nullSubagent.ctx).titleOf('s1')).toBe('会话标题')

    // label 有、title 投影缺席 ⇒ 名字就是 label（不许因为 title 空而丢名字）
    const labelOnly = makeEnv({
      headers: { s1: { cwd: 'C:/p' } },
      projectionCache: view({ subagent: { mode: 'continuable', label: '调研宿主会话父子结构', seq: 2 } }),
    })
    expect(await createHostPort(labelOnly.ctx).titleOf('s1')).toBe('调研宿主会话父子结构')
  })
})

/* ------------------------------------------------------------------ *
 * 清单的 storage domain 绑定（createHostStorageManifest）
 * ------------------------------------------------------------------ */

function makeStorageEnv(seed: TrashEntry[] = []) {
  const rows = new Map<string, unknown>(seed.map(e => [e.id, e] as const))
  const calls: string[] = []
  let closed = 0
  const unit = {
    table: (name: string) => { calls.push(`table(${name})`); return table },
    close: async () => { closed += 1 },
  }
  const table = {
    entries: () => [...rows.entries()][Symbol.iterator](),
    put: async (key: string, value: unknown) => { rows.set(key, value) },
    deleteMany: async (keys: readonly string[]) => { for (const key of keys) rows.delete(key) },
  }
  let spec: unknown
  let setup: (() => unknown) | undefined
  const ctx: {
    storageDomain: { open: (spec: unknown) => Promise<unknown> }
    effect: (fn: () => unknown, label?: string) => unknown
  } = {
    storageDomain: {
      open: async (s: unknown) => { spec = s; calls.push('open()'); return unit },
    },
    effect: (fn: () => unknown) => {
      calls.push('effect()')
      setup = fn
      return undefined
    },
  }
  return {
    ctx, calls, rows,
    /** 真 cordis 的语义：`effect(fn)` 当场跑 `fn()` 拿到 disposer，**卸载时**才跑 disposer 并等它的落地。
     *  这里把 disposer 的 promise **原样交回**（不 await），调用方才量得到"它到底等的是谁的落地"。 */
    dispose: () => (setup?.() as (() => Promise<unknown>) | undefined)?.(),
    get spec() { return spec as { name: string; version: number; layout?: string; invalidRecords?: string; tables: Record<string, { valueSchema: { parse: (v: unknown) => unknown } }> } },
    get closedCount() { return closed },
  }
}

/**
 * 只钉**表形状**的夹具：支持面里 `@deepseek-ai/dsh-storage-domain` 有两代 `KvTable`——0.2.2-alpha.2 起有
 * `deleteMany`，再往前的代次只有单条 `delete`。真机换代先复核这一格（`storage-manifest.ts` 的 `DomainTableLike`）。
 */
function makeStorageEnvWithTable(table: {
  entries(): IterableIterator<[string, unknown]>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
  deleteMany?(keys: readonly string[]): Promise<number>
}) {
  const closed: number[] = []
  const ctx = {
    storageDomain: {
      open: async () => ({
        table: () => table,
        close: async () => { closed.push(1) },
      }),
    },
    effect: (_fn: unknown) => undefined,
  }
  return { ctx, closed }
}

describe('清单的 storage domain 绑定', () => {
  it('open 的 spec 是官方形状（defineDomain：name/version/tables + domainTable 的 valueSchema），名字过 UNIT_NAME_RE', async () => {
    const env = makeStorageEnv()
    await createHostStorageManifest(env.ctx as never).list()
    expect(env.calls).toContain('open()')
    expect(env.spec.name).toBe('xrn1997_session_delete_trash')
    expect(env.spec.name).toMatch(/^[a-z][a-z0-9_]*$/)
    expect(env.spec.version).toBe(2)
    expect((env.spec as { compatibleVersions?: readonly number[] }).compatibleVersions).toEqual([1])
    expect(env.spec.layout).toBe('per-record')
    expect(env.spec.invalidRecords).toBe('backup-and-skip')
    expect(Object.keys(env.spec.tables)).toEqual(['entries'])
    expect(typeof must(env.spec.tables.entries, 'spec.tables 里的 entries 域').valueSchema.parse).toBe('function')
    const schema = must(env.spec.tables.entries, 'spec.tables 里的 entries 域').valueSchema
    expect(Object.keys(schema).sort()).toEqual(['parse'])
  })

  it('记录校验器认合法条目、拒残缺条目（域 open 时逐条 parse）', async () => {
    const env = makeStorageEnv()
    await createHostStorageManifest(env.ctx as never).list()
    const { parse } = must(env.spec.tables.entries, 'spec.tables 里的 entries 域').valueSchema
    expect(parse(trashEntry('a'))).toMatchObject({ id: 'a' })
    expect(() => parse({ id: 'a' })).toThrow(/sessionId/)
    expect(() => parse(null)).toThrow(/plain object/)
    expect(() => parse(trashEntry('a', { deletedAt: '1' as never }))).toThrow(/deletedAt/)
  })

  it('list/add/remove 折成 domain.table("entries") 的 entries/put/delete，key = 条目 id', async () => {
    const env = makeStorageEnv([trashEntry('a', { deletedAt: 100 }), trashEntry('b', { deletedAt: 200 })])
    const m = createHostStorageManifest(env.ctx as never)
    expect((await m.list()).map(e => e.id)).toEqual(['b', 'a']) // 最近的在前
    await m.add(trashEntry('c', { deletedAt: 300 }))
    expect([...env.rows.keys()].sort()).toEqual(['a', 'b', 'c'])
    await m.remove('a')
    expect([...env.rows.keys()].sort()).toEqual(['b', 'c'])
    expect(env.calls.filter(c => c === 'table(entries)').length).toBeGreaterThan(0)
    // adapter 不二次校验、不改字段：域里存的就是清册原对象
    await m.add(trashEntry('d', { deletedAt: 400 }))
    expect(env.rows.get('d') as TrashEntry | undefined).toMatchObject({ id: 'd', deletedAt: 400 })
  })

  it('批量加入只写一条 chunk 记录（键 chunk-*），校验器认两种形状', async () => {
    const env = makeStorageEnv([trashEntry('a', { deletedAt: 100 })])
    const m = createHostStorageManifest(env.ctx as never)
    await m.addMany([trashEntry('b', { deletedAt: 200 }), trashEntry('c', { deletedAt: 300 })])
    const chunkKeys = [...env.rows.keys()].filter(key => key.startsWith('chunk-'))
    expect(chunkKeys).toHaveLength(1)
    expect(await m.list()).toHaveLength(3)
    const { parse } = must(env.spec.tables.entries, 'spec.tables 里的 entries 域').valueSchema
    expect(parse({ entries: [trashEntry('z')] })).toMatchObject({ entries: [{ id: 'z' }] })
    expect(() => parse({ entries: [{ id: 'z' }] })).toThrow(/sessionId/)
  })

  // 支持面里的 0.2.0-rc.2 / 0.2.1-* 的 `KvTable` 没有 `deleteMany`（`@deepseek-ai/dsh-storage-domain`
  // 0.2.2-alpha.2 才有）。直接调它会让摘清册行抛 `(intermediate value).deleteMany is not a function`：
  // 目录已经搬走、行还挂着，此后每次打开回收站的对账都在这里炸，用户看到的是「回收站读不到」。
  it('旧宿主表没有 deleteMany ⇒ 摘行退回逐条 delete，不抛', async () => {
    const rows = new Map<string, unknown>([
      ['a', trashEntry('a')],
      ['b', trashEntry('b')],
    ])
    const deleted: string[] = []
    const env = makeStorageEnvWithTable({
      entries: () => [...rows.entries()][Symbol.iterator](),
      put: async (key, value) => { rows.set(key, value) },
      delete: async (key) => { deleted.push(key); return rows.delete(key) },
    })
    const m = createHostStorageManifest(env.ctx as never)
    await expect(m.remove('a')).resolves.toBeUndefined()
    expect(deleted).toEqual(['a'])
    expect([...rows.keys()]).toEqual(['b'])
  })

  // 用户面的那条症状：彻底删除/清空先删目录、再摘清册行；旧宿主上摘行抛错，留下「目录不在、行还在」
  // 的幽灵行。之后每次 `/list` 对账都要摘它，于是整个读面失败。这条用例钉的就是「对账能收掉幽灵行」。
  it('旧宿主表没有 deleteMany ⇒ 对账摘幽灵行逐条 delete，/list 不再整档失败', async () => {
    const rows = new Map<string, unknown>([
      ['ghost-a', trashEntry('ghost-a')],
      ['ghost-b', trashEntry('ghost-b')],
    ])
    const deleted: string[] = []
    const env = makeStorageEnvWithTable({
      entries: () => [...rows.entries()][Symbol.iterator](),
      put: async (key, value) => { rows.set(key, value) },
      delete: async (key) => { deleted.push(key); return rows.delete(key) },
    })
    const manifest = createHostStorageManifest(env.ctx as never)
    // 回收站根在，但里面一个目录都没有：清单上的两行全是对账要摘的幽灵行。
    const fs = {
      exists: async () => true,
      listDirs: async () => [],
    } as never
    await expect(reconcileTrash({ fs, manifest, home: '/h' })).resolves.toEqual([])
    expect(deleted.sort()).toEqual(['ghost-a', 'ghost-b'])
    expect(rows.size).toBe(0)
  })

  it('域句柄在插件卸载时被关掉（ctx.effect 的清理），且只开一次域', async () => {
    const env = makeStorageEnv()
    const m = createHostStorageManifest(env.ctx as never)
    await m.list()
    await m.list()
    expect(env.calls.filter(c => c === 'open()').length).toBe(1)
    expect(env.calls).toContain('effect()')
    await env.dispose()
    expect(env.closedCount).toBe(1)
  })

  // 打开失败**不许缓存成永久 rejected**：storage 域被别的持有者占着是瞬态（重启、卸载竞态），
  // 缓存住第一次的拒绝就等于"这个会话永远删不掉"，而它其实下一次 `open()` 就能成。
  it('open 失败不缓存 rejected promise：下一次读会重开一次，成功后照常', async () => {
    const env = makeStorageEnv()
    const open = env.ctx.storageDomain.open
    let attempts = 0
    env.ctx.storageDomain.open = async (s: unknown) => {
      attempts += 1
      if (attempts === 1) throw new Error('domain already open')
      return open(s)
    }
    const m = createHostStorageManifest(env.ctx as never)
    await expect(m.list()).rejects.toThrow(/already open/)
    expect(await m.list()).toEqual([]) // 第二次重新走 open()，拿到的就是活的句柄
    expect(attempts).toBe(2)
  })

  // 卸载时那条拒绝**不许从 disposer 里冒出来**：句柄没开成就没有东西要关，disposer 安静落地即可
  // （框架那边正等它的 promise，抛出去只会变成卸载期的一条 unhandled）。
  it('open 失败后立刻卸载：disposer 不等那条拒绝，安静落地', async () => {
    const env = makeStorageEnv()
    env.ctx.storageDomain.open = async () => { throw new Error('domain already open') }
    const m = createHostStorageManifest(env.ctx as never)
    await expect(m.list()).rejects.toThrow(/already open/)
    await expect(env.dispose()).resolves.toBeUndefined()
    expect(env.closedCount).toBe(0)
  })

  // disposer 把 `close()` 的 promise 交回框架（官方 `ctx.effect` 会等 disposer 的落地）——
  // `void` 走掉意味着卸载时句柄可能还没关，下一份同名域就会撞 `already-open` 闸。
  it('卸载的 disposer 返回 close() 的 promise，而不是走空', async () => {
    const env = makeStorageEnv()
    let closeStarted = false
    let finishClose!: () => void
    env.ctx.storageDomain.open = async () => ({
      table: () => ({ entries: () => [][Symbol.iterator](), put: async () => {}, delete: async () => false }),
      close: () => { closeStarted = true; return new Promise<void>((r) => { finishClose = r }) },
    })
    const m = createHostStorageManifest(env.ctx as never)
    await m.list()
    const disposed: unknown = env.dispose() // 不 await：等的正是这条还没落地的 promise
    expect(closeStarted).toBe(true)
    expect(disposed).toBeInstanceOf(Promise)
    finishClose()
    await disposed
  })
})

/* ------------------------------------------------------------------ *
 * Node 半组合根的接线（src/index.ts）
 * ------------------------------------------------------------------ */

/** 一次注册进来的 exact Fetch 路由（宿主 `connection.fetch.register` 的入参形状）。 */
interface RegisteredExactRoute {
  path: string
  methods: readonly string[]
  requestBody: string
  fetch: (request: Request) => Promise<Response>
}

/**
 * 组合根用自己的夹具（上面那份 `makeEnv` 只喂端口，不喂 `connection` / `effect`）：只声明 `apply`
 * 真正碰到的成员，所以写错的成员名会让用例红，而不是被夹具喂绿。
 *
 * 为什么值得钉：`connection` 是 exact Fetch 路由的唯一注册点。它缺席或形状漂移时插件必须
 * **响亮失败**，不能静默注册零条路由——那会表现为「插件在、所有入口不出现」，最难排查。
 */
function makeRootEnv(over: { connection?: unknown } = {}) {
  const exact: RegisteredExactRoute[] = []
  const effects: string[] = []
  const gets: string[] = []
  const fallbackConnection = {
    fetch: {
      register: (route: RegisteredExactRoute) => {
        exact.push(route)
        return async () => {}
      },
    },
  }
  const connection = 'connection' in over ? over.connection : fallbackConnection
  const ctx = {
    // 探针只打 `GET /ping`（路由表里唯一"不碰清册、不碰盘、不进链"的一段），域开不到这里。
    storageDomain: { open: async () => { throw new Error('ping 不该开域') } },
    workspaceRegistry: { list: () => [], archivedSessionIds: [] },
    get: (name: string) => { gets.push(name); return name === 'connection' ? connection : undefined },
    // 真 cordis 的语义：`effect(fn)` 当场跑 `fn()` 拿 disposer——路由就是在那一刻注册的。
    effect: (fn: () => unknown, label?: string) => { effects.push(String(label)); fn(); return undefined },
  }
  return { ctx, exact, effects, gets }
}

describe('Node 半组合根的接线', () => {
  // `apply` 里的 `resolveHome()` 读 `$DSH_HOME`：指到临时目录，绝不让探针碰这台机器的真数据根。
  let home: string
  let savedHome: string | undefined
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'dshdel-root-'))
    savedHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
  })
  afterEach(() => {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    rmSync(home, { recursive: true, force: true })
  })

  const applyWith = (over: Parameters<typeof makeRootEnv>[0] = {}) => {
    const env = makeRootEnv(over)
    plugin.apply(env.ctx as never)
    expect(env.exact).toHaveLength(Object.values(ROUTES).length)
    return env
  }

  it('全部段名按 exact Fetch 注册点挂上，方法、body 模式与 effect 标签都在', () => {
    const env = applyWith()
    expect(env.exact.map((route) => `${route.path}:${route.methods.join(',')}`).sort()).toEqual(
      Object.values(ROUTES).map((route) => `${OFFICIAL_SESSION_DELETE_API_PREFIX}${route.path}:${route.method}`).sort(),
    )
    expect(env.exact.every((route) => route.requestBody === 'buffered')).toBe(true)
    expect(env.effects).toEqual(['session-delete.manifest', 'session-delete: /api exact Fetch routes'])
  })

  it('connection 缺席 ⇒ apply 响亮失败，不静默注册零条路由', () => {
    const env = makeRootEnv({ connection: undefined })
    expect(() => plugin.apply(env.ctx as never)).toThrow('connection 服务缺席')
  })

  it('connection 没有 fetch.register ⇒ apply 响亮失败（宿主形状漂移）', () => {
    const env = makeRootEnv({ connection: {} })
    expect(() => plugin.apply(env.ctx as never)).toThrow(/connection\.fetch\.register/)
  })
})
