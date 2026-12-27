// 主 subject：`src/server/services/verbs/search.ts（+ services/search/scan.ts）`。文件按主 subject 落位（目录与 `src/` 严格 1:1 镜像）。
// 检索编排层（`src/server/services/verbs/search.ts`）：标题即时命中、正文分页扫描、跳过计数与游标续扫。
//
// 这里的判据都不是口味：标题命中必须零 I/O 且一次给全（首页之外不再有）；正文命中按清册原序、游标按实体续扫
// （不重不漏）；读不出 / 超上限的会话必须进 skipped 而不是静默消失。
import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { createFakeDeps } from '../../../support/fake-deps.js'
import { must } from '../../../support/fixture.js'
import { failureOf, trashEntry } from '../../../support/world.js'
import {
  runArchiveSearch,
  runSearch,
  runSearchPreview,
  SEARCH_MAX_LOG_BYTES,
  SEARCH_PAGE_HITS,
  SEARCH_PAGE_SESSIONS,
} from '../../../../src/server/services/verbs/search.js'
import { encodeCursor, hashQuery } from '../../../../src/server/services/trash/search-text.js'
import type { SearchRequest } from '../../../../src/server/routes/search.js'
import { scanBody } from '../../../../src/server/services/search/scan.js'
import { WorkerTaskFailureError, type SearchScanPort } from '../../../../src/server/adapters/ports/search-port.js'
import { searchBodyOf } from '../../../../src/server/routes/search.js'
import { PARAMS } from '../../../../src/shared/routes.js'

const rec = (o: unknown): string => JSON.stringify(o)
const userMsg = (text: string, time = 1): string =>
  rec({
    type: 'user/message',
    time,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
  })
const assistantMsg = (text: string, time = 2): string =>
  rec({
    type: 'assistant/message',
    time,
    data: { message: { content: [{ type: 'text', text }] } },
  })
const commandRun = (name: string, args: string | undefined, sourceKind: string, time = 1): string =>
  rec({
    type: 'command/run',
    time,
    data: {
      commandId: `cmd-${time}`,
      name,
      ...(args === undefined ? {} : { args }),
      source: { kind: sourceKind },
    },
  })
const header = (id: string): string => rec({ type: 'session', version: 4, id, createdAt: 1, cwd: '/w' })
const logOf = (...lines: string[]): Buffer => zlib.zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'))

const LOG_NAME = 'session.v4.jsonl.zstd'

/** 一组回收站条目 + 各自日志：读文件按「路径里带着哪条 entry id」挑日志。 */
function worldOf(
  entries: {
    id: string
    sessionId?: string
    title: string
    projectDir?: string
    log?: Buffer
    parentEntryId?: string
    failRead?: boolean
    size?: number
  }[],
) {
  const seed = entries.map((entry) =>
    trashEntry(entry.id, {
      sessionId: entry.sessionId ?? entry.id,
      title: entry.title,
      projectDir: entry.projectDir ?? '--p--',
      ...(entry.parentEntryId === undefined ? {} : { parentEntryId: entry.parentEntryId }),
    }),
  )
  const logs = new Map(entries.map((entry) => [entry.id, entry.log ?? logOf(header(entry.id))]))
  const failures = new Set(entries.filter((entry) => entry.failRead === true).map((entry) => entry.id))
  const sizes = new Map(
    entries.filter((entry) => entry.size !== undefined).map((entry) => [entry.id, entry.size as number]),
  )
  const idOf = (path: string): string | undefined => seed.map((row) => row.id).find((id) => path.includes(id))
  const { deps } = createFakeDeps({
    seed,
    fs: {
      files: () => [LOG_NAME],
      readFile: async (path: string) => {
        const id = idOf(path)
        if (id !== undefined && failures.has(id)) throw new Error('读不出')
        return (id === undefined ? undefined : logs.get(id)) ?? Buffer.alloc(0)
      },
      statFile: async (path: string) => {
        const id = idOf(path)
        return { size: (id === undefined ? undefined : sizes.get(id)) ?? 0 }
      },
    },
  })
  return { deps, rows: seed }
}

const body = (over: { query?: string; cursor?: string | undefined } = {}): SearchRequest =>
  searchBodyOf({ query: '附件', ...over })

describe('runSearch · 标题命中', () => {
  it('命中清册标题，按清册原序', async () => {
    const { deps, rows } = worldOf([
      { id: 'r1', title: '竞品调研：附件边界' },
      { id: 'r2', title: '基线' },
      { id: 'r3', title: '附件清理' },
    ])
    const page = await runSearch(deps, body(), rows)
    expect(page.titleHits.map((hit) => hit.groupId)).toEqual(['r1', 'r3'])
    expect(page.titleHits.every((hit) => hit.snippet.includes('附件'))).toBe(true)
  })
})

describe('runSearch · 会话 id 命中', () => {
  const rootId = 'session-b8aa2680-a54b-4f54-9383-5dd847db4772'
  const otherId = 'session-fc045b71-a6cb-4e9f-836c-37e399eabfe0'

  it('完整 id 与去公共前缀的片段都命中；命中摘录是 id 本身，不带标题命中', async () => {
    const { deps, rows } = worldOf([
      { id: 'r1', sessionId: rootId, title: '基线' },
      { id: 'r2', sessionId: otherId, title: '另一条' },
    ])
    for (const query of [rootId, 'b8aa2680']) {
      const page = await runSearch(deps, body({ query }), rows)
      expect(page.sessionIdHits).toHaveLength(1)
      expect(page.sessionIdHits[0]).toMatchObject({
        rowId: 'r1',
        groupId: 'r1',
        kind: 'sessionId',
        snippet: rootId,
        isChild: false,
      })
      expect(page.sessionIdHits[0]?.ranges).toEqual([query === rootId ? [0, rootId.length] : [8, 16]])
      expect(page.titleHits).toEqual([])
    }
  })

  it('组内孩子的 id 也命中，groupId 归组根且标 isChild', async () => {
    const { deps, rows } = worldOf([
      { id: 'root', sessionId: rootId, title: '父' },
      { id: 'kid', sessionId: otherId, title: '', parentEntryId: 'root' },
    ])
    const page = await runSearch(deps, body({ query: 'fc045b71' }), rows)
    expect(page.sessionIdHits).toMatchObject([
      { rowId: 'kid', groupId: 'root', kind: 'sessionId', isChild: true, snippet: otherId },
    ])
    // 孩子不单独进标题区；id 命中也不冒充标题命中。
    expect(page.titleHits).toEqual([])
  })

  it('公共前缀与不足 4 个字符的片段不命中 id；足够长的片段才命中', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', sessionId: rootId, title: '基线' }])
    for (const query of ['session', 'session-', 'b8a']) {
      const page = await runSearch(deps, body({ query }), rows)
      expect(page.sessionIdHits).toEqual([])
    }
    const page = await runSearch(deps, body({ query: 'b8aa' }), rows)
    expect(page.sessionIdHits.map((hit) => hit.rowId)).toEqual(['r1'])
  })
})

describe('runSearch · 正文命中', () => {
  it('命中用户与助手文字，带角色、时间与摘录', async () => {
    const { deps, rows } = worldOf([
      {
        id: 'r1',
        title: '基线',
        log: logOf(header('r1'), userMsg('先问一句', 10), assistantMsg('回答里提到附件', 11)),
      },
    ])
    const page = await runSearch(deps, body(), rows)
    expect(page.bodyHits).toHaveLength(1)
    const hit = page.bodyHits[0]
    if (hit?.kind !== 'body') throw new Error('期望正文命中')
    expect(hit.role).toBe('assistant')
    expect(hit.time).toBe(11)
    expect(hit.messageIndex).toBe(1)
    expect(hit.snippet).toContain('附件')
    expect(hit.isChild).toBe(false)
  })

  it('同一消息里出现多次只算一处命中（「处」按消息算，不按词频）', async () => {
    const { deps, rows } = worldOf([
      { id: 'r1', title: '基线', log: logOf(header('r1'), userMsg('附件 附件 附件', 10)) },
    ])
    const page = await runSearch(deps, body(), rows)
    expect(page.bodyHits).toHaveLength(1)
    const hit = page.bodyHits[0]
    if (hit?.kind !== 'body') throw new Error('期望正文命中')
    expect(hit.messageIndex).toBe(0)
    expect(hit.ranges).toHaveLength(3)
  })

  it('用户 command/run 提问命令经原始日志预过滤进入正文检索；非提问/非用户命令不进', async () => {
    const log = logOf(
      header('r1'),
      commandRun('goal', ' 优化回收站附件', 'user', 10),
      commandRun('plan', ' 不该进语料', 'user', 11),
      commandRun('goal', ' 工具来源', 'tool', 12),
      assistantMsg('回答也提到附件', 13),
    )
    const { deps, rows } = worldOf([{ id: 'r1', title: '基线', log }])
    const page = await runSearch(deps, body({ query: '优化回收站附件' }), rows)
    expect(page.bodyHits).toHaveLength(1)
    expect(page.bodyHits[0]).toMatchObject({
      role: 'user',
      time: 10,
      messageIndex: 0,
      snippet: '/goal 优化回收站附件',
    })
    const ignored = await runSearch(deps, body({ query: '工具来源' }), rows)
    expect(ignored.bodyHits).toEqual([])
    const plan = await runSearch(deps, body({ query: '不该进语料' }), rows)
    expect(plan.bodyHits).toEqual([])
  })

  it('子会话命中归到组根：groupId 是父行、rowId 是孩子、isChild 为真', async () => {
    const { deps, rows } = worldOf([
      { id: 'root', title: '父', log: logOf(header('root')) },
      { id: 'kid', title: '子', parentEntryId: 'root', log: logOf(header('kid'), assistantMsg('孩子里提到附件')) },
    ])
    const page = await runSearch(deps, body(), rows)
    expect(page.bodyHits).toHaveLength(1)
    expect(page.bodyHits[0]?.groupId).toBe('root')
    expect(page.bodyHits[0]?.rowId).toBe('kid')
    // 标题为空的子会话不进标题区（清册标题只认组根那行）
    expect(page.titleHits).toEqual([])
  })

  it('命中数到一页上限就停并给游标，下一页从同一条会话里接着扫', async () => {
    const lines = [header('r1')]
    for (let index = 0; index < SEARCH_PAGE_HITS + 5; index += 1)
      lines.push(userMsg(`第 ${index} 条提到附件`, index + 1))
    const { deps, rows } = worldOf([{ id: 'r1', title: '长会话', log: logOf(...lines) }])
    const first = await runSearch(deps, body(), rows)
    expect(first.bodyHits).toHaveLength(SEARCH_PAGE_HITS)
    expect(first.cursor).not.toBe(null)

    const second = await runSearch(deps, body({ cursor: first.cursor ?? undefined }), rows)
    expect(second.titleHits).toEqual([])
    expect(second.bodyHits).toHaveLength(5)
    expect(second.cursor).toBe(null)
    // 不重不漏：两页的 messageIndex 合起来是连续的
    expect([...first.bodyHits, ...second.bodyHits].map((hit) => hit.messageIndex)).toEqual(
      Array.from({ length: SEARCH_PAGE_HITS + 5 }, (_, index) => index),
    )
  })

  it('读不出的会话进 skipped 并标 unreadable', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', title: '坏会话', failRead: true }])
    const page = await runSearch(deps, body(), rows)
    expect(page.bodyHits).toEqual([])
    expect(page.skipped).toEqual([{ rowId: 'r1', groupId: 'r1', reason: 'unreadable' }])
  })

  it('超过压缩字节上限的会话进 skipped 并标 too-large', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', title: '巨型会话', size: SEARCH_MAX_LOG_BYTES + 1 }])
    const page = await runSearch(deps, body(), rows)
    expect(page.skipped).toEqual([{ rowId: 'r1', groupId: 'r1', reason: 'too-large' }])
    expect(deps.fs.readFile).not.toHaveBeenCalled()
  })

  it('续页的 scanned 是这一场检索的累计值（不从 0 重数）', async () => {
    const entries = Array.from({ length: SEARCH_PAGE_SESSIONS + 5 }, (_, index) => ({
      id: `r${String(index)}`,
      title: '基线',
      log: logOf(header(`r${String(index)}`)),
    }))
    const { deps, rows } = worldOf(entries)
    const first = await runSearch(deps, body(), rows)
    expect(first.scanned).toBe(SEARCH_PAGE_SESSIONS)
    expect(first.cursor).not.toBe(null)
    const second = await runSearch(deps, body({ cursor: first.cursor ?? undefined }), rows)
    expect(second.scanned).toBe(SEARCH_PAGE_SESSIONS + 5)
    expect(second.cursor).toBe(null)
  })

  it('scanned 与 total 数的是会话数（含孩子）', async () => {
    const { deps, rows } = worldOf([
      { id: 'root', title: '父', log: logOf(header('root')) },
      { id: 'kid', title: '', parentEntryId: 'root', log: logOf(header('kid')) },
    ])
    const page = await runSearch(deps, body(), rows)
    expect(page.total).toBe(2)
    expect(page.scanned).toBe(2)
  })
})

describe('runSearch · 请求与范围', () => {
  it('归档段走归档语料：回收站清册不参与（读面由段名分开）', async () => {
    // 假件缺省 `corpus` 缺席（= 语料服务没挂）⇒ 归档段按 io 响亮失败，而不是拿回收站清册顶替。
    const { deps } = worldOf([{ id: 'r1', title: '附件' }])
    const failure = await failureOf(runArchiveSearch(deps, body()))
    expect(failure.code).toBe('sessiondelete/io')
    expect(deps.fs.readFile).not.toHaveBeenCalled()
  })

  it('语料摘要一致但游标指向不存在的行，提示重搜，不从头重来', async () => {
    const lines = Array.from({ length: SEARCH_PAGE_HITS + 1 }, (_, i) => userMsg('附件', i))
    const { deps, rows } = worldOf([{ id: 'r1', title: '附件', log: logOf(header('r1'), ...lines) }])
    const first = await runSearch(deps, body(), rows)
    const valid = body({ cursor: must(first.cursor, '续页游标') })
    const cursor = { ...must(valid.cursor, '已解码游标'), rowId: 'gone' }
    const page = await runSearch(deps, { ...valid, cursor }, rows)
    expect(page.cursor).toBe(null)
    expect(page.scanned).toBe(0)
    expect(page.bodyHits).toEqual([])
    // 尾部会话一条都没扫：不能把 cursor:null 当成「搜完了」。
    expect(page.incomplete).toBe(true)
  })

  it('续页语料规模变了：不冒充扫完（cursor null + incomplete，保留已得结果）', async () => {
    const entries = Array.from({ length: SEARCH_PAGE_SESSIONS + 1 }, (_, index) => ({
      id: `r${String(index)}`,
      title: '基线',
    }))
    const { deps, rows } = worldOf(entries)
    const first = await runSearch(deps, body(), rows)
    expect(first.total).toBe(SEARCH_PAGE_SESSIONS + 1)
    expect(first.cursor).not.toBe(null)
    // 两页之间语料少了一条（不是游标那一条）：旧游标的规模对不上，尾部一条都不扫。
    const shrunk = rows.filter((row) => row.id !== 'r0')
    const second = await runSearch(deps, body({ cursor: first.cursor ?? undefined }), shrunk)
    expect(second.cursor).toBe(null)
    expect(second.scanned).toBe(0)
    expect(second.incomplete).toBe(true)
    // 规模仍是出页时那一份：不把没扫过的尾部冒充「没有」。
    expect(second.total).toBe(SEARCH_PAGE_SESSIONS + 1)
  })

  it.each([
    ['移入代次变化', { generation: 'next' }],
    ['同一秒内重新移入', { deletedAt: 42 }],
    ['清册体积变化', { sizeBytes: 12345 }],
    ['重建标题', { title: '新标题中的附件' }],
    ['变为组内孩子', { parentEntryId: 'root' }],
  ] as const)('条目 ID 和顺序不变，%s也应中止会话内续页', async (_, change) => {
    const lines = Array.from({ length: SEARCH_PAGE_HITS + 1 }, (_, i) => userMsg('附件', i))
    const { deps, rows } = worldOf([
      { id: 'root', title: '父' },
      { id: 'other', title: '长会话', log: logOf(header('other'), ...lines) },
    ])
    const first = await runSearch(deps, body(), rows)
    const changed = rows.map((row) => (row.id === 'other' ? { ...row, ...change } : row))
    const next = await runSearch(deps, body({ cursor: must(first.cursor, '续页游标') }), changed)
    expect(next).toMatchObject({ scanned: 0, total: 2, bodyHits: [], cursor: null, incomplete: true })
  })

  it('游标不属于这一次查询时回 400', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', title: '附件' }])
    const foreign = encodeCursor({
      v: 1,
      scope: 'trash',
      queryHash: hashQuery('别的词'),
      rowId: 'r1',
      messageIndex: 0,
      total: 1,
    })
    const failure = await failureOf(runSearch(deps, body({ query: '附件', cursor: foreign }), rows))
    expect(failure.code).toBe('sessiondelete/bad-request')
  })

  it('游标来自另一档时回 400（跨档游标不带进别的段）', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', title: '附件' }])
    const foreign = encodeCursor({
      v: 1,
      scope: 'archive',
      queryHash: hashQuery('附件'),
      rowId: 'r1',
      messageIndex: 0,
      total: 1,
    })
    const failure = await failureOf(runSearch(deps, body({ query: '附件', cursor: foreign }), rows))
    expect(failure.code).toBe('sessiondelete/bad-request')
    const backForeign = encodeCursor({
      v: 1,
      scope: 'trash',
      queryHash: hashQuery('附件'),
      rowId: 'r1',
      messageIndex: 0,
      total: 1,
    })
    const archiveFailure = await failureOf(runArchiveSearch(deps, body({ query: '附件', cursor: backForeign })))
    expect(archiveFailure.code).toBe('sessiondelete/bad-request')
  })
})

describe('runSearch · worker 面', () => {
  const workerLog = (): Buffer => logOf(header('r1'), userMsg('这里提到附件与恢复'), assistantMsg('收到'))

  it('worker 面在场：扫描走 worker，结果与无 worker 逐字一致', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', title: '基线', log: workerLog() }])
    const expected = await runSearch(deps, body(), rows)
    expect(expected.bodyHits).toHaveLength(1)
    const seen: string[] = []
    const searchScan: SearchScanPort = {
      scan: async (task) => {
        seen.push(task.rowId)
        if (task.mode !== 'scan' || !('raw' in task)) throw new Error('回收站扫描任务必须带 raw')
        return scanBody(task)
      },
      dispose: () => {},
    }
    const page = await runSearch({ ...deps, searchScan }, body(), rows)
    expect(page).toEqual(expected)
    expect(seen).toEqual(['r1'])
  })

  it('预览优先走 worker：pool 交回 preview 就不再本地解日志', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', title: '基线', log: workerLog() }])
    let calls = 0
    const preview = {
      groupId: 'r1',
      rowId: 'r1',
      hitIndex: 0,
      hitCount: 1,
      previousHitMessageIndex: null,
      nextHitMessageIndex: null,
      messages: [],
    }
    const searchScan: SearchScanPort = {
      scan: async (task) => {
        calls += 1
        if (task.mode === 'preview' && 'raw' in task) expect(task.previewIndex).toBe(0)
        return { kind: 'preview', preview }
      },
      dispose: () => {},
    }
    const got = await runSearchPreview({ ...deps, searchScan }, { query: '附件', rowId: 'r1', messageIndex: 0 }, rows)
    expect(calls).toBe(1)
    expect(got).toEqual(preview)
  })

  it('worker 发回预览到主线程接收之间取消，不再交回过期窗口', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', title: '基线', log: workerLog() }])
    const controller = new AbortController()
    const request = { query: '附件', rowId: 'r1', messageIndex: 0 }
    const preview = await runSearchPreview(deps, request, rows)
    const searchScan: SearchScanPort = {
      scan: async () => {
        controller.abort()
        return { kind: 'preview', preview }
      },
      dispose: () => {},
    }
    await expect(runSearchPreview({ ...deps, searchScan }, request, rows, controller.signal)).rejects.toMatchObject({
      code: 'sessiondelete/io',
    })
  })

  it('池基础设施抛错回落同步：结果与无 worker 一致，scanned 只加一次', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', title: '基线', log: workerLog() }])
    const expected = await runSearch(deps, body(), rows)
    const searchScan: SearchScanPort = {
      scan: async () => {
        throw new Error('worker 崩了')
      },
      dispose: () => {},
    }
    const page = await runSearch({ ...deps, searchScan }, body(), rows)
    expect(page).toEqual(expected)
    expect(page.scanned).toBe(1)
  })

  it('反例 C2：WorkerTaskFailureError（超时/崩溃毒任务）绝不回落主线程重跑，直接标 skipped', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', title: '基线', log: workerLog() }])
    const searchScan: SearchScanPort = {
      scan: async () => {
        throw new WorkerTaskFailureError('timeout', '超时毒任务')
      },
      dispose: () => {},
    }
    const page = await runSearch({ ...deps, searchScan }, body(), rows)
    expect(page.bodyHits).toEqual([])
    expect(page.skipped).toEqual([{ rowId: 'r1', groupId: 'r1', reason: 'unreadable' }])
  })

  it('请求 abort：worker 回 cancelled 后停页，标 incomplete，不再扫后面的会话', async () => {
    const entries = Array.from({ length: 4 }, (_, index) => ({
      id: `r${String(index)}`,
      title: '基线',
      log: workerLog(),
    }))
    const { deps, rows } = worldOf(entries)
    const controller = new AbortController()
    let calls = 0
    const searchScan: SearchScanPort = {
      scan: async () => {
        calls += 1
        controller.abort()
        return { kind: 'cancelled' }
      },
      dispose: () => {},
    }
    const page = await runSearch({ ...deps, searchScan }, body(), rows, controller.signal)
    expect(calls).toBe(1)
    expect(page.incomplete).toBe(true)
    expect(page.bodyHits).toEqual([])
    expect(page.scanned).toBe(1)
  })

  it('60 个 İ 的变长小写预检不误拒', () => {
    const query = 'İ'.repeat(60)
    expect(searchBodyOf({ [PARAMS.query]: query }).query).toBe(query.toLowerCase())
  })

  it('反例 C7：恰好 20 条命中直达会话尾且无剩余时一次收官（cursor: null）', async () => {
    const lines = [header('r1')]
    for (let index = 0; index < SEARCH_PAGE_HITS; index += 1) lines.push(userMsg(`第 ${index} 条提到附件`, index + 1))
    const { deps, rows } = worldOf([{ id: 'r1', title: '整页', log: logOf(...lines) }])
    const page = await runSearch(deps, body(), rows)
    expect(page.bodyHits).toHaveLength(SEARCH_PAGE_HITS)
    expect(page.cursor).toBe(null)
    expect(page.scanned).toBe(1)
  })
})
