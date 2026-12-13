/**
 * issue #12 回归。事故 2026-12-09（v0.15.0）：归档量数千时打开归档档 / 检索撞 30s 超时，整场扫描退化成
 * 一次同步长块。判据：一页只扫有界条数并交游标续扫（回收站 40、归档 8），不在一趟请求里扫完整场。
 */
import zlib from 'node:zlib'
import { searchBodyOf } from '../../../../src/server/routes/search.js'
import { describe, expect, it } from 'vitest'
import {
  runArchiveSearch,
  runSearch,
  SEARCH_ARCHIVE_PAGE_SESSIONS,
  SEARCH_PAGE_SESSIONS,
} from '../../../../src/server/services/verbs/search.js'
import type { CorpusEvent } from '../../../../src/server/adapters/ports/host-port.js'
import { createFakeDeps } from '../../../support/fake-deps.js'
import { trashEntry } from '../../../support/world.js'

const LOG_NAME = 'session.v4.jsonl.zstd'
const QUERY = '附件'

/** 一条 `回` 条会话的回收站语料；日志读得出、正文不含查询词（让页预算而不是命中上限决定停点）。 */
function trashWorld(total: number) {
  const rows = Array.from({ length: total }, (_, index) => {
    const id = `20260101T000000Z-session-${String(index).padStart(2, '0')}`
    return trashEntry(id, { sessionId: `session-${index}`, title: `标题 ${index}` })
  })
  const log = zlib.zstdCompressSync(
    Buffer.from(
      [
        JSON.stringify({ type: 'session', version: 4, id: 'session-x', createdAt: 1, cwd: '/w' }),
        JSON.stringify({
          type: 'user/message',
          time: 2,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '正文与查询无关' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    ),
  )
  const made = createFakeDeps({
    seed: rows,
    fs: {
      files: () => [LOG_NAME],
      readFile: async () => log,
      statFile: async () => ({ size: 100 }),
    },
  })
  return { deps: made.deps, rows }
}

describe('issue #12 · 检索一趟只扫有界条数', () => {
  // 2026-12-09 · 数千条回收站一趟扫完拖死请求；判据：首页 40 条封顶交游标、续页接着扫。
  it('回收站检索：首页扫满 40 条就交游标，不在一趟里扫完 45 条', async () => {
    const { deps, rows } = trashWorld(SEARCH_PAGE_SESSIONS + 5)
    const first = await runSearch(deps, { query: QUERY, cursor: undefined }, rows)
    expect(first.total).toBe(45)
    expect(first.scanned).toBe(SEARCH_PAGE_SESSIONS)
    expect(first.cursor).not.toBeNull()

    const second = await runSearch(deps, searchBodyOf({ query: QUERY, cursor: first.cursor ?? undefined }), rows)
    // 续页从游标点接着扫：整场已扫满，游标收口。
    expect(second.scanned).toBe(45)
    expect(second.cursor).toBeNull()
  })

  // 2026-12-09 · 归档整本事件流一次扫全场撞 30s 超时（issue #12）；判据：首页 8 条封顶、游标续扫到收口。
  it('归档检索：首页只扫 8 条（整本事件流更贵），游标续扫到 20 条收口', async () => {
    const archived = Array.from({ length: 20 }, (_, index) => `session-archive-${index}`)
    const events: CorpusEvent[] = [
      {
        type: 'user/message',
        time: 2,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '正文与查询无关' }] },
      },
    ]
    const { deps } = createFakeDeps({
      archivedIds: archived,
      corpus: archived.map((sessionId) => ({ sessionId, projectDir: '--p--', subagent: false })),
      logs: Object.fromEntries(archived.map((sessionId) => [sessionId, { session: {}, events }])),
      titles: Object.fromEntries(archived.map((sessionId) => [sessionId, `归档 ${sessionId}`])),
    })

    const first = await runArchiveSearch(deps, { query: QUERY, cursor: undefined })
    expect(first.total).toBe(20)
    expect(first.scanned).toBe(SEARCH_ARCHIVE_PAGE_SESSIONS)
    expect(first.cursor).not.toBeNull()

    const second = await runArchiveSearch(deps, searchBodyOf({ query: QUERY, cursor: first.cursor ?? undefined }))
    expect(second.scanned).toBe(16)
    expect(second.cursor).not.toBeNull()

    const third = await runArchiveSearch(deps, searchBodyOf({ query: QUERY, cursor: second.cursor ?? undefined }))
    expect(third.scanned).toBe(20)
    expect(third.cursor).toBeNull()
  })
})
