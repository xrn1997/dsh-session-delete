/**
 * Node 半行为级集成：两档检索从 exact Fetch 路由入口发起，语料是真临时 `$DSH_HOME` 里的 zstd 日志
 * （回收站档）与宿主事件流替身（归档档）。
 *
 * 这里只钉路由到检索编排的完整闭环：字段闸 → 段名选语料 → 日志读取 / worker 回落 → 命中出线。
 * 扫描预算、游标续页与跳过计数仍归 `tests/server/services/verbs/search-*.test.ts`。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { ROUTES } from '../../../src/shared/routes.js'
import type { SearchPageWire } from '../../../src/shared/wire.js'
import { pick } from '../../support/fixture.js'
import { createWorld, okValue, type IntegrationWorld } from './support/api.js'
import { PROJECT_DIR, TITLE, WORKSPACE_ID, seedSession } from './support/world.js'

const worlds: IntegrationWorld[] = []
afterEach(async () => {
  for (const world of worlds.splice(0).reverse()) await world.cleanup()
})

async function world(over: Parameters<typeof createWorld>[0] = {}): Promise<IntegrationWorld> {
  const made = await createWorld(over)
  worlds.push(made)
  return made
}

async function search(w: IntegrationWorld, path: string, query: string): Promise<SearchPageWire> {
  return okValue(await w.request(path, { method: 'POST', body: { query } })) as SearchPageWire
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
