// 主 subject：`src/server/routes/read-models.ts`。文件按主 subject 落位（目录与 `src/` 严格 1:1 镜像）。
/**
 * 窗口补读（`POST /row-titles`）：只对调用方点名的那几行开日志补暖，回它们折出来的标题 / label。
 *
 * 钉三件事：空标题不落行（客户端按「没回 = 还没补上」处理）、旧宿主 `available:false`（不是空表）、
 * 请求面有上限与语义拒否（空集 / 超上限都回 400，不静默截断）。
 */
import { describe, expect, it } from 'vitest'
import { readRowTitles, rowTitlesBodyOf } from '../../../src/server/routes/read-models.js'
import { ROW_TITLES_MAX_IDS } from '../../../src/shared/wire.js'
import { createFakeDeps } from '../../support/fake-deps.js'

describe('rowTitlesBodyOf（请求面）', () => {
  it('去重去空、保序；空集回 400', () => {
    expect(rowTitlesBodyOf({ ids: ['b', 'a', 'b', '  ', ''] })).toEqual(['b', 'a'])
    expect(() => rowTitlesBodyOf({ ids: [] })).toThrow(/至少一个会话 id/)
  })

  it(`超过 ${ROW_TITLES_MAX_IDS} 个 id 回 400（不静默截断）`, () => {
    const ids = Array.from({ length: ROW_TITLES_MAX_IDS + 1 }, (_, i) => `s${i}`)
    expect(() => rowTitlesBodyOf({ ids })).toThrow(/最多/)
    expect(rowTitlesBodyOf({ ids: ids.slice(0, ROW_TITLES_MAX_IDS) })).toHaveLength(ROW_TITLES_MAX_IDS)
  })
})

describe('readRowTitles', () => {
  it('只回非空标题 / 有 label 的行；失败 id 不进 rows（客户端保持未命名）', async () => {
    const made = createFakeDeps({
      coldFill: (id) => {
        if (id === 'a') return { status: 'filled', title: '甲' }
        if (id === 'kid') return { status: 'filled', title: '', label: '子任务名' }
        if (id === 'b') return { status: 'filled', title: '' }
        return { status: 'failed' }
      },
    })
    await expect(readRowTitles(made.deps, ['a', 'b', 'kid', 'gone'])).resolves.toEqual({
      available: true,
      rows: [
        { sessionId: 'a', title: '甲' },
        { sessionId: 'kid', title: '', label: '子任务名' },
      ],
    })
    expect(made.host.coldFillProjectionRow.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'kid', 'gone'])
  })

  it('旧宿主没有这一面 ⇒ available:false（不拿空表冒充「都没有标题」）', async () => {
    const made = createFakeDeps({ coldFill: () => ({ status: 'unavailable' }) })
    await expect(readRowTitles(made.deps, ['a'])).resolves.toEqual({ available: false })
  })
})
