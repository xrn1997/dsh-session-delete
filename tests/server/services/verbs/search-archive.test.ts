// 主 subject：`src/server/services/verbs/search.ts`。文件按主 subject 落位（目录与 `src/` 严格 1:1 镜像）。
// 归档档检索（`src/server/services/verbs/search.ts` 的 `runArchiveSearch` / `runArchivePreview`）。
//
// 判据：语料是归档集成员且**平铺**（不折孩子、groupId 就是 sessionId）——ghost（归档集有、语料已无）也占
// 一格、扫描时按读不出记 skipped（归档清单的「ghost 少显示」是列表投影的口径，ADR-0060）；闭包里未归档的
// 孩子不进归档检索（ADR-0061 的寻址边界）；预览每次重校验归档集，未归档的 id 一律 not-found；读不出 / 超限进 skipped。
import { describe, expect, it } from 'vitest'
import { createFakeDeps } from '../../../support/fake-deps.js'
import {
  runArchivePreview,
  runArchiveSearch,
  SEARCH_ARCHIVE_PAGE_SESSIONS,
  SEARCH_MAX_TEXT_CHARS,
} from '../../../../src/server/services/verbs/search.js'
import { searchBodyOf, type SearchPreviewRequest, type SearchRequest } from '../../../../src/server/routes/search.js'
import type { CorpusLogRead, SessionIdentity } from '../../../../src/server/adapters/ports/host-port.js'
import { encodeCursor, hashQuery } from '../../../../src/server/services/trash/search-text.js'
import { failureOf } from '../../../support/world.js'

const identity = (sessionId: string, projectDir = '--p--', subagent = false): SessionIdentity => ({
  sessionId,
  projectDir,
  subagent,
})

const userEvent = (text: string, time = 1) => ({
  type: 'user/message',
  time,
  data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
})
const assistantEvent = (text: string, time = 2) => ({
  type: 'assistant/message',
  time,
  data: { message: { content: [{ type: 'text', text }] } },
})
const commandRunEvent = (name: string, args: string, time = 3, sourceKind = 'user') => ({
  type: 'command/run',
  time,
  data: { commandId: `cmd-${time}`, name, args, source: { kind: sourceKind } },
})

const logOf = (events: readonly { type: string; time?: number; data?: unknown }[]): CorpusLogRead => ({
  session: { createdAt: 1, cwd: '/w' },
  events: events.map((event) => ({ type: event.type, time: event.time ?? 1, data: event.data })),
})

interface WorldOptions {
  readonly archived: readonly string[]
  readonly corpus: readonly SessionIdentity[]
  /** 批量标题读面；`undefined` = 方法缺席（`{available:false}`）。 */
  readonly titles?: Record<string, string> | undefined
  readonly logs: Record<string, CorpusLogRead>
}

function worldOf(over: WorldOptions) {
  const { deps, host } = createFakeDeps({
    archivedIds: over.archived,
    // 假件把「归档集」拆成两个读面：`archivedIds` 是集合读、`archived` 是单条判定——两处给同一份世界。
    archived: (sessionId: string) => over.archived.includes(sessionId),
    corpus: over.corpus,
    titles: over.titles,
    logs: over.logs,
  })
  return { deps, host }
}

const request = (over: { query?: string; cursor?: string | undefined } = {}): SearchRequest =>
  searchBodyOf({ query: '附件', ...over })

const previewRequest = (over: Partial<SearchPreviewRequest> = {}): SearchPreviewRequest => ({
  query: '附件',
  rowId: 's1',
  messageIndex: 0,
  ...over,
})

describe('runSearch · 归档档', () => {
  it('语料是归档集成员：未归档的会话不参与', async () => {
    const { deps } = worldOf({
      archived: ['s1'],
      corpus: [identity('s1'), identity('s2')],
      titles: { s1: '归档的', s2: '没归档的' },
      logs: { s1: logOf([userEvent('这里提到附件')]), s2: logOf([userEvent('这里也提到附件')]) },
    })
    const page = await runArchiveSearch(deps, request())
    expect(page.bodyHits.map((hit) => hit.groupId)).toEqual(['s1'])
    expect(page.total).toBe(1)
  })

  it('平铺：一行一条会话，groupId 就是 sessionId，且只有归档集里的会话被扫', async () => {
    const { deps, host } = worldOf({
      archived: ['s1', 's2'],
      corpus: [identity('s1'), identity('s2')],
      titles: { s1: '一', s2: '二' },
      logs: {
        s1: logOf([userEvent('附件在 s1')]),
        s2: logOf([assistantEvent('附件在 s2')]),
      },
    })
    const page = await runArchiveSearch(deps, request())
    expect(page.bodyHits.map((hit) => hit.groupId)).toEqual(['s1', 's2'])
    expect(page.bodyHits.every((hit) => !hit.isChild && hit.rowId === hit.groupId)).toBe(true)
    // 不折孩子：没有走子会话闭包读面
    expect(host.subagentMembersOf).not.toHaveBeenCalled()
  })

  it('会话 id 命中：归档成员按 id 找回，摘录是 id 本身', async () => {
    const id = 'session-b8aa2680-a54b-4f54-9383-5dd847db4772'
    const { deps } = worldOf({
      archived: [id],
      corpus: [identity(id)],
      titles: { [id]: '没有命中的标题' },
      logs: { [id]: logOf([]) },
    })
    const page = await runArchiveSearch(deps, request({ query: 'b8aa2680' }))
    expect(page.sessionIdHits).toMatchObject([
      { rowId: id, groupId: id, kind: 'sessionId', snippet: id, isChild: false },
    ])
    expect(page.titleHits).toEqual([])
  })

  it('批量标题缺席时逐条回退 titleOf（旧宿主不是「没有标题」）', async () => {
    const { deps, host } = worldOf({
      archived: ['s1'],
      corpus: [identity('s1')],
      titles: undefined,
      logs: { s1: logOf([]) },
    })
    host.titleOf.mockImplementation(async (sessionId: string) => (sessionId === 's1' ? '回退标题：附件' : ''))
    const page = await runArchiveSearch(deps, request())
    expect(page.titleHits.map((hit) => hit.groupId)).toEqual(['s1'])
  })

  it('子代理标题用 label（与归档清单显示名同口径），非子代理不付 label 读', async () => {
    const { deps, host } = worldOf({
      archived: ['sub', 'plain'],
      corpus: [identity('sub', '--p--', true), identity('plain')],
      titles: { sub: '日志标题', plain: '普通标题' },
      logs: { sub: logOf([]), plain: logOf([]) },
    })
    host.labelOf.mockImplementation(async (sessionId: string) => (sessionId === 'sub' ? '子任务名' : ''))
    const page = await runArchiveSearch(deps, request({ query: '子任务' }))
    expect(page.titleHits.map((hit) => hit.groupId)).toEqual(['sub'])
    expect(host.labelOf).toHaveBeenCalledTimes(1)
    expect(host.labelOf).toHaveBeenCalledWith('sub')
  })

  it('归档检索纳入用户 command/run 提问命令；非用户与非提问命令不进', async () => {
    const { deps } = worldOf({
      archived: ['s1'],
      corpus: [identity('s1')],
      titles: {},
      logs: {
        s1: logOf([
          userEvent('普通提问', 1),
          commandRunEvent('goal', ' 归档里的目标附件', 2),
          commandRunEvent('goal', ' 工具来源', 3, 'tool'),
          commandRunEvent('plan', ' 计划模式的附件', 4),
        ]),
      },
    })
    const page = await runArchiveSearch(deps, request({ query: '归档里的目标附件' }))
    expect(page.bodyHits).toHaveLength(1)
    expect(page.bodyHits[0]).toMatchObject({ role: 'user', time: 2, messageIndex: 1 })
    const ignoredTool = await runArchiveSearch(deps, request({ query: '工具来源' }))
    expect(ignoredTool.bodyHits).toEqual([])
    const ignoredPlan = await runArchiveSearch(deps, request({ query: '计划模式的附件' }))
    expect(ignoredPlan.bodyHits).toEqual([])
  })

  it('标题命中来自 titleSnapshots，缺标题的会话只参与正文检索', async () => {
    const { deps } = worldOf({
      archived: ['s1', 's2'],
      corpus: [identity('s1'), identity('s2')],
      titles: { s1: '附件边界' },
      logs: { s1: logOf([]), s2: logOf([userEvent('正文里提到附件')]) },
    })
    const page = await runArchiveSearch(deps, request())
    expect(page.titleHits.map((hit) => hit.groupId)).toEqual(['s1'])
    expect(page.bodyHits.map((hit) => hit.groupId)).toEqual(['s2'])
  })

  it('归档档也按整条会话验字符预算：超大尾巴的会话整条进 skipped，不留半截命中', async () => {
    const giant = 'x'.repeat(SEARCH_MAX_TEXT_CHARS + 1)
    const { deps } = worldOf({
      archived: ['s1'],
      corpus: [identity('s1')],
      titles: {},
      logs: { s1: logOf([userEvent('先命中附件', 1), userEvent(giant, 2)]) },
    })
    const page = await runArchiveSearch(deps, request())
    expect(page.bodyHits).toEqual([])
    expect(page.skipped).toEqual([{ rowId: 's1', groupId: 's1', reason: 'too-large' }])
  })

  it('续页只验语料身份，不重建标题语料：cachedSessionRows / listSessions 只在首页问', async () => {
    const ids = Array.from({ length: SEARCH_ARCHIVE_PAGE_SESSIONS + 2 }, (_, i) => `s${i}`)
    const { deps, host } = worldOf({
      archived: ids,
      corpus: ids.map((id) => identity(id)),
      titles: Object.fromEntries(ids.map((id) => [id, `标题${id}`])),
      logs: Object.fromEntries(ids.map((id) => [id, logOf([])])),
    })
    const first = await runArchiveSearch(deps, request())
    expect(first.cursor).not.toBeNull()
    const cacheReads = host.cachedSessionRows.mock.calls.length
    const corpusReads = host.listSessions.mock.calls.length

    const second = await runArchiveSearch(deps, request({ cursor: first.cursor ?? undefined }))
    // `scanned` 是这一场检索的累计数（游标点之前那段算进来）。
    expect(second.scanned).toBe(10)
    // 续页只问归档集成员（便宜面）做身份校验；标题语料（会话头）不再重建。
    expect(host.cachedSessionRows.mock.calls.length).toBe(cacheReads)
    expect(host.listSessions.mock.calls.length).toBe(corpusReads)
    expect(host.archivedSessionIds.mock.calls.length).toBe(2)
  })

  it('旧游标即使还能定位归档会话，也不能证明语料未变，提示重新检索', async () => {
    const { deps } = worldOf({ archived: ['s1'], corpus: [identity('s1')], titles: {}, logs: { s1: logOf([]) } })
    const cursor = encodeCursor({
      v: 1,
      scope: 'archive',
      queryHash: hashQuery('附件'),
      rowId: 's1',
      messageIndex: 0,
      total: 1,
    })
    const page = await runArchiveSearch(deps, request({ cursor }))
    expect(page.cursor).toBe(null)
    expect(page.scanned).toBe(0)
    expect(page.bodyHits).toEqual([])
    expect(page.incomplete).toBe(true)
  })

  it('归档服务缺席时回 io，不冒充「零条」', async () => {
    const { deps } = createFakeDeps({ archivedIds: [], corpus: undefined })
    const failure = await failureOf(runArchiveSearch(deps, request()))
    expect(failure.code).toBe('sessiondelete/io')
  })

  it('cachedSessionRows 语料缺席时回 io（不冒充「零条」）', async () => {
    const { deps } = createFakeDeps({ archivedIds: [], cachedRows: { status: 'corpus-missing' } })
    const failure = await failureOf(runArchiveSearch(deps, request()))
    expect(failure.code).toBe('sessiondelete/io')
  })

  it('读不出的会话进 skipped 且标 unreadable（预览与扫描同一口径）', async () => {
    const { deps } = worldOf({
      archived: ['s1', 'missing'],
      corpus: [identity('s1'), identity('missing')],
      titles: {},
      logs: { s1: logOf([]) },
    })
    const page = await runArchiveSearch(deps, request())
    expect(page.skipped).toEqual([{ rowId: 'missing', groupId: 'missing', reason: 'unreadable' }])
  })

  it('分页：每页最多 8 条归档会话，游标续扫不重不漏', async () => {
    const ids = Array.from({ length: SEARCH_ARCHIVE_PAGE_SESSIONS + 3 }, (_, index) => `s${String(index)}`)
    const logs: Record<string, CorpusLogRead> = {}
    const titles: Record<string, string> = {}
    for (const id of ids) {
      logs[id] = logOf([userEvent(`附件 ${id}`)])
      titles[id] = id
    }
    const { deps, host } = worldOf({ archived: ids, corpus: ids.map((id) => identity(id)), titles, logs })
    const first = await runArchiveSearch(deps, request())
    expect(first.scanned).toBe(SEARCH_ARCHIVE_PAGE_SESSIONS)
    expect(first.cursor).not.toBe(null)
    const second = await runArchiveSearch(deps, request({ cursor: first.cursor ?? undefined }))
    expect([...first.bodyHits, ...second.bodyHits].map((hit) => hit.groupId)).toEqual(ids)
    // 续页的 scanned 是这一场检索的累计值：界面「仍在检索 k / N」的 k 得往前走。
    expect(second.scanned).toBe(ids.length)
    expect(second.cursor).toBe(null)
    // 标题命中首页一次给全：续页不再有标题区。
    expect(second.titleHits).toEqual([])
    // 续页不需要标题语料：只该在首页批量读一次，不白付第二次。
    expect(host.titleSnapshots).toHaveBeenCalledTimes(1)
  })

  it('游标跨档（回收站游标带到归档档）回 400', async () => {
    const { deps } = worldOf({ archived: ['s1'], corpus: [identity('s1')], titles: {}, logs: { s1: logOf([]) } })
    const foreign = encodeCursor({
      v: 1,
      scope: 'trash',
      queryHash: hashQuery('附件'),
      rowId: 'r1',
      messageIndex: 0,
      total: 1,
    })
    const failure = await failureOf(runArchiveSearch(deps, request({ cursor: foreign })))
    expect(failure.code).toBe('sessiondelete/bad-request')
  })

  it('单趟缓存快路径：首页标题命中直接取缓存与 label，不触发 listSessions/titleSnapshots/labelOf', async () => {
    const { deps, host } = createFakeDeps({
      archivedIds: ['sub', 'plain'],
      cachedRows: {
        status: 'ready',
        rows: [
          { sessionId: 'sub', projectDir: '--p--', subagent: true, title: '日志标题', label: '附件子任务' },
          { sessionId: 'plain', projectDir: '--p--', subagent: false, title: '主会话附件' },
        ],
      },
      logs: { sub: logOf([]), plain: logOf([]) },
    })
    const page = await runArchiveSearch(deps, request())
    expect(page.titleHits.map((hit) => hit.groupId)).toEqual(['sub', 'plain'])
    expect(host.listSessions).not.toHaveBeenCalled()
    expect(host.titleSnapshots).not.toHaveBeenCalled()
    expect(host.labelOf).not.toHaveBeenCalled()
  })

  it('单趟缓存快路径：标题按归档集顺序 join，不跟缓存读的顺序', async () => {
    const { deps } = createFakeDeps({
      archivedIds: ['b', 'a'],
      cachedRows: {
        status: 'ready',
        rows: [
          { sessionId: 'a', projectDir: '--p--', subagent: false, title: '缓存序在前：附件 A' },
          { sessionId: 'b', projectDir: '--p--', subagent: false, title: '归档序在前：附件 B' },
        ],
      },
      logs: { a: logOf([]), b: logOf([]) },
    })
    const page = await runArchiveSearch(deps, request())
    expect(page.titleHits.map((hit) => hit.groupId)).toEqual(['b', 'a'])
  })

  it('单趟缓存快路径：缓存缺的归档 id（ghost）也占一格，续页规模不被它折断', async () => {
    const ids = Array.from({ length: SEARCH_ARCHIVE_PAGE_SESSIONS + 1 }, (_, index) => `s${String(index)}`)
    const logs: Record<string, CorpusLogRead> = {}
    for (const id of ids) logs[id] = logOf([])
    const { deps } = createFakeDeps({
      archivedIds: [...ids, 'ghost'],
      cachedRows: {
        status: 'ready',
        rows: ids.map((id) => ({ sessionId: id, projectDir: '--p--', subagent: false, title: '' })),
      },
      logs,
    })
    const first = await runArchiveSearch(deps, request())
    expect(first.total).toBe(ids.length + 1)
    expect(first.cursor).not.toBe(null)
    // ghost 仍是归档集成员，第二页按读不出记 skipped。
    const second = await runArchiveSearch(deps, request({ cursor: first.cursor ?? undefined }))
    expect(second.incomplete).toBeUndefined()
    expect(second.total).toBe(ids.length + 1)
    expect(second.skipped).toEqual([{ rowId: 'ghost', groupId: 'ghost', reason: 'unreadable' }])
  })

  it('ghost（归档集有、语料已无）仍算语料一员：total 认归档集规模，续页不被规模差折断', async () => {
    const ids = Array.from({ length: SEARCH_ARCHIVE_PAGE_SESSIONS + 1 }, (_, index) => `s${String(index)}`)
    const logs: Record<string, CorpusLogRead> = {}
    for (const id of ids) logs[id] = logOf([])
    const { deps } = worldOf({
      archived: [...ids, 'ghost'],
      corpus: ids.map((id) => identity(id)),
      titles: {},
      logs,
    })
    const first = await runArchiveSearch(deps, request())
    expect(first.total).toBe(ids.length + 1)
    expect(first.cursor).not.toBe(null)
    // 第二页的归档集与首页一致，ghost 按读不出记 skipped。
    const second = await runArchiveSearch(deps, request({ cursor: first.cursor ?? undefined }))
    expect(second.incomplete).toBeUndefined()
    expect(second.total).toBe(ids.length + 1)
    expect(second.skipped).toEqual([{ rowId: 'ghost', groupId: 'ghost', reason: 'unreadable' }])
    expect(second.cursor).toBe(null)
  })

  it.each(['减少', '等量替换', '换序'])('归档集%s后停止续页，不重读标题或正文', async (change) => {
    const ids = Array.from({ length: SEARCH_ARCHIVE_PAGE_SESSIONS + 1 }, (_, index) => `s${String(index)}`)
    const logs: Record<string, CorpusLogRead> = {}
    const titles: Record<string, string> = {}
    for (const id of ids) {
      logs[id] = logOf([])
      titles[id] = id
    }
    const { deps, host } = worldOf({ archived: ids, corpus: ids.map((id) => identity(id)), titles, logs })
    const first = await runArchiveSearch(deps, request())
    expect(first.cursor).not.toBe(null)
    const cacheReads = host.cachedSessionRows.mock.calls.length
    const corpusReads = host.listSessions.mock.calls.length
    const logReads = host.readSession.mock.calls.length
    const changed =
      change === '减少' ? ids.slice(1) : change === '等量替换' ? ['new', ...ids.slice(1)] : [...ids].reverse()
    host.archivedSessionIds.mockResolvedValueOnce(changed)
    const second = await runArchiveSearch(deps, request({ cursor: first.cursor ?? undefined }))
    expect(second.cursor).toBe(null)
    expect(second.scanned).toBe(0)
    expect(second.incomplete).toBe(true)
    expect(second.total).toBe(ids.length)
    expect(second.bodyHits).toEqual([])
    expect(host.readSession.mock.calls.length).toBe(logReads)
    expect(host.cachedSessionRows.mock.calls.length).toBe(cacheReads)
    expect(host.listSessions.mock.calls.length).toBe(corpusReads)
  })
})

describe('runArchivePreview · 归档档', () => {
  it('命中窗口来自宿主事件流', async () => {
    const { deps } = worldOf({
      archived: ['s1'],
      corpus: [identity('s1')],
      titles: {},
      logs: { s1: logOf([userEvent('前一句', 1), assistantEvent('这里提到附件', 2), userEvent('后一句', 3)]) },
    })
    const preview = await runArchivePreview(deps, previewRequest({ messageIndex: 1 }))
    expect(preview.rowId).toBe('s1')
    expect(preview.messages.map((message) => message.isHit)).toEqual([false, true, false])
    expect(preview.hitCount).toBe(1)
  })

  it('归档预览窗口包含用户 command/run 提问命令', async () => {
    const { deps } = worldOf({
      archived: ['s1'],
      corpus: [identity('s1')],
      titles: {},
      logs: {
        s1: logOf([
          userEvent('前一句', 1),
          commandRunEvent('goal', ' 归档里的目标附件', 2),
          assistantEvent('后一句', 3),
        ]),
      },
    })
    const preview = await runArchivePreview(deps, previewRequest({ query: '归档里的目标附件', messageIndex: 1 }))
    expect(preview.messages.map((message) => message.text)).toEqual(['前一句', '/goal 归档里的目标附件', '后一句'])
    expect(preview.messages[1]?.isHit).toBe(true)
    expect(preview.hitCount).toBe(1)
  })

  it('不在归档集里的会话回 not-found（ADR-0061 边界：不新增可读任意会话正文的通道）', async () => {
    const { deps } = worldOf({
      archived: [],
      corpus: [identity('s1')],
      titles: {},
      logs: { s1: logOf([userEvent('这里提到附件')]) },
    })
    const failure = await failureOf(runArchivePreview(deps, previewRequest()))
    expect(failure.code).toBe('sessiondelete/not-found')
  })

  it('预览正文超字符预算回 io（不截断后假装完整）', async () => {
    const giant = 'x'.repeat(SEARCH_MAX_TEXT_CHARS + 1)
    const { deps } = worldOf({
      archived: ['s1'],
      corpus: [identity('s1')],
      titles: {},
      logs: { s1: logOf([userEvent(giant)]) },
    })
    const failure = await failureOf(runArchivePreview(deps, previewRequest({ messageIndex: 0 })))
    expect(failure.code).toBe('sessiondelete/io')
  })

  it('归档状态读失败回 io，不折成 not-found', async () => {
    const { deps, host } = worldOf({
      archived: ['s1'],
      corpus: [identity('s1')],
      titles: {},
      logs: { s1: logOf([userEvent('附件')]) },
    })
    host.isArchived.mockRejectedValue(new Error('归档服务挂了'))
    const failure = await failureOf(runArchivePreview(deps, previewRequest()))
    expect(failure.code).toBe('sessiondelete/io')
  })
})
