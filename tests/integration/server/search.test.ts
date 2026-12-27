/**
 * Node 半行为级集成：两档检索从 exact Fetch 路由入口发起，语料是真临时 `$DSH_HOME` 里的 zstd 日志
 * （回收站档）与宿主事件流替身（归档档）。
 *
 * 这里只钉路由到检索编排的完整闭环：字段闸 → 段名选语料 → 日志读取 / worker 回落 → 命中出线。
 * 扫描预算与跳过计数仍归 `tests/server/services/verbs/search-*.test.ts`。
 */
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SEARCH_PAGE_HITS } from '../../../src/server/services/verbs/search.js'
import { ROUTES } from '../../../src/shared/routes.js'
import type { SearchPageWire } from '../../../src/shared/wire.js'
import { must, pick } from '../../support/fixture.js'
import { createWorld, okValue, type IntegrationWorld } from './support/api.js'
import { PROJECT_DIR, TITLE, WORKSPACE_ID, seedSession, seedTrashDir, zstdFrame } from './support/world.js'

const worlds: IntegrationWorld[] = []
afterEach(async () => {
  for (const world of worlds.splice(0).reverse()) await world.cleanup()
})

async function world(over: Parameters<typeof createWorld>[0] = {}): Promise<IntegrationWorld> {
  const made = await createWorld(over)
  worlds.push(made)
  return made
}

async function search(w: IntegrationWorld, path: string, query: string, cursor?: string): Promise<SearchPageWire> {
  return okValue(await w.request(path, { method: 'POST', body: { query, cursor } })) as SearchPageWire
}

describe('集成 · 检索从路由入口走完真盘闭环', () => {
  it('回收站档：移入回收站后，/search 从真 zstd 日志里命中正文', async () => {
    const w = await world({
      host: {
        projectDirOf: () => PROJECT_DIR,
        workspaceOf: () => WORKSPACE_ID,
        title: TITLE,
      },
    })
    await seedSession(w.home, {
      sessionId: 'session-a',
      projectDir: PROJECT_DIR,
      workspaceId: WORKSPACE_ID,
      text: '这条会话提到了附件清理边界',
    })
    await w.apply('delete', ['session-a'])

    const page = await search(w, ROUTES.search.path, '附件')
    expect(page.bodyHits).toHaveLength(1)
    expect(pick(page.bodyHits, 0).groupId).toBeTruthy()
    expect(pick(page.bodyHits, 0).snippet).toContain('附件')
    expect(page.skipped).toEqual([])
  })

  it('删去尾行再插入首行，游标行和总数不变也要中止续页，重新检索才命中新行', async () => {
    const w = await world({ host: { corpus: [] } })
    const text = '附件'
    const first = await seedTrashDir(w.home, { sessionId: 'session-first', text }, 3000)
    await seedTrashDir(w.home, { sessionId: 'session-anchor' }, 2000)
    const tail = await seedTrashDir(w.home, { sessionId: 'session-tail' }, 1000)
    const more = Array.from({ length: SEARCH_PAGE_HITS - 1 }, (_, i) =>
      JSON.stringify({
        type: 'user/message',
        seq: i + 1,
        time: i + 3,
        surfaceOp: 'append',
        data: { id: `next-${i}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
      }),
    )
    await appendFile(join(first.dir, 'session.v4.jsonl.zstd'), zstdFrame(more))
    await w.list()
    const page = await search(w, ROUTES.search.path, text)
    expect(page.bodyHits).toHaveLength(SEARCH_PAGE_HITS)
    expect(page.scanned).toBe(1)
    const cursor = must(page.cursor, '检索续页游标')
    const stable = await search(w, ROUTES.search.path, text, cursor)
    expect(stable.incomplete).toBeUndefined()
    expect(stable.scanned).toBe(3)
    expect(await w.apply('purge', [tail.entryId])).toMatchObject([{ ok: true }])
    const added = await seedTrashDir(w.home, { sessionId: 'session-new', text }, 4000)
    expect(await w.list()).toHaveLength(page.total)
    const stale = await search(w, ROUTES.search.path, text, cursor)
    expect(stale).toMatchObject({ cursor: null, incomplete: true, scanned: 0, total: 3, bodyHits: [] })
    const fresh = await search(w, ROUTES.search.path, text)
    expect(pick(fresh.bodyHits, 0).rowId).toBe(added.entryId)
  })

  it('归档档：/archive-search 只扫归档集，并命中宿主事件流', async () => {
    const w = await world({
      host: {
        archived: (sessionId: string) => sessionId === 'session-s',
        archivedIds: ['session-s'],
        corpus: [{ sessionId: 'session-s', projectDir: PROJECT_DIR, subagent: false, createdAt: 1 }],
        title: TITLE,
        logs: {
          'session-s': {
            session: { createdAt: 1, cwd: '/work/project' },
            events: [
              {
                type: 'user/message',
                time: 2,
                data: { source: { kind: 'user' }, content: [{ type: 'text', text: '归档里也有附件引用' }] },
              },
            ],
          },
        },
      },
    })

    const page = await search(w, ROUTES.archiveSearch.path, '附件')
    expect(page.bodyHits.map((hit) => hit.groupId)).toEqual(['session-s'])
    expect(pick(page.bodyHits, 0).snippet).toContain('附件')
  })

  it('空白检索词在路由边界回 400，而不是 200 + 空结果', async () => {
    const w = await world()
    const response = await w.request(ROUTES.search.path, { method: 'POST', body: { query: '   ' } })
    expect(response.status).toBe(400)
    expect(response.body.ok).toBe(false)
  })
})
