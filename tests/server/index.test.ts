import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import * as plugin from '../../src/server/index.js'
import { Config } from '../../src/server/config.js'
import type { AgentTool } from '../../src/server/routes/agent-tools.js'
import { createHostPort } from '../../src/server/adapters/ports/host-port.js'
import { createMemberPresence } from '../../src/server/services/verbs/member-move.js'
import { createHostStorageManifest } from '../../src/server/services/trash/host-manifest.js'
import { OFFICIAL_SESSION_DELETE_API_PREFIX, ROUTES } from '../../src/shared/routes.js'
import { applyDelete } from '../../src/server/services/verbs/delete-session.js'
import type { DeleteDeps } from '../../src/server/deps.js'
import type { TrashEntry } from '../../src/server/services/trash/entry.js'
import { must } from '../support/fixture.js'
import { holdCalls, trashEntry } from '../support/world.js'

/**
 * 两个「接线用例」的共用夹具：**默认的窄镜像 ctx**、不是宿主模拟器。
 *
 * `createHostPort` / `createHostStorageManifest` 的真实绑定要起宿主才验得了（本轮不起宿主），
 * 这两组用例钉的是**接线形状**：
 *  - 宿主成员被调到（哪个服务、哪个方法、什么入参、什么顺序），
 *  - 纯算法（projectKey / 兜底 / 排序 / key 映射）的行为。
 * 夹具只声明被接线代码真正声明的东西（`host-port.ts` 的 `HostCtxLike`、`trash/host-manifest.ts` 的 `StorageDomainCtxLike`），
 * 所以它不会替实现兜住一个不存在的宿主成员——写错的成员名会让用例红而不是被夹具喂绿。
 */

/* ------------------------------------------------------------------ *
 * 宿主服务层端口（createHostPort）
 * ------------------------------------------------------------------ */

function makeEnv(
  over: {
    workspaces?: Array<{ id: string; sessionIds: string[] }>
    archived?: string[]
    headers?: Record<string, { cwd?: string }>
    activity?: unknown[]
    projectionCache?: unknown
    /** `ctx.get('sessions')` 的替身（live store 的窄面：`get` + `liveEntryFor`）。 */
    sessions?: unknown
    /** `ctx.get('agents')` 的替身（捕获创建与恢复时返回的 AgentHandle）。 */
    agents?: unknown
    /** `ctx.inject` 的替身：捕获延迟挂载的 agents 服务。 */
    inject?: (names: readonly string[], callback: (ctx: { get(name: string): unknown }) => void) => void
    /** `ctx.get('sessionController')` 的替身（通告"加回"时取摘要的那一处）。 */
    sessionController?: unknown
    /** `ctx.get('sessionQuery')` 的替身。`listSessions` 给无主子会话扫描；`filterSessions` 给闭包。
     *  `filterSessions` 可缺席：用例要钉「服务在场、方法不在」那一支的缺席（不是空表）。 */
    sessionQuery?: {
      listSessions?: () => Promise<
        Array<{ header?: { id?: string; cwd?: string; parentSession?: string; origin?: string } }>
      >
      filterSessions?: (
        filters: Array<{ kind: string; values: string[] }>,
      ) => Promise<Array<{ header: { id?: string; cwd?: string; parentSession?: string; origin?: string } }>>
    }
    /** `ctx.emit` 的替身（通告走的就是它）。 */
    emit?: (name: string, ...args: unknown[]) => void
  } = {},
) {
  const calls: string[] = []
  const workspaces = (over.workspaces ?? []).map((w) => ({
    id: w.id,
    sessionIds: w.sessionIds,
    detachSession: async (id: string) => {
      calls.push(`detachSession(${w.id},${id})`)
    },
    attachSession: async (id: string) => {
      calls.push(`attachSession(${w.id},${id})`)
    },
  }))
  const ctx = {
    workspaceRegistry: {
      list: () => {
        calls.push('registry.list()')
        return workspaces
      },
      get: (id: string) => {
        calls.push(`registry.get(${id})`)
        return workspaces.find((w) => w.id === id)
      },
      archivedSessionIds: over.archived ?? [],
      unarchiveSession: async (id: string) => {
        calls.push(`registry.unarchiveSession(${id})`)
      },
      archiveSession: async (id: string) => {
        calls.push(`registry.archiveSession(${id})`)
      },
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
      host.workspaceOf('s1'),
      host.projectDirOf('s1'),
      host.titleOf('s1'),
      host.isLive('s1'),
      host.isArchived('s1'),
      host.unarchive('s1'),
      host.detach('s1', 'ws-1'),
      host.attach('s1', 'ws-1'),
      host.archive('s1'),
      host.workspaceExists('ws-1'),
      // 后面这几个是收尾用的（摘活体 + 两条如实通告 + 清单的两个只读/取数面），契约都是"不抛"。
      // 一组会话的通告只走一条路：单条就是长度为 1 的批。
      host.evictLive('s1'),
      host.announceRemoved('s1'),
      host.announceRestored(['s1']),
      host.subagentMembersOf(['s1']),
      host.listSessions(),
    ]
    expect(results.length).toBe(15)
    for (const r of results) expect(r).toBeInstanceOf(Promise)
    await expect(Promise.all(results)).resolves.toBeDefined()
  })

  it('projectDirOf 用宿主的 projectKey 算法（`--<cwd 里的分隔符换成 ->--`），undefined cwd 走 _no-cwd', async () => {
    const { ctx } = makeEnv({
      headers: {
        a: { cwd: 'C:/Users/dev' },
        b: {},
        c: { cwd: 'C:\\develop\\GitHub\\dsh-session-delete' },
        d: { cwd: '/home/dev/project' },
      },
    })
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
  // 删除计划、列表投影与对账重建共用这一支：只有**缺席** cwd 才落 `_no-cwd`；空串是"读到了一个
  // 空路径"，照常编码。三处各写一遍三元式时，`''` 迟早有一处落成 `_no-cwd`，同一条会话在
  // 删除、恢复与孤儿扫描里就会指向两个目录。
  // 期望值写绝对值，不写 `projectKey('')`：自指的断言换一份同样自洽、但与宿主漂开的算法也照样绿。
  // 宿主那条 `projectKey` 对空串直接抛（`cannot encode an empty project path`）；这里是有意兜底
  // （见 `src/shared/project-key.ts` 头注）。
  // header 读面保留宿主原来的优先级：live 会话的 header 先答，不落持久化。
  // 未知会话：公开 stat 回 undefined，就是未命中；与 `workspaceOf` 同一口径回 `undefined`——
  // 否则 `delete-session.ts` 里 `if (!projectDir) throw verbError('not-found', …)` 的 `!projectDir` 永远是假。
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
    it('活体会话缺 id 时拒绝交出残缺语料，避免漏掉未落盘的附件引用', async () => {
      const { ctx } = makeEnv({
        sessionQuery: {
          listSessions: async () => [{ header: { id: '' }, live: true }],
          filterSessions: async () => [],
        },
      })
      await expect(createHostPort(ctx).listSessions()).rejects.toThrow(/sessionId/)
    })

    it('把 header 折成 id/parent/projectDir/subagent；缺 id 的记录跳过', async () => {
      const { ctx } = makeEnv({
        sessionQuery: {
          listSessions: async () => [
            { header: { id: 'session-root', cwd: 'C:/p', origin: 'subagent', parentSession: 'session-gone' } },
            { header: { id: 'session-kid', cwd: 'C:/p', parentSession: 'session-root' } },
            { header: { id: 'session-side', cwd: 'C:/p', origin: 'side', parentSession: 'session-root' } },
            { header: { id: 'session-live', cwd: 'C:/p' }, live: true },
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
          {
            sessionId: 'session-side',
            parentSessionId: 'session-root',
            projectDir: '--C-p--',
            subagent: false,
            side: true,
          },
          { sessionId: 'session-live', projectDir: '--C-p--', subagent: false, live: true },
        ],
      })
    })
  })

  // 盘上后代的两个调用点（删除带走的孩子 / 清单与 purge 的盘上残留）共用这一份读面：
  // 走官方 `sessionQuery.filterSessions` 的 `kind:'parent'` 一支（宿主判据逐字是
  // `filter.values.includes(record.header.parentSession ?? null)`），不自扫 `~/.dsh/sessions`。
  // 归堆必须**按去掉 `session-` 前缀后的 id** 算：本机实测父会话自己的 header id
  // 带前缀（`session-ac07f2bb-…`）、它的子会话写的 `parentSession` 也带前缀，而 v3 代的老 id 不带 ⇒ 两种写法是同一个父。
  describe('subagentMembersOf（批量点后代）', () => {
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
  })

  // 删除要带走整个组，先得知道**后代是谁、目录在哪**。身份与 cwd 都取宿主自己的记录（官方 `filterSessions`
  // 的 `kind:'parent'` 那一支交回的是带 `header` 的记录克隆，而那一支只会交出**带 `parentSession`** 的记录），
  // 项目目录用我们**已在端口里逐字镜像**的 `projectKey` 从 cwd 反推（与 `projectDirOf` 同一根算法，不另起一套）。
  describe('subagentMembersOf（删除时把盘上的孩子点出来）', () => {
    it('问的是这个父：values 带上它两种写法；parent 自己不混进来（宿主按 header.parentSession 判）', async () => {
      const seen: unknown[] = []
      const { ctx } = makeEnv({
        sessionQuery: {
          filterSessions: async (filters) => {
            seen.push(filters)
            return []
          },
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
    function closing(records: Array<{ id: string; parentSession?: string; cwd?: string }>, asked: string[][]) {
      return {
        filterSessions: async (filters: Array<{ kind: string; values: string[] }>) => {
          const values = new Set(filters[0]?.values ?? [])
          asked.push([...values])
          return records
            .filter((r) => typeof r.parentSession === 'string' && values.has(r.parentSession))
            .map((r) => ({ header: { ...r, origin: 'subagent' } }))
        },
      }
    }

    it('孩子与孙代都算进同一个数，且真的往下问到问空为止', async () => {
      const asked: string[][] = []
      const { ctx } = makeEnv({
        sessionQuery: closing(
          [
            { id: 'session-kid', parentSession: 'session-root', cwd: 'C:/p' },
            { id: 'session-grandkid', parentSession: 'session-kid', cwd: 'C:/p' },
            { id: 'session-greatkid', parentSession: 'session-grandkid', cwd: 'C:/p' },
          ],
          asked,
        ),
      })
      const read = await createHostPort(ctx).subagentMembersOf(['session-root'])
      expect(read.available).toBe(true)
      if (!read.available) throw new Error('sessionQuery 在场时不该缺席')
      expect(read.value['session-root']).toHaveLength(3)
      expect(asked.length).toBe(4) // 根 / kid / grandkid / greatkid 各问一层，第五层没有记录就停
      expect(asked[1]).toEqual(expect.arrayContaining(['kid', 'session-kid']))
    })

    it('subagentMembersOf 交回全部后代 ⇒ 删父时孙代也一起搬进回收站', async () => {
      const asked: string[][] = []
      const { ctx } = makeEnv({
        sessionQuery: closing(
          [
            { id: 'session-kid', parentSession: 'session-root', cwd: 'C:/p' },
            { id: 'session-grandkid', parentSession: 'session-kid', cwd: 'C:/p' },
            { id: 'session-greatkid', parentSession: 'session-grandkid', cwd: 'C:/p' },
          ],
          asked,
        ),
      })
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
        sessionQuery: closing(
          [
            { id: 'session-kid', parentSession: 'session-root' },
            { id: 'session-grand', parentSession: 'session-kid' },
          ],
          asked,
        ),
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
    // 环本来不该出现（`parentSession` 是一条有向边），出现时（手工改过日志 / 宿主 bug）代价必须是
    // "少数一条"，而不是把清单读挂死。
    it('记录里有环 ⇒ 每个后代只数一次，且不会无限往下问', async () => {
      const asked: string[][] = []
      const { ctx } = makeEnv({
        sessionQuery: closing(
          [
            { id: 'session-a', parentSession: 'session-root' },
            { id: 'session-root', parentSession: 'session-a' },
            { id: 'session-b', parentSession: 'session-a' },
          ],
          asked,
        ),
      })
      const read = await createHostPort(ctx).subagentMembersOf(['session-root'])
      expect(read.available).toBe(true)
      if (!read.available) throw new Error('sessionQuery 在场时不该缺席')
      expect(read.value['session-root']).toHaveLength(2)
      expect(asked.length).toBe(3)
    })
  })

  // 公开 stat 的 miss 由 `undefined` 表达，读盘失败必须**照抛**——不许被伪装成「无此会话」
  // （伪装了会让读盘失败以 `not-found` 回客户端，用户以为会话不存在，实际上盘读不了）。
  // 端到端：未知会话走删除动词。修复前 projectDirOf 裸抛 ⇒ 动词的 not-found 分支够不到，
  // 客户端拿到的是 `sessiondelete/io`；现在必须是 `sessiondelete/not-found`（src/shared/wire.ts）。
  // 顺带钉住「零副作用」：not-found 在**任何** fs 动作之前就抛出。
  it('未知会话走删除动词 ⇒ sessiondelete/not-found（不是 io），且没碰文件系统', async () => {
    const { ctx } = makeEnv({})
    const touched: string[] = []
    const forbidden = (name: string) => async () => {
      touched.push(name)
      return undefined
    }
    const host = createHostPort(ctx)
    const deps = {
      fs: {
        exists: forbidden('fs.exists'),
        sizeOfDir: forbidden('fs.sizeOfDir'),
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
    expect(await applyDelete(deps, ['ghost'])).toMatchObject([
      { id: 'ghost', action: 'delete', ok: false, error: { code: 'sessiondelete/not-found' } },
    ])
    expect(touched).toEqual([])
  })

  it('workspaceOf 从 registry.list() 的实体里按 sessionIds 认领；不在任何账本里返回 undefined', async () => {
    const { ctx } = makeEnv({
      workspaces: [
        { id: 'ws-a', sessionIds: ['s1'] },
        { id: 'ws-b', sessionIds: ['s2', 's3'] },
      ],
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

  it('detach / attach 走 registry.get(workspaceId) 实体上的方法（顶层没有这两个方法）', async () => {
    const { ctx, calls } = makeEnv({ workspaces: [{ id: 'ws-1', sessionIds: ['s1'] }] })
    const host = createHostPort(ctx)
    await host.detach('s1', 'ws-1')
    await host.attach('s1', 'ws-1')
    expect(calls).toEqual([
      'get(agents)',
      'registry.get(ws-1)',
      'detachSession(ws-1,s1)',
      'registry.get(ws-1)',
      'attachSession(ws-1,s1)',
    ])
  })

  // 失败回滚用的窄口：不是"重新分配"——会话已被归到别处、或原工作区已删，都保持现状。
  // 恢复拿它判"记下的工作区还在不在"：宿主的「删除工作区」只删注册、保留目录与日志 ⇒
  // 回收站里的老条目可能指着一个已经不存在的工作区。这个判据**不抛**（registry.get 是同步 Map 查找），
  // 才好在写任何字节之前问一遍。
  // 这是本仓走宿主**内部入口**的几处之一（另见 captureAgentHandles 与 `announceRemoved` 的转发事件）——
  // `dsh-session` 的 SessionStore：会话列表 = 持久化 ∪ 活体，
  // 搬文件摘不掉活体，只有 `liveEntryFor(session).detach()` 这一条路（宿主 owner 自己用的那条）。
  // 判据是三态：`evicted`/`not-live` = 宿主列表已经不含它（可以据此如实通告客户端）；
  // `unknown` = 读不到或摘不掉 ⇒ **不通告**（发了就是假话，重连后那一行会自己长回来）。
  it("evictLive：经 ctx.get('sessions') 拿 live store，liveEntryFor(session).detach() 摘掉即 evicted", async () => {
    const detached: string[] = []
    const session = { id: 's1' }
    let live = true
    const store = {
      get: (id: string) => (id === 's1' && live ? session : undefined),
      liveEntryFor: (s: unknown) => ({
        detach: () => {
          live = false
          detached.push((s as { id: string }).id)
        },
      }),
    }
    const { ctx, calls } = makeEnv({ sessions: store })
    expect(await createHostPort(ctx).evictLive('s1')).toBe('evicted')
    expect(detached).toEqual(['s1'])
    expect(calls).toContain('get(sessions)')
  })

  // `SessionController` 把 `agents.resume/create` 返回的 AgentHandle 丢掉；本端口在服务实例上包一层，
  // 按会话 id 留住 handle，删除时调用它的 dispose（宿主自己的外层 teardown：关写句柄、摘 agent/session）。
  // 没有这一步，恢复后旧 agent 会拦住 prompt（真机事故 2026-10-21）。
  it.each(['resume', 'create', 'createFromData'] as const)(
    'evictLive：捕获 agents.%s 返回的 AgentHandle，连 agent 一起 dispose',
    async (method) => {
      const detached: string[] = []
      const disposed: string[] = []
      const handle = {
        agent: { id: 's1' },
        dispose: async () => {
          disposed.push('s1')
        },
      }
      // 宿主新建 side 会话直接调 createFromData，不经过 create 或 resume。
      const agents = { resume: async () => handle, create: async () => handle, createFromData: async () => handle }
      const session = { id: 's1' }
      let live = true
      const sessions = {
        get: (id: string) => (id === 's1' && live ? session : undefined),
        liveEntryFor: () => ({
          detach: () => {
            live = false
            detached.push('s1')
          },
        }),
      }
      const { ctx } = makeEnv({ agents, sessions })
      const port = createHostPort(ctx)
      await agents[method]()
      expect(await port.evictLive('s1')).toBe('evicted')
      expect(detached).toEqual(['s1'])
      expect(disposed).toEqual(['s1'])
    },
  )

  // 真机事故（2026-10-21）：cordis 的 traceable 服务代理每次读函数都会新包一层（`createShadowMethod`），
  // 所以 `service[name] !== wrapped` 是**必然**的假警报。旧安装器在这里抛，循环还没走到 `create`
  // ⇒ 新建会话的 handle 一个都没捕获；恢复后旧 agent 留在 `ctx.agents` 里，`resolve()` 直接命中它。
  // 这条用例用同一个"读函数返回新代理"的形状钉住：resume 与 create 都必须真正装上。
  // live profile 的插件激活顺序可能早于 agents 服务就绪：createHostPort 不能在 apply 时只 get 一次就放弃。
  it('evictLive：agents 服务晚于端口创建挂载时，走 ctx.inject 补装 handle 捕获', async () => {
    const detached: string[] = []
    const disposed: string[] = []
    const handle = {
      agent: { id: 's1' },
      dispose: async () => {
        disposed.push('s1')
      },
    }
    const service = { resume: async () => handle, create: async () => handle }
    let live = true
    const sessions = {
      get: (id: string) => (id === 's1' && live ? { id: 's1' } : undefined),
      liveEntryFor: () => ({
        detach: () => {
          live = false
          detached.push('s1')
        },
      }),
    }
    let late: ((ctx: { get(name: string): unknown }) => void) | undefined
    const { ctx } = makeEnv({
      agents: undefined,
      sessions,
      inject: (_names, callback) => {
        late = callback
      },
    })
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
      liveEntryFor: () => {
        throw new Error('session "s1" is not live in this store')
      },
    }
    expect(await createHostPort(makeEnv({ sessions: throwing }).ctx).evictLive('s1')).toBe('unknown')

    // 摘除动作本身抛错也只落 unknown：catch-all 的「绝不抛」不靠调用点补 catch。
    const detachThrows = {
      get: () => ({ id: 's1' }),
      liveEntryFor: () => ({
        detach: () => {
          throw new Error('detach failed')
        },
      }),
    }
    expect(await createHostPort(makeEnv({ sessions: detachThrows }).ctx).evictLive('s1')).toBe('unknown')
  })

  // 会话已不在 live store（not-live）时，agent 的切换只是收尾：handle.dispose 失败不能把
  // 「宿主列表已经没有它」翻成 unknown——那样 memberGone 会跳过通告，冷会话那一行就留在客户端。
  // not-live 只是「第一次读时 store 没有它」；dispose 期间一个并发 resume 可能把它重新挂回。
  // 复读看见同 id 就只剩 unknown——通告 removed 会删掉一条真实存在的会话。
  // detach 已把 session 从 store 摘掉后，agent dispose 的失败也不改变「列表已干净」；
  // 但若 store 里又出现了同 id（延迟摘除/并发重新进入），仍必须判 unknown。
  // 通告走宿主**自己声明的转发事件**（`dsh-api-remotes` 的 API_REMOTE_FORWARDED_EVENTS 里有
  // `api-session/removed` / `api-session/added`，mode 都是 emit）：转发器就是 `ctx.on(event, ...)` 的普通监听者，
  // 而 cordis 的 `dispatch` 只在 emit 带了 carrier（首参是对象/函数）时才过 filter
  //（asar `@deepseek-ai/cordis/lib/index.js`：`const filter = thisArg?.[Context.filter]`）⇒
  // 我们不带 carrier 地 emit 会被全量派发，客户端 `$on("api-session/removed")` 那一侧因此收到并删行。
  it('announceRemoved：如实发一条 api-session/removed（不带 carrier ⇒ 全量派发）', async () => {
    const events: Array<[string, unknown[]]> = []
    const { ctx } = makeEnv({
      emit: (name: string, ...args: unknown[]) => {
        events.push([name, args])
      },
    })
    await createHostPort(ctx).announceRemoved('s1')
    expect(events).toEqual([['api-session/removed', ['s1']]])
  })

  it('announceRestored：摘要取自宿主自己的会话列表（数组或 {items} 两种形状），发 api-session/added', async () => {
    const summary = { sessionId: 's1', updatedAt: 1, blank: false }
    for (const list of [async () => [summary], async () => ({ items: [summary] })]) {
      const events: Array<[string, unknown[]]> = []
      const { ctx } = makeEnv({
        emit: (name: string, ...args: unknown[]) => {
          events.push([name, args])
        },
        sessionController: { list },
      })
      await createHostPort(ctx).announceRestored(['s1'])
      expect(events).toEqual([['api-session/added', [summary]]])
    }
  })
})

/* ------------------------------------------------------------------ *
 * 清单的 storage domain 绑定（createHostStorageManifest）
 * ------------------------------------------------------------------ */

function makeStorageEnv(seed: TrashEntry[] = []) {
  const rows = new Map<string, unknown>(seed.map((e) => [e.id, e] as const))
  const calls: string[] = []
  const unit = {
    table: (name: string) => {
      calls.push(`table(${name})`)
      return table
    },
    close: vi.fn(async () => {}),
  }
  const table = {
    entries: () => [...rows.entries()][Symbol.iterator](),
    put: async (key: string, value: unknown) => {
      rows.set(key, value)
    },
    deleteMany: async (keys: readonly string[]) => {
      calls.push(`deleteMany(${keys.join(',')})`)
      for (const key of keys) rows.delete(key)
    },
  }
  let spec: unknown
  let unload: (() => Promise<void>) | undefined
  const ctx = {
    storageDomain: {
      open: vi.fn(async (s: unknown) => {
        spec = s
        return unit
      }),
    },
    effect: (setup: () => () => Promise<void>) => {
      unload = setup()
    },
  }
  return {
    ctx,
    calls,
    rows,
    close: unit.close,
    dispose: () => must(unload, '存储域卸载回调')(),
    get spec() {
      return spec as {
        name: string
        version: number
        layout?: string
        invalidRecords?: string
        tables: Record<string, { valueSchema: { parse: (v: unknown) => unknown } }>
      }
    },
  }
}

describe('清单的 storage domain 绑定', () => {
  it('记录校验器认合法条目、拒残缺条目（域 open 时逐条 parse）', async () => {
    const env = makeStorageEnv()
    await createHostStorageManifest(env.ctx).list()
    const { parse } = must(env.spec.tables.entries, 'spec.tables 里的 entries 域').valueSchema
    expect(parse(trashEntry('a'))).toMatchObject({ id: 'a' })
    expect(() => parse({ id: 'a' })).toThrow(/sessionId/)
    expect(() => parse(null)).toThrow(/plain object/)
    expect(() => parse(trashEntry('a', { deletedAt: '1' as never }))).toThrow(/deletedAt/)
  })

  it('list/add/remove 折成 domain.table("entries") 的 entries/put/delete，key = 条目 id', async () => {
    const env = makeStorageEnv([trashEntry('a', { deletedAt: 100 }), trashEntry('b', { deletedAt: 200 })])
    const m = createHostStorageManifest(env.ctx)
    expect((await m.list()).map((e) => e.id)).toEqual(['b', 'a']) // 最近的在前
    await m.add(trashEntry('c', { deletedAt: 300 }))
    expect([...env.rows.keys()].sort()).toEqual(['a', 'b', 'c'])
    await m.remove('a')
    expect([...env.rows.keys()].sort()).toEqual(['b', 'c'])
    expect(env.calls.filter((c) => c === 'table(entries)').length).toBeGreaterThan(0)
    // adapter 不二次校验、不改字段：域里存的就是清册原对象
    await m.add(trashEntry('d', { deletedAt: 400 }))
    expect(env.rows.get('d') as TrashEntry | undefined).toMatchObject({ id: 'd', deletedAt: 400 })
  })

  it('remove 通过 deleteMany 摘掉指定条目', async () => {
    const env = makeStorageEnv([trashEntry('a'), trashEntry('b')])
    const m = createHostStorageManifest(env.ctx)
    await m.remove('a')
    expect([...env.rows.keys()]).toEqual(['b'])
    expect(env.calls).toContain('deleteMany(a)')
  })

  it('打开期间卸载时只关闭一次晚到的句柄，不再交付或重开清册', async () => {
    const env = makeStorageEnv()
    const opening = holdCalls(env.ctx.storageDomain.open)
    const manifest = createHostStorageManifest(env.ctx)
    const read = manifest.list()
    await vi.waitFor(() => expect(opening.waiting).toBe(1))
    const released = env.dispose()
    opening.release()
    await expect(read).rejects.toThrow(/disposed/)
    await released
    await expect(manifest.list()).rejects.toThrow(/disposed/)
    expect(env.close).toHaveBeenCalledTimes(1)
    expect(env.ctx.storageDomain.open).toHaveBeenCalledTimes(1)
  })

  it('打开失败可重试，卸载会等到唯一一次关闭落地', async () => {
    const env = makeStorageEnv()
    env.ctx.storageDomain.open.mockRejectedValueOnce(new Error('already-open'))
    const manifest = createHostStorageManifest(env.ctx)
    await expect(manifest.list()).rejects.toThrow('already-open')
    await expect(manifest.list()).resolves.toEqual([])
    const closing = holdCalls(env.close)
    const finished = vi.fn()
    const release = Promise.all([env.dispose(), env.dispose()]).then(finished)
    await vi.waitFor(() => expect(closing.waiting).toBe(1))
    expect(finished).not.toHaveBeenCalled()
    closing.release()
    await release
    expect(env.close).toHaveBeenCalledTimes(1)
  })

  it('卸载期间打开失败，拒绝原读取但不把打开错误交给卸载回调', async () => {
    const env = makeStorageEnv()
    env.ctx.storageDomain.open.mockRejectedValue(new Error('already-open'))
    const opening = holdCalls(env.ctx.storageDomain.open)
    const read = createHostStorageManifest(env.ctx).list()
    await vi.waitFor(() => expect(opening.waiting).toBe(1))
    const released = env.dispose()
    opening.release()
    await expect(read).rejects.toThrow('already-open')
    await expect(released).resolves.toBeUndefined()
    expect(env.close).not.toHaveBeenCalled()
  })
})

/* ------------------------------------------------------------------ *
 * Node 半组合根的接线（src/server/index.ts）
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
  type Scope = { get(name: string): unknown; effect(setup: () => () => void): void }
  const tools = new Map<string, AgentTool>()
  const cleanups: (() => void)[] = []
  let mountTools: ((child: Scope) => void) | undefined
  let mountSettings: ((child: Scope) => void) | undefined
  const exact: RegisteredExactRoute[] = []
  const effects: (() => unknown)[] = []
  const gets: string[] = []
  const listeners = new Map<string, (() => void)[]>()
  const fallbackConnection = {
    fetch: {
      register: (route: RegisteredExactRoute) => {
        exact.push(route)
        return async () => {
          const index = exact.indexOf(route)
          if (index >= 0) exact.splice(index, 1)
        }
      },
    },
  }
  const connection = 'connection' in over ? over.connection : fallbackConnection
  const ctx = {
    fiber: { name: 'session-delete' },
    // 探针只打 `GET /ping`（路由表里唯一"不碰清册、不碰盘、不进链"的一段），域开不到这里。
    storageDomain: {
      open: async () => {
        throw new Error('ping 不该开域')
      },
    },
    workspaceRegistry: { list: () => [{ id: 'ws', sessionIds: ['caller'] }], archivedSessionIds: [] },
    inject(names: string[], callback: (child: Scope) => void) {
      if (names.length !== 1) return
      if (names[0] === 'tools') mountTools = callback
      if (names[0] === 'settings') mountSettings = callback
    },
    get: (name: string) => {
      gets.push(name)
      return name === 'connection' ? connection : undefined
    },
    on(event: string, listener: () => void) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
    },
    // 真 cordis 的语义：`effect(fn)` 当场跑 `fn()` 拿 disposer——路由就是在那一刻注册的。
    effect: (setup: () => () => unknown) => {
      effects.push(setup())
    },
  }
  return {
    ctx,
    exact,
    async unload() {
      for (const cleanup of effects.splice(0).reverse()) await cleanup()
    },
    gets,
    tools,
    attachTools() {
      const registry = {
        register(tool: AgentTool) {
          tools.set(tool.name, tool)
          return () => tools.delete(tool.name)
        },
      }
      mountTools?.({
        get: (name) => (name === 'tools' ? registry : undefined),
        effect: (setup) => cleanups.push(setup()),
      })
      return mountTools !== undefined
    },
    attachSettings() {
      const calls: Array<{ presentation: unknown; owner: unknown }> = []
      let disposed = 0
      mountSettings?.({
        get: (name) =>
          name === 'settings'
            ? {
                configure(presentation: unknown, owner?: unknown) {
                  calls.push({ presentation, owner })
                  return () => {
                    disposed += 1
                  }
                },
              }
            : undefined,
        effect: (setup) => cleanups.push(setup()),
      })
      return { mounted: mountSettings !== undefined, calls, disposed: () => disposed }
    },
    detachTools() {
      for (const cleanup of cleanups.splice(0)) cleanup()
    },
    emit(event: string) {
      for (const listener of listeners.get(event) ?? []) listener()
    },
  }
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
    plugin.apply(env.ctx)
    expect(env.exact).toHaveLength(Object.values(ROUTES).length)
    return env
  }

  it('接受 Cordis 上下文，按 exact Fetch 注册所有段并在卸载时撤回', async () => {
    expectTypeOf<Context>().toExtend<Parameters<typeof plugin.apply>[0]>()
    const env = applyWith()
    expect(env.exact.map((route) => `${route.path}:${route.methods.join(',')}`).sort()).toEqual(
      Object.values(ROUTES)
        .map((route) => `${OFFICIAL_SESSION_DELETE_API_PREFIX}${route.path}:${route.method}`)
        .sort(),
    )
    expect(env.exact.every((route) => route.requestBody === 'buffered')).toBe(true)
    await env.unload()
    expect(env.exact).toHaveLength(0)
  })

  it('迟到的 settings 服务关闭宿主自动设置页，策略归本插件 fiber，卸载时注销', () => {
    const env = makeRootEnv()
    plugin.apply(env.ctx)
    const settings = env.attachSettings()
    expect(settings.mounted).toBe(true)
    expect(settings.calls).toEqual([{ presentation: { auto: false }, owner: env.ctx.fiber }])
    env.detachTools()
    expect(settings.disposed()).toBe(1)
  })

  it('常驻等待 tools，迟到的服务只挂授权项，无审批时拒绝，子作用域卸载即注销', async () => {
    expect(applyWith().attachTools()).toBe(true)
    const env = makeRootEnv()
    plugin.apply(env.ctx, { agent: { enabled: true, list: 'ask' } })
    expect(env.exact).toHaveLength(Object.values(ROUTES).length)
    expect(env.tools.size).toBe(0)
    expect(env.attachTools()).toBe(true)
    expect([...env.tools.keys()]).toEqual(['dsd_list'])
    const tool = must(env.tools.get('dsd_list'), '清单工具')
    const exec = { agent: { id: 'caller' }, callId: 'test', signal: new AbortController().signal }
    await expect(tool.execute({}, exec)).rejects.toThrow('批准')
    env.detachTools()
    expect(env.tools.size).toBe(0)
    await expect(tool.execute({}, exec)).rejects.toThrow()
  })

  it('/capabilities 的 purgeSelection 跟随 tools 注册状态：未挂载或未授权为 false，挂载后为 true，卸载回落 false', async () => {
    const env = makeRootEnv()
    plugin.apply(env.ctx, { agent: { enabled: true, purge: 'manual' } })
    const route = must(
      env.exact.find((item) => item.path.endsWith(ROUTES.capabilities.path)),
      '能力探测段',
    )
    const readPurgeSelection = async (): Promise<boolean | undefined> => {
      const response = await route.fetch(new Request(`http://127.0.0.1${route.path}`))
      expect(response.status).toBe(200)
      const body = (await response.json()) as { ok: boolean; value?: { purgeSelection?: boolean } }
      expect(body.ok).toBe(true)
      return body.value?.purgeSelection
    }
    await expect(readPurgeSelection()).resolves.toBe(false)
    expect(env.attachTools()).toBe(true)
    await expect(readPurgeSelection()).resolves.toBe(true)
    env.detachTools()
    await expect(readPurgeSelection()).resolves.toBe(false)
  })

  it('loader/volatile-update 事件只同步受影响的工具并撤下旧定义', async () => {
    const env = makeRootEnv()
    const raw = Config({ agent: { enabled: true, list: 'ask', preview: 'allow' } })
    plugin.apply(env.ctx, raw)
    env.attachTools()
    expect([...env.tools.keys()].sort()).toEqual(['dsd_list', 'dsd_preview'])
    const preview = must(env.tools.get('dsd_preview'), '预览工具')
    const list = must(env.tools.get('dsd_list'), '清单工具')
    const write: unique symbol = Symbol.for('cosmokit.volatile.write')
    type Ref = { [write](next: unknown): void }
    const live = raw as unknown as { agent: { list: Ref; preview: Ref } }
    const exec = { agent: { id: 'caller' }, callId: 'test', signal: new AbortController().signal }
    live.agent.preview[write]('deny')
    env.emit('loader/volatile-update')
    expect([...env.tools.keys()]).toEqual(['dsd_list'])
    expect(env.tools.get('dsd_list')).toBe(list)
    await expect(preview.execute({}, exec)).rejects.toThrow()
    live.agent.list[write]('deny')
    env.emit('loader/volatile-update')
    expect(env.tools.size).toBe(0)
    await expect(list.execute({}, exec)).rejects.toThrow()
  })

  it('connection 缺席 ⇒ apply 响亮失败，不静默注册零条路由', () => {
    const env = makeRootEnv({ connection: undefined })
    expect(() => plugin.apply(env.ctx)).toThrow('connection 服务缺席')
  })
})
