// 检索编排层（`src/verbs/search.ts`）：标题即时命中、正文分页扫描、跳过计数与游标续扫。
//
// 这里的判据都不是口味：标题命中必须零 I/O 且一次给全（首页之外不再有）；正文命中按清册原序、游标按实体续扫
// （不重不漏）；读不出 / 超上限的会话必须进 skipped 而不是静默消失。
import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { createFakeDeps } from './support/fake-deps.js'
import { failureOf, trashEntry } from './support/world.js'
import { runArchiveSearch, runSearch, SEARCH_MAX_LOG_BYTES, SEARCH_MAX_TEXT_CHARS, SEARCH_PAGE_HITS, SEARCH_PAGE_SESSIONS } from '../src/verbs/search.js'
import { encodeCursor, hashQuery } from '../src/trash/search-text.js'
import type { SearchRequest } from '../src/api/search.js'

const rec = (o: unknown): string => JSON.stringify(o)
const userMsg = (text: string, time = 1): string => rec({
  type: 'user/message', time, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
})
const assistantMsg = (text: string, time = 2): string => rec({
  type: 'assistant/message', time, data: { message: { content: [{ type: 'text', text }] } },
})
const header = (id: string): string => rec({ type: 'session', version: 4, id, createdAt: 1, cwd: '/w' })
const logOf = (...lines: string[]): Buffer => zlib.zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'))

const LOG_NAME = 'session.v4.jsonl.zstd'

/** 一组回收站条目 + 各自日志：读文件按「路径里带着哪条 entry id」挑日志。 */
function worldOf(entries: { id: string; title: string; projectDir?: string; log?: Buffer; parentEntryId?: string; failRead?: boolean; size?: number }[]) {
  const seed = entries.map((entry) => trashEntry(entry.id, {
    title: entry.title,
    projectDir: entry.projectDir ?? '--p--',
    ...(entry.parentEntryId === undefined ? {} : { parentEntryId: entry.parentEntryId }),
  }))
  const logs = new Map(entries.map((entry) => [entry.id, entry.log ?? logOf(header(entry.id))]))
  const failures = new Set(entries.filter((entry) => entry.failRead === true).map((entry) => entry.id))
  const sizes = new Map(entries.filter((entry) => entry.size !== undefined).map((entry) => [entry.id, entry.size as number]))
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

const body = (over: Partial<SearchRequest> = {}): SearchRequest => ({
  query: '附件', cursor: undefined, ...over,
})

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

  it('标题命中的摘录带高亮区间，区间切出来就是命中词', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', title: '关于附件的讨论' }])
    const page = await runSearch(deps, body(), rows)
    const hit = page.titleHits[0]
    expect(hit === undefined ? '' : hit.snippet.slice(hit.ranges[0]?.[0], hit.ranges[0]?.[1])).toBe('附件')
  })

  it('没有命中时标题区为空数组', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', title: '基线' }])
    const page = await runSearch(deps, body({ query: '不存在的词' }), rows)
    expect(page.titleHits).toEqual([])
  })

})

describe('runSearch · 正文命中', () => {
  it('命中用户与助手文字，带角色、时间与摘录', async () => {
    const { deps, rows } = worldOf([
      { id: 'r1', title: '基线', log: logOf(header('r1'), userMsg('先问一句', 10), assistantMsg('回答里提到附件', 11)) },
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

  it('不搜思考、工具调用与注入上下文', async () => {
    const log = logOf(
      header('r1'),
      rec({ type: 'user/message', time: 1, data: { source: { kind: 'injection' }, content: [{ type: 'text', text: '注入里有附件' }] } }),
      rec({ type: 'tool/call', time: 2, data: { callId: 'c1', name: 'grep', arguments: '{"q":"附件"}' } }),
      rec({ type: 'assistant/message', time: 3, data: { message: { content: [{ type: 'reasoning', text: '思考里有附件' }] } } }),
    )
    const { deps, rows } = worldOf([{ id: 'r1', title: '基线', log }])
    const page = await runSearch(deps, body(), rows)
    expect(page.bodyHits).toEqual([])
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
    for (let index = 0; index < SEARCH_PAGE_HITS + 5; index += 1) lines.push(userMsg(`第 ${index} 条提到附件`, index + 1))
    const { deps, rows } = worldOf([{ id: 'r1', title: '长会话', log: logOf(...lines) }])
    const first = await runSearch(deps, body(), rows)
    expect(first.bodyHits).toHaveLength(SEARCH_PAGE_HITS)
    expect(first.cursor).not.toBe(null)

    const second = await runSearch(deps, body({ cursor: first.cursor ?? undefined }), rows)
    expect(second.titleHits).toEqual([])
    expect(second.bodyHits).toHaveLength(5)
    expect(second.cursor).toBe(null)
    // 不重不漏：两页的 messageIndex 合起来是连续的
    expect([...first.bodyHits, ...second.bodyHits].map((hit) => hit.messageIndex))
      .toEqual(Array.from({ length: SEARCH_PAGE_HITS + 5 }, (_, index) => index))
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

  it('跳过的单位是会话：同一组两个读不出的孩子各报一次（与 scanned/total 同单位）', async () => {
    const { deps, rows } = worldOf([
      { id: 'root', title: '父', log: logOf(header('root')) },
      { id: 'kid-a', title: '', parentEntryId: 'root', failRead: true },
      { id: 'kid-b', title: '', parentEntryId: 'root', failRead: true },
    ])
    const page = await runSearch(deps, body(), rows)
    expect(page.skipped.map((item) => item.rowId)).toEqual(['kid-a', 'kid-b'])
    expect(page.skipped.every((item) => item.groupId === 'root')).toBe(true)
  })

  it('解压后字符超预算的会话整条进 skipped：已扫出的命中不回滚出线', async () => {
    // 第二条消息把正文总量推过字符闸（不是压缩字节闸）：第一条命中必须在结论出来后被丢掉，
    // 否则同一条会话会既有命中行、又出现在「未参与检索」里（ADR-0074 决定 3）。
    const giant = 'x'.repeat(SEARCH_MAX_TEXT_CHARS + 1)
    const { deps, rows } = worldOf([
      { id: 'r1', title: '正常', log: logOf(header('r1'), userMsg('这里提到附件', 1)) },
      { id: 'r2', title: '巨无霸', log: logOf(header('r2'), userMsg('先命中附件', 2), userMsg(giant, 3)) },
    ])
    const page = await runSearch(deps, body(), rows)
    expect(page.bodyHits.map((hit) => hit.groupId)).toEqual(['r1'])
    expect(page.skipped).toEqual([{ rowId: 'r2', groupId: 'r2', reason: 'too-large' }])
  })

  it('命中凑满一页上限后仍按整条会话验预算：超大尾巴的会话整条 skipped，不留半截命中', async () => {
    // 前 20 条命中会触发「本页够了」的停机；预算闸必须在停机后继续计字符，否则这条会话会
    // 先交付 20 条命中、又在以后某页变成「未参与检索」（ADR-0074 决定 3 禁止的半截语义）。
    const lines = [header('r1')]
    for (let index = 0; index < SEARCH_PAGE_HITS; index += 1) lines.push(userMsg(`附件 ${String(index)}`, index + 1))
    lines.push(userMsg('x'.repeat(SEARCH_MAX_TEXT_CHARS + 1), 99))
    const { deps, rows } = worldOf([{ id: 'r1', title: '长会话', log: logOf(...lines) }])
    const page = await runSearch(deps, body(), rows)
    expect(page.bodyHits).toEqual([])
    expect(page.skipped).toEqual([{ rowId: 'r1', groupId: 'r1', reason: 'too-large' }])
    expect(page.cursor).toBe(null)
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

  it('游标点名的会话已不在快照：当作这一页扫完（cursor null、scanned 0），不从头重来', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', title: '附件' }])
    const cursor = encodeCursor({ v: 1, scope: 'trash', queryHash: hashQuery('附件'), rowId: 'gone', messageIndex: 0, total: 1 })
    const page = await runSearch(deps, body({ cursor }), rows)
    expect(page.cursor).toBe(null)
    expect(page.scanned).toBe(0)
    expect(page.bodyHits).toEqual([])
    // 尾部会话一条都没扫：不能把 cursor:null 当成「搜完了」。
    expect(page.incomplete).toBe(true)
  })

  it('续页语料规模变了：不冒充扫完（cursor null + incomplete，保留已得结果）', async () => {
    const entries = Array.from({ length: SEARCH_PAGE_SESSIONS + 1 }, (_, index) => ({ id: `r${String(index)}`, title: '基线' }))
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

  it('游标不属于这一次查询时回 400', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', title: '附件' }])
    const foreign = encodeCursor({ v: 1, scope: 'trash', queryHash: hashQuery('别的词'), rowId: 'r1', messageIndex: 0, total: 1 })
    const failure = await failureOf(runSearch(deps, body({ query: '附件', cursor: foreign }), rows))
    expect(failure.code).toBe('sessiondelete/bad-request')
  })

  it('游标来自另一档时回 400（跨档游标不带进别的段）', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', title: '附件' }])
    const foreign = encodeCursor({ v: 1, scope: 'archive', queryHash: hashQuery('附件'), rowId: 'r1', messageIndex: 0, total: 1 })
    const failure = await failureOf(runSearch(deps, body({ query: '附件', cursor: foreign }), rows))
    expect(failure.code).toBe('sessiondelete/bad-request')
    const backForeign = encodeCursor({ v: 1, scope: 'trash', queryHash: hashQuery('附件'), rowId: 'r1', messageIndex: 0, total: 1 })
    const archiveFailure = await failureOf(runArchiveSearch(deps, body({ query: '附件', cursor: backForeign })))
    expect(archiveFailure.code).toBe('sessiondelete/bad-request')
  })
})
