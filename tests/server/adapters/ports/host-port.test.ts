import { describe, expect, it, vi } from 'vitest'
import { createHostPort, projectDirOfCwd } from '../../../../src/server/adapters/ports/host-port.js'
import type {
  HostCorePort,
  HostCorpusPort,
  HostIdentityPort,
  HostDeletionPort,
  HostPort,
  HostPresencePort,
  HostProjectionPort,
  HostProjectionReadPort,
  HostProjectionWritePort,
  HostColdFillPort,
  HostRemovalPort,
} from '../../../../src/server/adapters/ports/host-port.js'

/**
 * 宿主端口的**行为用例**：`subagentMembersOf` 的缺席 / 在场 / 空入参（`CorpusRead` 的判别）、
 * 投影缓存键集与删除面的缺席 / 部分失败、单条补暖面的三态。角色接口的键集合形状由 `tsc` 的窄镜像
 * 直接钉住，不在这里另立运行期副本；两个语料读面的完整行为住 `tests/server/index.test.ts`。
 */

/**
 * 宿主 ctx 的最小替身：`createHostPort` 构造期只读 `workspaceRegistry`，`get` / `waterfall` / `emit`
 * 是各方法运行期才碰的。形状用例不调任何方法；行为用例只走 `get('…')` 这一条
 * （不复制 `assembly.test.ts` 的整套 `makeEnv`——那份钉的是两个语料读面的完整行为）。
 */
function makeCtx(
  options: {
    readonly emit?: (name: string, ...args: unknown[]) => void
    readonly sessionQuery?: unknown
    readonly sessionProjections?: unknown
    readonly projectionCache?: unknown
    readonly sessionStore?: unknown
    readonly storageDomain?: unknown
    readonly sessionController?: unknown
    readonly sessionPersistence?: unknown
    readonly archived?: readonly string[]
    readonly unpinSession?: (sessionId: string) => Promise<void>
    readonly workspaces?: readonly {
      readonly id: string
      readonly path?: string
      readonly defaultEnvironmentId?: string
      readonly sessionIds?: readonly string[]
    }[]
    readonly environments?: { mainDirectory(id: string): string }
  } = {},
) {
  const services: Record<string, unknown> = {
    sessionQuery: options.sessionQuery,
    sessionProjections: options.sessionProjections,
    sessionProjectionCache: options.projectionCache,
    sessions: options.sessionStore,
    storageDomain: options.storageDomain,
    sessionController: options.sessionController,
    sessionPersistence: options.sessionPersistence,
  }
  return {
    workspaceRegistry: {
      list: () =>
        (options.workspaces ?? []).map((workspace) => ({
          id: workspace.id,
          ...(workspace.path === undefined ? {} : { path: workspace.path }),
          ...(workspace.defaultEnvironmentId === undefined
            ? {}
            : { defaultEnvironmentId: workspace.defaultEnvironmentId }),
          sessionIds: workspace.sessionIds ?? [],
          detachSession: async () => {},
          attachSession: async () => {},
        })),
      ...(options.environments === undefined ? {} : { environments: options.environments }),
      get: () => undefined,
      archivedSessionIds: options.archived ?? [],
      unarchiveSession: async () => {},
      archiveSession: async () => {},
      ...(options.unpinSession === undefined ? {} : { unpinSession: options.unpinSession }),
    },
    waterfall: async (_name: string, _args: object, next: () => Promise<readonly unknown[]>) => next(),
    get: (name: string) => services[name],
    emit: options.emit ?? (() => {}),
  }
}

/** `sessionQuery.filterSessions` 的替身：按 `values` 作答（宿主那一支的判据是
 *  `values.includes(record.header.parentSession ?? null)`），并记下每次问了哪些写法。 */
function closingQuery(
  records: readonly { readonly id: string; readonly parentSession: string; readonly cwd?: string }[],
  asked: string[][] = [],
) {
  return {
    filterSessions: async (filters: readonly { readonly kind: string; readonly values: readonly string[] }[]) => {
      const values = new Set(filters[0]?.values ?? [])
      asked.push([...values])
      return records.filter((r) => values.has(r.parentSession)).map((r) => ({ header: { ...r, origin: 'subagent' } }))
    },
  }
}

it('旧版无预留能力时保持兼容，新版锁定后核实日志实际路径，不调用宿主删除', async () => {
  const release = vi.fn(async () => {})
  const remove = vi.fn()
  const reserveDeletion = vi.fn(async () => ({ release, delete: remove }))
  const dir = '/h/sessions/p/id'
  const stat = vi.fn(async () => ({
    header: { id: 'id' },
    location: { kind: 'jsonl', path: dir + '/session.v4.jsonl.zstd' },
  }))
  const port = createHostPort(
    makeCtx({ sessionPersistence: { stat, reserveDeletion, capabilities: () => ({ delete: true }) } }),
  )
  expect(await createHostPort(makeCtx()).reserveDeletion('id', dir)).toBeUndefined()
  await expect(port.reserveDeletion('id', dir + '-other')).rejects.toThrow()
  expect(release).toHaveBeenCalledTimes(1)
  release.mockRejectedValueOnce(new Error('release-boom'))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  await expect(port.reserveDeletion('id', dir + '-other')).rejects.toThrow('无法核实会话写锁对应的目录')
  warn.mockRestore()
  const lock = await port.reserveDeletion('id', dir)
  await lock?.release()
  expect(release).toHaveBeenCalledTimes(3)
  expect(remove).not.toHaveBeenCalled()
})

describe('持久化变更通知', () => {
  it('新版按整批 id 通知索引复查，不排空宿主自己的写入队列；旧版不发事件', async () => {
    const emit = vi.fn()
    const drainFlushed = vi.fn()
    const ids = ['session-a', 'session-b']
    const current = createHostPort(makeCtx({ emit, sessionPersistence: { drainFlushed } }))
    await createHostPort(makeCtx({ emit, sessionPersistence: {} })).announcePersistenceChanges(ids, [])
    await current.announcePersistenceChanges([], [])
    await current.announcePersistenceChanges(ids, [])
    expect(emit.mock.calls).toEqual([['session-persistence/flush', ids]])
    expect(drainFlushed).not.toHaveBeenCalled()
  })

  it('单条恢复遇到宿主无法读取的日志时，保留移除通知，避免搜索不断重试坏日志', async () => {
    const emit = vi.fn()
    const stat = vi
      .fn()
      .mockRejectedValueOnce(new Error('unsupported format'))
      .mockResolvedValueOnce({ header: { id: 'ok' } })
    const port = createHostPort(makeCtx({ emit, sessionPersistence: { drainFlushed() {}, stat } }))
    await port.announcePersistenceChanges(['gone'], ['bad'])
    await port.announcePersistenceChanges([], ['ok'])
    expect(stat.mock.calls).toEqual([['bad'], ['ok']])
    expect(emit.mock.calls).toEqual([
      ['session-persistence/flush', ['gone']],
      ['session-persistence/flush', ['ok']],
    ])
  })

  it('批量恢复只核对一次宿主持久化清单，保留隐藏会话并跳过不支持的格式', async () => {
    const emit = vi.fn()
    const list = vi.fn().mockResolvedValue([{ header: { id: 'other' } }, { header: { id: 'side' } }])
    const port = createHostPort(makeCtx({ emit, sessionPersistence: { drainFlushed() {}, list } }))
    await port.announcePersistenceChanges([], ['bad', 'side'])
    expect(list).toHaveBeenCalledOnce()
    expect(emit.mock.calls).toEqual([['session-persistence/flush', ['side']]])
  })

  it('索引监听器抛错只记诊断，已完成的搬移仍成功', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const emit = () => {
      throw new Error('index unavailable')
    }
    try {
      const port = createHostPort(makeCtx({ emit, sessionPersistence: { drainFlushed() {} } }))
      await port.announcePersistenceChanges(['session-a'], [])
      expect(warn).toHaveBeenCalledOnce()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('宿主端口的角色接口', () => {
  it('createHostPort 的返回对象可赋给每个角色与复合别名，且六个角色拼回来仍是一个 HostPort', () => {
    const port = createHostPort(makeCtx())
    const deletion: HostDeletionPort = port
    const identity: HostIdentityPort = port
    const presence: HostPresencePort = port
    const corpus: HostCorpusPort = port
    const projection: HostProjectionPort = port
    const projectionRead: HostProjectionReadPort = port
    const projectionWrite: HostProjectionWritePort = port
    const core: HostCorePort = port
    const removal: HostRemovalPort = port
    const coldFill: HostColdFillPort = port
    const composite: HostPort = port
    // 反向：六个角色的并集能拼回 HostPort（复合别名若多出一个成员，这行编译不过）。
    const rebuilt: HostPort = { ...deletion, ...identity, ...presence, ...corpus, ...projection, ...coldFill }

    for (const view of [
      identity,
      presence,
      corpus,
      projection,
      projectionRead,
      projectionWrite,
      coldFill,
      core,
      removal,
      composite,
    ]) {
      expect(view).toBe(port)
    }
    expect(rebuilt).toEqual(port)
  })

  it('projectOrder（旧宿主）：没有环境表时按 registry 顺序读 Workspace.path（不排序、不去重）', async () => {
    const port = createHostPort(
      makeCtx({
        workspaces: [
          { id: 'ws-b', path: 'C:/b' },
          { id: 'ws-a', path: 'C:/a' },
        ],
      }),
    )
    await expect(port.projectOrder()).resolves.toEqual([projectDirOfCwd('C:/b'), projectDirOfCwd('C:/a')])
  })

  it('projectOrder（0.4.0 起）：从默认环境读主目录，Workspace.path 已删也不受影响', async () => {
    const asked: string[] = []
    const port = createHostPort(
      makeCtx({
        environments: {
          mainDirectory: (id) => {
            asked.push(id)
            return id === 'env-b' ? 'C:/b' : 'C:/a'
          },
        },
        workspaces: [
          { id: 'ws-b', defaultEnvironmentId: 'env-b' },
          { id: 'ws-a', defaultEnvironmentId: 'env-a' },
        ],
      }),
    )
    await expect(port.projectOrder()).resolves.toEqual([projectDirOfCwd('C:/b'), projectDirOfCwd('C:/a')])
    expect(asked).toEqual(['env-b', 'env-a'])
  })

  it('projectOrder（0.4.0 起）：环境主目录优先于残留的 path；两边都没有的实体不冒充 _no-cwd 项目', async () => {
    const port = createHostPort(
      makeCtx({
        environments: { mainDirectory: () => 'C:/environment' },
        workspaces: [{ id: 'ws-new', defaultEnvironmentId: 'env-1', path: 'C:/old' }, { id: 'ws-unknown' }],
      }),
    )
    await expect(port.projectOrder()).resolves.toEqual([projectDirOfCwd('C:/environment')])
  })

  it('workspaceSessionIds：汇总所有工作区认领的会话 id', async () => {
    const port = createHostPort(
      makeCtx({
        workspaces: [
          { id: 'ws-a', path: 'C:/a', sessionIds: ['s1', 's2'] },
          { id: 'ws-b', path: 'C:/b', sessionIds: ['s3'] },
        ],
      }),
    )
    await expect(port.workspaceSessionIds()).resolves.toEqual(['s1', 's2', 's3'])
    expect(port.hasWorkspaceSession(new Set(['unknown', 's3']))).toBe(true)
    expect(port.hasWorkspaceSession(new Set(['unknown']))).toBe(false)
  })
})

describe('HostIdentityPort.unpin', () => {
  it('有宿主 unpinSession 面就调用；旧宿主缺席时安静 no-op', async () => {
    const asked: string[] = []
    const port = createHostPort(
      makeCtx({
        unpinSession: async (sessionId) => {
          asked.push(sessionId)
        },
      }),
    )
    await port.unpin('session-a')
    expect(asked).toEqual(['session-a'])
    await expect(createHostPort(makeCtx()).unpin('session-b')).resolves.toBeUndefined()
  })
})

/**
 * 语料读面的**缺席显式化**（`CorpusRead`）：调用方要分得开"这一趟看不见语料"与"看见了、里面是空的"——
 * 前者只许降级，后者是可以行动的事实。BFS/闭包/去重都在这唯一一个 `subagentMembersOf` 读面后面，
 * 这里只钉判别与键。
 */
describe('HostCorpusPort.subagentMembersOf（缺席显式化）', () => {
  it('sessionQuery 缺席 ⇒ { available: false }，不拿空表冒充"没有后代"', async () => {
    const port = createHostPort(makeCtx())
    await expect(port.subagentMembersOf(['p'])).resolves.toEqual({ available: false })
  })

  it('服务在场、没有后代 ⇒ { available: true, value: { p: [] } }', async () => {
    const port = createHostPort(makeCtx({ sessionQuery: closingQuery([]) }))
    await expect(port.subagentMembersOf(['p'])).resolves.toEqual({
      available: true,
      value: { p: [] },
    })
  })

  it('父 id 的两种写法各按键回；追到孙代（传递闭包）', async () => {
    const asked: string[][] = []
    const port = createHostPort(
      makeCtx({
        sessionQuery: closingQuery(
          [
            { id: 'session-kid', parentSession: 'session-x', cwd: 'C:/p' },
            { id: 'session-grand', parentSession: 'session-kid', cwd: 'C:/p' },
          ],
          asked,
        ),
      }),
    )
    const members = [
      { sessionId: 'session-kid', projectDir: '--C-p--' },
      { sessionId: 'session-grand', projectDir: '--C-p--' },
    ]

    const prefixed = await port.subagentMembersOf(['session-x'])
    expect(prefixed).toEqual({ available: true, value: { 'session-x': members } })

    const bare = await port.subagentMembersOf(['x'])
    expect(bare).toEqual({ available: true, value: { x: members } })
  })

  it('依赖闭包收 origin side，也穿透它的 subagent 后代；普通 fork 与 rewind 不收', async () => {
    const records: readonly { id: string; parentSession: string; cwd: string; origin?: string }[] = [
      { id: 'session-side', parentSession: 'session-x', cwd: 'C:/p', origin: 'side' },
      { id: 'session-side-kid', parentSession: 'session-side', cwd: 'C:/p', origin: 'subagent' },
      { id: 'session-fork', parentSession: 'session-x', cwd: 'C:/p' },
      { id: 'session-fork-kid', parentSession: 'session-fork', cwd: 'C:/p', origin: 'subagent' },
      { id: 'session-rewind', parentSession: 'session-x', cwd: 'C:/p', origin: 'rewind' },
    ]
    const port = createHostPort(
      makeCtx({
        sessionQuery: {
          filterSessions: async (filters: readonly { readonly kind: string; readonly values: readonly string[] }[]) => {
            const values = new Set(filters[0]?.values ?? [])
            return records
              .filter((r) => values.has(r.parentSession))
              .map((r) => ({
                header: { ...r, ...(r.origin === undefined ? {} : { origin: r.origin }) },
              }))
          },
        },
      }),
    )
    await expect(port.subagentMembersOf(['session-x'])).resolves.toEqual({
      available: true,
      value: {
        'session-x': [
          { sessionId: 'session-side', projectDir: '--C-p--' },
          { sessionId: 'session-side-kid', projectDir: '--C-p--' },
        ],
      },
    })
  })

  it('independentBranchesOf：收出经 parentSession 记录的非依赖分支（fork / rewind），排除 subagent 与 side，服务缺席显式返回 available:false', async () => {
    await expect(createHostPort(makeCtx()).independentBranchesOf(['session-x'])).resolves.toEqual({ available: false })
    const records: readonly { id: string; parentSession: string; cwd: string; origin?: string }[] = [
      { id: 'session-side', parentSession: 'session-x', cwd: 'C:/p', origin: 'side' },
      { id: 'session-sub', parentSession: 'session-x', cwd: 'C:/p', origin: 'subagent' },
      { id: 'session-fork', parentSession: 'session-x', cwd: 'C:/p' },
      { id: 'session-fork-child', parentSession: 'session-fork', cwd: 'C:/p', origin: 'rewind' },
      { id: 'session-fork-sub', parentSession: 'session-fork', cwd: 'C:/p', origin: 'subagent' },
      { id: 'session-rewind', parentSession: 'session-x', cwd: 'C:/p', origin: 'rewind' },
    ]
    const port = createHostPort(
      makeCtx({
        sessionQuery: {
          filterSessions: async (filters: readonly { readonly kind: string; readonly values: readonly string[] }[]) => {
            const values = new Set(filters[0]?.values ?? [])
            return records
              .filter((r) => values.has(r.parentSession))
              .map((r) => ({
                header: { ...r, ...(r.origin === undefined ? {} : { origin: r.origin }) },
              }))
          },
        },
      }),
    )
    await expect(port.independentBranchesOf(['session-x'])).resolves.toEqual({
      available: true,
      value: {
        'session-x': [
          { sessionId: 'session-fork', parentSessionId: 'session-x', projectDir: '--C-p--' },
          { sessionId: 'session-rewind', parentSessionId: 'session-x', projectDir: '--C-p--', origin: 'rewind' },
          {
            sessionId: 'session-fork-child',
            parentSessionId: 'session-fork',
            projectDir: '--C-p--',
            origin: 'rewind',
          },
        ],
      },
    })
  })

  // 这一格钉的是「重复入参不放大结果与宿主调用」，**不是**「`membersFor` 的入参去重被单独覆盖」：
  // `descendantsByParent` 的根集合本来就按 bare id 收过一次，删掉 `membersFor` 里那行去重它仍会绿。
})

/**
 * 归档档的宿主读面（ADR-0060 决定第 3 条）：窄镜像 + **四条降级各不相同**——`readTitleSnapshots`
 * 缺席只降级标题、`sessionController` 缺席只回退 createdAt、`sessionPersistence` 服务缺席逐行缺大小
 * （整档照常）、`sessionPersistence.list` 抛错才是整档 `io` 的原料（不给空表）、`readSession` 缺席是响亮失败。
 * 折码（`SESSION_QUERY_SESSION_NOT_FOUND` → `sessiondelete/not-found`）归上层（归档详情读路
 * `readArchiveDetail`），端口只保证原样抛。
 */
describe('宿主端口的归档读面（窄镜像）', () => {
  it('archivedSessionIds 原样交回归档集', async () => {
    const port = createHostPort(makeCtx({ archived: ['session-a', 'session-b'] }))
    await expect(port.archivedSessionIds()).resolves.toEqual(['session-a', 'session-b'])
    const empty = createHostPort(makeCtx())
    await expect(empty.archivedSessionIds()).resolves.toEqual([])
  })

  it('titleSnapshots：fulfilled 折标题、单条 rejected 只是该 id 不在 map；方法缺席回 available:false', async () => {
    const port = createHostPort(
      makeCtx({
        sessionQuery: {
          readTitleSnapshots: async () => [
            { sessionId: 'a', status: 'fulfilled', value: { session: {}, title: { title: '甲' } } },
            { sessionId: 'b', status: 'fulfilled', value: { session: {} } },
            { sessionId: 'c', status: 'rejected', reason: new Error('boom') },
          ],
        },
      }),
    )
    await expect(port.titleSnapshots(['a', 'b', 'c'])).resolves.toEqual({
      available: true,
      value: new Map([['a', '甲']]),
    })

    // 方法缺席（旧宿主）：整档降级的信号，不是失败。
    const oldHost = createHostPort(makeCtx({ sessionQuery: closingQuery([]) }))
    await expect(oldHost.titleSnapshots(['a'])).resolves.toEqual({ available: false })
  })

  it('readSession：events 原样、session 头只投影折叠消费的三格；方法缺席抛错；SESSION_QUERY_SESSION_NOT_FOUND 原样抛（折码归上层）', async () => {
    const events = [{ type: 'user/message', seq: 3, time: 5, data: { x: 1 } }]
    const port = createHostPort(
      makeCtx({
        sessionQuery: {
          readSession: async () => ({
            session: { id: 'session-a', createdAt: 1, cwd: '/p', parentSession: 'session-p', origin: 'subagent' },
            inheritedEventCount: 2,
            events,
          }),
        },
      }),
    )
    // `origin` 宿主给了也不投影：折叠认的是 `parentSession`，投过来没有消费方。
    await expect(port.readSession('session-a')).resolves.toEqual({
      session: { createdAt: 1, cwd: '/p', parentSession: 'session-p' },
      events,
    })

    await expect(port.readSession('session-b')).rejects.toThrow(/readSession/)
    const oldHost = createHostPort(makeCtx({ sessionQuery: closingQuery([]) }))
    await expect(oldHost.readSession('session-a')).rejects.toThrow(/readSession/)

    const notFound = Object.assign(new Error('gone'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
    const failing = createHostPort(
      makeCtx({
        sessionQuery: {
          readSession: async () => {
            throw notFound
          },
        },
      }),
    )
    await expect(failing.readSession('ghost')).rejects.toBe(notFound)
  })
})

describe('HostCorpusPort.cachedSessionRows（单趟缓存投影读）', () => {
  it('sessionQuery 缺席回 corpus-missing，缓存服务缺席回 cache-missing，空 ids 零宿主读直接就绪', async () => {
    await expect(createHostPort(makeCtx()).cachedSessionRows(['a'], { sizeFailure: 'throw' })).resolves.toEqual({
      status: 'corpus-missing',
    })
    await expect(
      createHostPort(makeCtx({ sessionQuery: closingQuery([]) })).cachedSessionRows(['a'], { sizeFailure: 'throw' }),
    ).resolves.toEqual({ status: 'corpus-missing' })
    const listSessions = vi.fn(async () => [])
    await expect(
      createHostPort(makeCtx({ sessionQuery: { listSessions } })).cachedSessionRows(['a'], { sizeFailure: 'throw' }),
    ).resolves.toEqual({ status: 'cache-missing' })
    const persistenceList = vi.fn(async () => [])
    await expect(
      createHostPort(
        makeCtx({
          sessionQuery: { listSessions },
          sessionPersistence: { stat: async () => undefined, list: persistenceList },
          projectionCache: { cachedSnapshot: () => undefined, cachedPredecessorTitle: () => undefined },
        }),
      ).cachedSessionRows([], { sizeFailure: 'throw' }),
    ).resolves.toEqual({ status: 'ready', rows: [] })
    expect(listSessions).not.toHaveBeenCalled()
    expect(persistenceList).not.toHaveBeenCalled()
  })

  it('冷判据：读成功却无记录 ⇒ cold；读抛错不是冷（缺席与读错误是两件事）', async () => {
    const cachedSnapshot = vi.fn((header: { id?: string }) => {
      if (header.id === 'session-throws') throw new Error('domain closed')
      return undefined
    })
    const port = createHostPort(
      makeCtx({
        sessionQuery: { listSessions: async () => [] },
        sessionPersistence: {
          stat: async () => undefined,
          list: async () => [{ header: { id: 'session-miss' } }, { header: { id: 'session-throws' } }],
        },
        sessionStore: { get: () => undefined, liveEntryFor: () => undefined, list: () => [] },
        projectionCache: { cachedSnapshot, cachedPredecessorTitle: () => undefined },
      }),
    )
    const result = await port.cachedSessionRows(['session-miss', 'session-throws'], { sizeFailure: 'throw' })
    if (result.status !== 'ready') throw new Error('应当就绪')
    const byId = new Map(result.rows.map((row) => [row.sessionId, row]))
    expect(byId.get('session-miss')?.cold).toBe(true)
    expect(Object.hasOwn(byId.get('session-throws') ?? {}, 'cold')).toBe(false)
  })

  it('isSeeded 透传播与 identity 表都只在 header 明确给出布尔值时落键，显式 false 保留、缺席不伪造 false', async () => {
    const headers = [
      { header: { id: 'seeded', cwd: 'C:/p', createdAt: 1, isSeeded: true } },
      { header: { id: 'legacy', cwd: 'C:/p', createdAt: 2 } },
      { header: { id: 'unseeded', cwd: 'C:/p', createdAt: 3, isSeeded: false } },
    ]
    const listSessions = vi.fn(async () => headers)
    const port = createHostPort(
      makeCtx({
        sessionQuery: { listSessions },
        sessionPersistence: {
          stat: async () => undefined,
          list: async () => headers,
        },
        sessionStore: { get: () => undefined, liveEntryFor: () => undefined, list: () => [] },
        projectionCache: { cachedSnapshot: () => undefined, cachedPredecessorTitle: () => undefined },
      }),
    )
    const read = await port.cachedSessionRows(['seeded', 'legacy', 'unseeded'], { sizeFailure: 'throw' })
    if (read.status !== 'ready') throw new Error('应当就绪')
    const byId = new Map(read.rows.map((row) => [row.sessionId, row]))
    expect(byId.get('seeded')?.isSeeded).toBe(true)
    expect(Object.hasOwn(byId.get('legacy') ?? {}, 'isSeeded')).toBe(false)
    expect(byId.get('unseeded')?.isSeeded).toBe(false)
    expect(Object.hasOwn(byId.get('unseeded') ?? {}, 'isSeeded')).toBe(true)

    const identities = await port.listSessions()
    if (!identities.available) throw new Error('应当可见语料')
    const identityById = new Map(identities.value.map((identity) => [identity.sessionId, identity]))
    expect(identityById.get('seeded')?.isSeeded).toBe(true)
    expect(Object.hasOwn(identityById.get('legacy') ?? {}, 'isSeeded')).toBe(false)
    expect(identityById.get('unseeded')?.isSeeded).toBe(false)
    expect(Object.hasOwn(identityById.get('unseeded') ?? {}, 'isSeeded')).toBe(true)
  })
})

describe('HostCorpusPort.batchSessionSnapshot（写路径的单趟语料快照）', () => {
  const headers = [
    { header: { id: 'session-a', cwd: 'C:/p', createdAt: 1 }, sizeBytes: 10 },
    {
      header: { id: 'session-child', cwd: 'C:/p', createdAt: 2, origin: 'subagent', parentSession: 'session-a' },
      sizeBytes: 5,
    },
    {
      header: { id: 'session-grand', cwd: 'C:/p', createdAt: 3, origin: 'subagent', parentSession: 'session-child' },
      sizeBytes: 4,
    },
    // 普通 fork 只记来源，不进闭包也不穿透它的 subagent 孩子。
    { header: { id: 'session-fork', cwd: 'C:/p', createdAt: 4, parentSession: 'session-a' }, sizeBytes: 3 },
    {
      header: {
        id: 'session-fork-child',
        cwd: 'C:/p',
        createdAt: 5,
        origin: 'subagent',
        parentSession: 'session-fork',
      },
      sizeBytes: 2,
    },
    {
      header: { id: 'session-side', cwd: 'C:/p', createdAt: 6, origin: 'side', parentSession: 'session-a' },
      sizeBytes: 1,
    },
  ]
  const cache = {
    cachedSnapshot: (header: { id?: string }, keys?: readonly string[]) =>
      keys?.includes('title') && header.id !== undefined ? { values: { title: `标题 ${header.id}` } } : undefined,
    cachedPredecessorTitle: () => undefined,
  }

  it('筛选预览复用同一份语料，命中后才求后代闭包，普通 fork 不随父移入', async () => {
    const list = vi.fn(async () => headers)
    const port = createHostPort(
      makeCtx({
        sessionQuery: { listSessions: async () => [], ...closingQuery([]) },
        sessionPersistence: { stat: async () => undefined, list },
        sessionStore: { get: () => undefined, liveEntryFor: () => undefined, list: () => [] },
        projectionCache: cache,
      }),
    )
    const read = await port.cachedSessionRows(undefined, { sizeFailure: 'absent', withMembers: true })
    if (read.status !== 'ready') throw new Error('缺少缓存投影')
    expect(read.membersOf?.(['session-a'])).toEqual({
      'session-a': [
        { sessionId: 'session-child', projectDir: '--C-p--' },
        { sessionId: 'session-side', projectDir: '--C-p--' },
        { sessionId: 'session-grand', projectDir: '--C-p--' },
      ],
    })
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('一次采集同时给出请求行预取与后代闭包；不调 filterSessions / listSessions', async () => {
    const listSessions = vi.fn(async () => {
      throw new Error('不该走语料列表回退')
    })
    const filterSessions = vi.fn(async () => {
      throw new Error('不该逐层 BFS')
    })
    const persistenceList = vi.fn(async () => headers)
    const port = createHostPort(
      makeCtx({
        sessionQuery: { listSessions, filterSessions },
        sessionPersistence: { stat: async () => undefined, list: persistenceList },
        sessionStore: { get: () => undefined, liveEntryFor: () => undefined, list: () => [] },
        projectionCache: cache,
      }),
    )
    const read = await port.batchSessionSnapshot(['session-a', 'session-cold'])
    expect(read).toEqual({
      status: 'ready',
      snapshot: {
        rows: new Map([
          [
            'session-a',
            {
              sessionId: 'session-a',
              projectDir: '--C-p--',
              subagent: false,
              createdAt: 1,
              title: '标题 session-a',
            },
          ],
        ]),
        members: {
          'session-a': [
            { sessionId: 'session-child', projectDir: '--C-p--' },
            { sessionId: 'session-side', projectDir: '--C-p--' },
            { sessionId: 'session-grand', projectDir: '--C-p--' },
          ],
          'session-cold': [],
        },
        ownership: [
          { sessionId: 'session-a', projectDir: '--C-p--', subagent: false },
          { sessionId: 'session-child', projectDir: '--C-p--', subagent: true, parentSessionId: 'session-a' },
          { sessionId: 'session-grand', projectDir: '--C-p--', subagent: true, parentSessionId: 'session-child' },
          { sessionId: 'session-fork', projectDir: '--C-p--', subagent: false, parentSessionId: 'session-a' },
          { sessionId: 'session-fork-child', projectDir: '--C-p--', subagent: true, parentSessionId: 'session-fork' },
          {
            sessionId: 'session-side',
            projectDir: '--C-p--',
            subagent: false,
            side: true,
            parentSessionId: 'session-a',
          },
        ],
      },
    })
    expect(persistenceList).toHaveBeenCalledTimes(1)
    expect(listSessions).not.toHaveBeenCalled()
    expect(filterSessions).not.toHaveBeenCalled()
  })
})

/** `storageDomain` facility 的替身：只认 `session_projcache` 域与 `sessions` 表。 */
function projectionFacility(table: {
  keys: () => IterableIterator<string>
  delete?: (key: string) => Promise<boolean>
  deleteMany?: (keys: readonly string[]) => Promise<number>
}): unknown {
  return {
    get: (name: string) =>
      name === 'session_projcache'
        ? {
            table: (tableName: string) => {
              if (tableName !== 'sessions') throw new Error(`no table ${tableName}`)
              return table
            },
          }
        : undefined,
  }
}

/**
 * 投影缓存的键集与删除面：**服务缺席不是空表**——只认已打开的存储域；域不可用才回
 * `available:false`（维护卡必须报 io，不许折成 0 条）。删除只经 storage domain 的同一条写链。
 */
describe('HostProjectionPort（session_projcache 的键集与删除面）', () => {
  it('存储域不可用 ⇒ available:false（缓存服务缺席也不能当没有记录）', async () => {
    const port = createHostPort(makeCtx())
    await expect(port.projectionCacheIds()).resolves.toEqual({ available: false })
  })

  it('缓存服务缺席但域已打开 ⇒ 仍读得到（服务不是读面的前提）', async () => {
    const port = createHostPort(
      makeCtx({
        storageDomain: projectionFacility({ keys: () => ['session-a'][Symbol.iterator](), deleteMany: async () => 1 }),
      }),
    )
    await expect(port.projectionCacheIds()).resolves.toEqual({ available: true, value: ['session-a'] })
  })

  it('表上没有批量删除面 ⇒ 整片不可用（读写同一个域句柄，形状不对就不装作读得到）', async () => {
    const port = createHostPort(
      makeCtx({ storageDomain: projectionFacility({ keys: () => ['session-a'][Symbol.iterator]() }) }),
    )
    await expect(port.projectionCacheIds()).resolves.toEqual({ available: false })
  })

  it('键集原样来自 sessions 表；删除使用 deleteMany 且按名单去重', async () => {
    const deleteMany = vi.fn(async (ids: readonly string[]) => ids.length)
    const deleteOne = vi.fn(async () => true)
    const port = createHostPort(
      makeCtx({
        storageDomain: projectionFacility({
          keys: () => ['session-a', 'b'][Symbol.iterator](),
          delete: deleteOne,
          deleteMany,
        }),
      }),
    )
    await expect(port.projectionCacheIds()).resolves.toEqual({ available: true, value: ['session-a', 'b'] })
    await expect(port.dropProjectionCache(['session-a', 'session-a', 'b'])).resolves.toEqual({ removed: 2 })
    expect(deleteMany).toHaveBeenCalledWith(['session-a', 'b'])
    expect(deleteOne).not.toHaveBeenCalled()
  })

  it('取不到表时 drop 抛错（调用方决定 warning 还是回执），空名单不发宿主调用', async () => {
    const port = createHostPort(makeCtx())
    await expect(port.dropProjectionCache([])).resolves.toEqual({ removed: 0 })
    await expect(port.dropProjectionCache(['a'])).rejects.toThrow(/session_projcache/)
  })
})

describe('HostColdFillPort.coldFillProjectionRow（单条补暖面）', () => {
  /** 一份只读句柄的窄替身：头 + 继承切点 + 一次完整事件流 + close。 */
  const handleOf = (
    id: string,
    events: readonly unknown[] = [{ type: 'session/title', seq: 0, time: 1, data: {} }],
  ) => {
    const close = vi.fn(async () => {})
    const read = vi.fn(async () => ({ events }))
    return { header: { id, cwd: 'C:/p', createdAt: 10 }, inheritedEventCount: 0, read, close }
  }

  it('open → read → coldSnapshot 拿到 header / cut / 事件流，交回快照里的 title 与 subagent label，finally 关句柄', async () => {
    const handle = handleOf('session-a')
    const open = vi.fn(async () => handle)
    const coldSnapshot = vi.fn(() => ({ values: { title: '日志标题', subagent: { label: '子任务名' } } }))
    const port = createHostPort(
      makeCtx({
        sessionPersistence: { stat: async () => undefined, open },
        projectionCache: { cachedSnapshot: () => undefined, cachedPredecessorTitle: () => undefined, coldSnapshot },
      }),
    )
    await expect(port.coldFillProjectionRow('session-a')).resolves.toEqual({
      status: 'filled',
      title: '日志标题',
      label: '子任务名',
    })
    expect(open).toHaveBeenCalledWith('session-a', 'read')
    expect(coldSnapshot).toHaveBeenCalledWith(handle.header, 0, [{ type: 'session/title', seq: 0, time: 1, data: {} }])
    expect(handle.close).toHaveBeenCalledTimes(1)
  })

  it('旧宿主没有 coldSnapshot ⇒ unavailable，且一次 open 都不发', async () => {
    const open = vi.fn(async () => handleOf('session-a'))
    const port = createHostPort(
      makeCtx({
        sessionPersistence: { stat: async () => undefined, open },
        projectionCache: { cachedSnapshot: () => undefined, cachedPredecessorTitle: () => undefined },
      }),
    )
    await expect(port.coldFillProjectionRow('session-a')).resolves.toEqual({ status: 'unavailable' })
    expect(open).not.toHaveBeenCalled()
  })

  it('open 抛错 ⇒ failed（这一行降级），不假装折出了空标题', async () => {
    const port = createHostPort(
      makeCtx({
        sessionPersistence: {
          stat: async () => undefined,
          open: async () => {
            throw new Error('missing')
          },
        },
        projectionCache: {
          cachedSnapshot: () => undefined,
          cachedPredecessorTitle: () => undefined,
          coldSnapshot: () => ({ values: {} }),
        },
      }),
    )
    await expect(port.coldFillProjectionRow('session-gone')).resolves.toEqual({ status: 'failed' })
  })

  it('coldSnapshot 抛错 ⇒ failed 且 close 仍被调用；close 自己的 rejection 不改结果', async () => {
    const handle = handleOf('session-a')
    handle.close.mockRejectedValue(new Error('already closed'))
    const port = createHostPort(
      makeCtx({
        sessionPersistence: { stat: async () => undefined, open: async () => handle },
        projectionCache: {
          cachedSnapshot: () => undefined,
          cachedPredecessorTitle: () => undefined,
          coldSnapshot: () => {
            throw new Error('corrupt log')
          },
        },
      }),
    )
    await expect(port.coldFillProjectionRow('session-a')).resolves.toEqual({ status: 'failed' })
    expect(handle.close).toHaveBeenCalledTimes(1)
  })
})

describe('投影读面的两代桥（ADR-0104）', () => {
  /** 0.3.0 的窄替身：缓存服务整个缺席，读面只在 `sessionProjections.getProjectionsFromCache`。 */
  const modern = (
    read: (
      header: { id?: string },
      keys?: readonly string[],
      options?: { acceptLowerFormatVersion?: boolean },
    ) => { values: Record<string, unknown> } | undefined,
  ) => ({ getProjectionsFromCache: read })

  it('缓存服务缺席时用 getProjectionsFromCache 走快路径：标题与 label 仍读得到，不再落 cache-missing', async () => {
    const port = createHostPort(
      makeCtx({
        sessionQuery: { listSessions: async () => [] },
        sessionPersistence: {
          stat: async () => undefined,
          list: async () => [
            { header: { id: 'session-a', cwd: 'C:/p', createdAt: 1 } },
            {
              header: {
                id: 'session-child',
                cwd: 'C:/p',
                createdAt: 2,
                origin: 'subagent',
                parentSession: 'session-a',
              },
            },
          ],
        },
        sessionStore: { get: () => undefined, liveEntryFor: () => undefined, list: () => [] },
        sessionProjections: modern((header, keys) => {
          if (header.id === 'session-child' && keys?.includes('subagent')) {
            return { values: { subagent: { label: '子任务名' } } }
          }
          return keys?.includes('title') && header.id !== undefined
            ? { values: { title: `标题 ${header.id}` } }
            : undefined
        }),
      }),
    )
    const result = await port.cachedSessionRows(undefined, { sizeFailure: 'absent' })
    if (result.status !== 'ready') throw new Error('应当就绪')
    const byId = new Map(result.rows.map((row) => [row.sessionId, row]))
    expect(byId.get('session-a')?.title).toBe('标题 session-a')
    expect(byId.get('session-child')?.label).toBe('子任务名')
    expect(byId.get('session-child')?.parentSessionId).toBe('session-a')
    expect(byId.get('session-a')?.cold).toBeUndefined()
  })

  it('活体行走 getProjections，不落到缓存读面', async () => {
    const cachedRead = vi.fn(() => ({ values: { title: '缓存标题' } }))
    const liveRead = vi.fn(() => ({ values: { title: '活体标题' } }))
    const liveSession = { header: { id: 'session-a', cwd: 'C:/p', createdAt: 1 } }
    const port = createHostPort(
      makeCtx({
        sessionQuery: { listSessions: async () => [] },
        sessionPersistence: {
          stat: async () => undefined,
          list: async () => [{ header: { id: 'session-a', cwd: 'C:/p', createdAt: 1 } }],
        },
        sessionStore: {
          get: () => liveSession,
          liveEntryFor: () => undefined,
          list: () => [{ id: 'session-a', header: liveSession.header }],
        },
        sessionProjections: { ...modern(cachedRead), getProjections: liveRead },
      }),
    )
    const result = await port.cachedSessionRows(['session-a'], { sizeFailure: 'absent' })
    if (result.status !== 'ready') throw new Error('应当就绪')
    expect(result.rows[0]?.title).toBe('活体标题')
    expect(cachedRead).not.toHaveBeenCalled()
  })

  it('titleOf / labelOf 优先走 getProjectionsFromCache；整条未命中才用 acceptLowerFormatVersion 回退标题', async () => {
    const port = createHostPort(
      makeCtx({
        sessionPersistence: {
          stat: async () => ({ header: { id: 'session-a', cwd: 'C:/p', createdAt: 1 } }),
        },
        sessionProjections: modern((_header, keys, options) => {
          if (keys?.length === 1 && keys[0] === 'title' && options?.acceptLowerFormatVersion === true) {
            return { values: { title: '旧代标题' } }
          }
          return keys?.includes('subagent') ? { values: { subagent: { label: '子任务名' } } } : undefined
        }),
      }),
    )
    await expect(port.titleOf('session-a')).resolves.toBe('子任务名')
    await expect(port.labelOf('session-a')).resolves.toBe('子任务名')

    const predecessorOnly = createHostPort(
      makeCtx({
        sessionPersistence: {
          stat: async () => ({ header: { id: 'session-b', cwd: 'C:/p', createdAt: 1 } }),
        },
        sessionProjections: modern((_header, keys, options) =>
          keys?.length === 1 && keys[0] === 'title' && options?.acceptLowerFormatVersion === true
            ? { values: { title: '旧代标题' } }
            : undefined,
        ),
      }),
    )
    await expect(predecessorOnly.titleOf('session-b')).resolves.toBe('旧代标题')
  })

  it('warmAvailable 同时检验 coldSnapshot 与 sessionPersistence.open：缺任一皆回 false', async () => {
    const persistence = {
      stat: async () => undefined,
      open: async () => ({
        header: {},
        inheritedEventCount: 0,
        read: async () => ({ events: [] }),
        close: async () => {},
      }),
    }
    const legacyCache = {
      cachedSnapshot: () => undefined,
      cachedPredecessorTitle: () => undefined,
      coldSnapshot: () => ({ values: {} }),
    }
    await expect(
      createHostPort(makeCtx({ projectionCache: legacyCache, sessionPersistence: persistence })).warmAvailable(),
    ).resolves.toBe(true)
    await expect(createHostPort(makeCtx({ projectionCache: legacyCache })).warmAvailable()).resolves.toBe(false)
    await expect(
      createHostPort(
        makeCtx({ sessionProjections: modern(() => undefined), sessionPersistence: persistence }),
      ).warmAvailable(),
    ).resolves.toBe(false)
    await expect(createHostPort(makeCtx()).warmAvailable()).resolves.toBe(false)
  })

  it('0.3.0 没有冷日志回写面 ⇒ 补暖 unavailable，且一次 open 都不发', async () => {
    const open = vi.fn(async () => ({
      header: {},
      inheritedEventCount: 0,
      read: async () => ({ events: [] }),
      close: async () => {},
    }))
    const port = createHostPort(
      makeCtx({
        sessionPersistence: { stat: async () => undefined, open },
        sessionProjections: modern(() => undefined),
      }),
    )
    await expect(port.coldFillProjectionRow('session-a')).resolves.toEqual({ status: 'unavailable' })
    expect(open).not.toHaveBeenCalled()
  })
})

it('列举关联会话时只为请求的 ID 取缓存标题，不读其他标题或回放正文', async () => {
  const cachedSnapshot = vi.fn((header: { id: string }) => ({ values: { title: '标题 ' + header.id } }))
  const readTitleSnapshots = vi.fn()
  const headers = [{ header: { id: 'wanted' } }, { header: { id: 'skip' } }]
  const port = createHostPort(
    makeCtx({
      sessionQuery: { listSessions: async () => headers, readTitleSnapshots },
      projectionCache: { cachedSnapshot, cachedPredecessorTitle: () => undefined },
    }),
  )
  const corpus = await port.listSessions({ titleFor: (id) => id === 'wanted' })
  expect(corpus).toMatchObject({
    available: true,
    value: [{ sessionId: 'wanted', title: '标题 wanted' }, { sessionId: 'skip' }],
  })
  expect(cachedSnapshot).toHaveBeenCalledTimes(1)
  expect(readTitleSnapshots).not.toHaveBeenCalled()
})

it('只向支持删除事件的宿主通告最终缺席的会话，不发停止任务事件', async () => {
  const parallel = vi.fn(async () => {})
  const sessionStore = { get: (id: string) => (id === 'busy' ? {} : undefined), liveEntryFor: () => undefined }
  const sessionPersistence = {
    capabilities: () => ({ delete: true }),
    stat: async (id: string) => (id === 'back' ? { header: { id } } : undefined),
    reserveDeletion: vi.fn(),
  }
  const host = createHostPort({ ...makeCtx({ sessionPersistence, sessionStore }), parallel })
  await createHostPort({ ...makeCtx({ sessionPersistence: {}, sessionStore }), parallel }).announceDeleted(['old'])
  await host.announceDeleted(['gone', 'busy', 'back'])
  expect(parallel.mock.calls).toEqual([['workspace/session-deleted', { sessionIds: ['gone'] }]])
})
