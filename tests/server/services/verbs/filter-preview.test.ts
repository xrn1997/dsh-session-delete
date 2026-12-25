/**
 * 按条件筛选预览（`src/server/services/verbs/filter-preview.ts`）：前缀解析、无条件拒否、组合筛选（前缀 / 标题 / 项目 / 时间 / 体积 / 未归属 / 已归档）、
 * 子代理 label 匹配、`corpus-missing`、`cache-missing` 旧宿主回退与 100 条预览截断。
 */
import { describe, expect, it } from 'vitest'
import { hasUsableIdPrefix, parseIdPrefixes } from '../../../../src/shared/id-prefix.js'
import {
  FILTER_PREVIEW_LIMIT,
  filterBodyOf,
  runFilterPreview,
} from '../../../../src/server/services/verbs/filter-preview.js'
import { createFakeDeps } from '../../../support/fake-deps.js'
import { FILTER_DELETE_CHUNK_SIZE } from '../../../../src/shared/apply-actions.js'

describe('parseIdPrefixes 与 filterBodyOf', () => {
  it('按逗号 / 中文逗号 / 换行切分前缀，剥离末尾星号并去空去重保序', () => {
    expect(parseIdPrefixes(undefined)).toEqual([])
    expect(parseIdPrefixes(' mnemon-* , , mnemon-run-v1-*，\nother-*\r\nmnemon-* ')).toEqual([
      'mnemon-',
      'mnemon-run-v1-',
      'other-',
    ])
    // 客户端按钮的可用判据与它同源：只有星号/空白不算有效前缀。
    expect(hasUsableIdPrefix(' mnemon-* ')).toBe(true)
    expect(hasUsableIdPrefix('*** , \n')).toBe(false)
    expect(hasUsableIdPrefix(undefined)).toBe(false)
  })

  it('全部条件均空时回 400；任一条件在场均归一交回', () => {
    expect(() =>
      filterBodyOf({
        idPrefix: '*** , ',
        titleQuery: '   ',
        unownedOnly: false,
        archivedOnly: false,
      }),
    ).toThrow(/至少设置一个筛选条件/)

    expect(
      filterBodyOf({
        idPrefix: 'mnemon-*',
        titleQuery: '  Task  ',
        unownedOnly: true,
        archivedOnly: undefined,
      }),
    ).toEqual({
      prefixes: ['mnemon-'],
      titleQuery: 'task',
      unownedOnly: true,
      archivedOnly: false,
    })
  })
})

describe('runFilterPreview', () => {
  it('前缀按两代 id 写法归一匹配：`mnemon-` 也命中 `session-mnemon-…`', async () => {
    const made = createFakeDeps({
      cachedRows: {
        status: 'ready',
        rows: [
          { sessionId: 'session-mnemon-4', projectDir: '--A--', subagent: false, title: '甲' },
          { sessionId: 'mnemon-5', projectDir: '--A--', subagent: false, title: '乙' },
          { sessionId: 'other-1', projectDir: '--A--', subagent: false, title: '丙' },
        ],
      },
    })
    const preview = await runFilterPreview(made.deps, {
      prefixes: ['mnemon-'],
      unownedOnly: false,
      archivedOnly: false,
    })
    if (!preview.available) throw new Error('语料应当可见')
    expect(preview.sessionIds).toEqual(['session-mnemon-4', 'mnemon-5'])
  })

  it('缓存行标题为空时只对冷行补读标题，不把空标题当成未命中', async () => {
    const made = createFakeDeps({
      cachedRows: {
        status: 'ready',
        rows: [
          { sessionId: 'mnemon-1', projectDir: '--A--', subagent: false, title: '', cold: true },
          { sessionId: 'mnemon-2', projectDir: '--A--', subagent: false, title: '无关会话' },
        ],
      },
      titles: { 'mnemon-1': '记忆任务' },
    })
    const preview = await runFilterPreview(made.deps, {
      prefixes: ['mnemon-'],
      titleQuery: '记忆',
      unownedOnly: false,
      archivedOnly: false,
    })
    if (!preview.available) throw new Error('语料应当可见')
    expect(preview.sessionIds).toEqual(['mnemon-1'])
    expect(made.host.titleSnapshots).toHaveBeenCalledTimes(1)
    expect(made.host.titleSnapshots).toHaveBeenCalledWith(['mnemon-1'])
  })

  it('补暖面在场：冷行先补暖再匹配，不整表回退（暖行一次都不付钱）', async () => {
    const made = createFakeDeps({
      cachedRows: {
        status: 'ready',
        rows: [
          { sessionId: 'mnemon-1', projectDir: '--A--', subagent: false, title: '', cold: true },
          { sessionId: 'mnemon-2', projectDir: '--A--', subagent: false, title: '无关会话' },
        ],
      },
      coldFill: () => ({ status: 'filled', title: '记忆任务' }),
    })
    const preview = await runFilterPreview(made.deps, {
      prefixes: [],
      titleQuery: '记忆',
      unownedOnly: false,
      archivedOnly: false,
    })
    if (!preview.available) throw new Error('语料应当可见')
    expect(preview.sessionIds).toEqual(['mnemon-1'])
    expect(made.host.coldFillProjectionRow.mock.calls.map(([id]) => id)).toEqual(['mnemon-1'])
    expect(made.host.titleSnapshots).not.toHaveBeenCalled()
  })

  it('补暖前先过 ID 前缀：范围外冷行不付 coldFillProjectionRow', async () => {
    const made = createFakeDeps({
      cachedRows: {
        status: 'ready',
        rows: [
          { sessionId: 'mnemon-1', projectDir: '--A--', subagent: false, title: '', cold: true, sizeBytes: 500 },
          { sessionId: 'other-1', projectDir: '--A--', subagent: false, title: '', cold: true, sizeBytes: 700 },
        ],
      },
      coldFill: () => ({ status: 'filled', title: '记忆任务' }),
    })
    const preview = await runFilterPreview(made.deps, {
      prefixes: ['mnemon-'],
      titleQuery: '记忆',
      unownedOnly: false,
      archivedOnly: false,
    })
    if (!preview.available) throw new Error('语料应当可见')
    expect(preview.sessionIds).toEqual(['mnemon-1'])
    expect(made.host.coldFillProjectionRow.mock.calls.map(([id]) => id)).toEqual(['mnemon-1'])
    // 聚合读数与旧实现（先补暖全部冷行再过滤）逐字一致：收窄只省宿主读，不改匹配与合计。
    expect(preview).toMatchObject({
      totalSessions: 1,
      totalBytes: 500,
      missingSizeCount: 0,
      groups: [{ projectDir: '--A--', count: 1, bytes: 500 }],
    })
  })

  it('补暖前先过来源范围：非归档冷行不付 coldFillProjectionRow', async () => {
    const made = createFakeDeps({
      archivedIds: ['archived-1'],
      cachedRows: {
        status: 'ready',
        rows: [
          { sessionId: 'archived-1', projectDir: '--A--', subagent: false, title: '', cold: true, sizeBytes: 300 },
          { sessionId: 'live-1', projectDir: '--A--', subagent: false, title: '', cold: true, sizeBytes: 400 },
        ],
      },
      coldFill: () => ({ status: 'filled', title: '记忆任务' }),
    })
    const preview = await runFilterPreview(made.deps, {
      prefixes: [],
      titleQuery: '记忆',
      unownedOnly: false,
      archivedOnly: true,
    })
    if (!preview.available) throw new Error('语料应当可见')
    expect(preview.sessionIds).toEqual(['archived-1'])
    expect(made.host.coldFillProjectionRow.mock.calls.map(([id]) => id)).toEqual(['archived-1'])
    expect(preview).toMatchObject({
      totalSessions: 1,
      totalBytes: 300,
      missingSizeCount: 0,
      archivedCount: 1,
      groups: [{ projectDir: '--A--', count: 1, bytes: 300 }],
    })
  })

  it('补暖失败且回退标题为空时，不把 predecessor 标题抹成未命名', async () => {
    const made = createFakeDeps({
      cachedRows: {
        status: 'ready',
        rows: [{ sessionId: 'mnemon-1', projectDir: '--A--', subagent: false, title: '前代标题', cold: true }],
      },
      coldFill: () => ({ status: 'failed' }),
      titles: {},
    })
    const preview = await runFilterPreview(made.deps, {
      prefixes: [],
      titleQuery: '前代',
      unownedOnly: false,
      archivedOnly: false,
    })
    if (!preview.available) throw new Error('语料应当可见')
    expect(preview.sessionIds).toEqual(['mnemon-1'])
  })

  it('旧宿主没有补暖面 ⇒ 整批回退今日的 projectSessionRows（标题与 label 都补）', async () => {
    const made = createFakeDeps({
      cachedRows: {
        status: 'ready',
        rows: [{ sessionId: 'mnemon-1', projectDir: '--A--', subagent: true, title: '', cold: true }],
      },
      coldFill: () => ({ status: 'unavailable' }),
      label: 'Mnemon 记忆任务',
    })
    const preview = await runFilterPreview(made.deps, {
      prefixes: [],
      titleQuery: '记忆',
      unownedOnly: false,
      archivedOnly: false,
    })
    if (!preview.available) throw new Error('语料应当可见')
    expect(preview.sessionIds).toEqual(['mnemon-1'])
    expect(made.host.coldFillProjectionRow).toHaveBeenCalledTimes(1)
  })

  it('单趟缓存快路径：按前缀 / 标题（含子代理 label）/ 来源范围过滤并汇总分布', async () => {
    const made = createFakeDeps({
      archivedIds: ['mnemon-1', 'mnemon-2', 'normal-1'],
      ownedIds: ['mnemon-2', 'normal-1'],
      cachedRows: {
        status: 'ready',
        rows: [
          {
            sessionId: 'mnemon-1',
            projectDir: '--A--',
            subagent: true,
            createdAt: 100,
            title: '后台日志',
            label: 'Mnemon 记忆任务',
            lastPromptAt: 200,
            sizeBytes: 500,
          },
          {
            sessionId: 'mnemon-2',
            projectDir: '--A--',
            subagent: false,
            createdAt: 90,
            title: '工作区内的记忆',
            sizeBytes: 300,
          },
          {
            sessionId: 'mnemon-3',
            projectDir: '--B--',
            subagent: false,
            createdAt: 80,
            title: '未归档记忆任务',
          },
          {
            sessionId: 'normal-1',
            projectDir: '--B--',
            subagent: false,
            createdAt: 70,
            title: '正常会话',
            sizeBytes: 100,
          },
        ],
      },
    })

    const unownedMnemon = await runFilterPreview(made.deps, {
      prefixes: ['mnemon-'],
      titleQuery: '记忆',
      unownedOnly: true,
      archivedOnly: false,
    })
    expect(unownedMnemon).toEqual({
      moveScope: { kind: 'selection', followers: [] },
      available: true,
      sessionIds: ['mnemon-1', 'mnemon-3'],
      totalSessions: 2,
      totalBytes: 500,
      missingSizeCount: 1,
      archivedCount: 1,
      unownedCount: 2,
      subagentCount: 1,
      groups: [
        { projectDir: '--A--', count: 1, bytes: 500 },
        { projectDir: '--B--', count: 1, bytes: 0 },
      ],
      preview: [
        {
          sessionId: 'mnemon-1',
          projectDir: '--A--',
          title: '后台日志',
          label: 'Mnemon 记忆任务',
          updatedAt: 200,
          updatedAtSource: 'prompt',
          sizeBytes: 500,
          archived: true,
          owned: false,
          subagent: true,
        },
        {
          sessionId: 'mnemon-3',
          projectDir: '--B--',
          title: '未归档记忆任务',
          updatedAt: 80,
          updatedAtSource: 'created',
          archived: false,
          owned: false,
          subagent: false,
        },
      ],
    })
    expect(made.host.listSessions).not.toHaveBeenCalled()
    expect(made.host.titleSnapshots).not.toHaveBeenCalled()
    expect(made.host.labelOf).not.toHaveBeenCalled()

    // 关闭未归属限制 + 只看已归档：命中 mnemon-1 与 mnemon-2（含工作区会话）。
    const archivedAll = await runFilterPreview(made.deps, {
      prefixes: ['mnemon-'],
      unownedOnly: false,
      archivedOnly: true,
    })
    expect(archivedAll).toMatchObject({
      available: true,
      sessionIds: ['mnemon-1', 'mnemon-2'],
      totalSessions: 2,
      unownedCount: 1,
      archivedCount: 2,
    })
  })

  it('语料不可见返回 { available: false }', async () => {
    const made = createFakeDeps({ corpus: undefined })
    await expect(
      runFilterPreview(made.deps, {
        prefixes: ['mnemon-'],
        unownedOnly: false,
        archivedOnly: false,
      }),
    ).resolves.toEqual({ available: false })
  })

  it('工作区归属沿 subagent 父链回溯：已归账父的子代理不被「仅未归属」扫中，标题命中仍标为工作区内', async () => {
    const made = createFakeDeps({
      ownedIds: ['session-parent'],
      cachedRows: {
        status: 'ready',
        rows: [
          { sessionId: 'session-parent', projectDir: '--A--', subagent: false, title: '父会话' },
          {
            sessionId: 'kid',
            projectDir: '--A--',
            subagent: true,
            parentSessionId: 'session-parent',
            title: '子会话标题',
            label: 'Review uncommitted job refactor',
          },
          {
            sessionId: 'orphan',
            projectDir: '--B--',
            subagent: true,
            parentSessionId: 'gone',
            title: '孤儿',
          },
        ],
      },
    })

    const unowned = await runFilterPreview(made.deps, {
      prefixes: [],
      unownedOnly: true,
      archivedOnly: false,
    })
    expect(unowned).toMatchObject({
      available: true,
      sessionIds: ['orphan'],
      unownedCount: 1,
      subagentCount: 1,
    })

    const byTitle = await runFilterPreview(made.deps, {
      prefixes: [],
      titleQuery: 'review',
      unownedOnly: false,
      archivedOnly: false,
    })
    expect(byTitle).toMatchObject({
      available: true,
      sessionIds: ['kid'],
      unownedCount: 0,
      preview: [
        {
          sessionId: 'kid',
          owned: true,
          subagent: true,
          label: 'Review uncommitted job refactor',
        },
      ],
    })
  })

  it('截断全选先按已选祖先折叠重复后代再分块，跨块或子先父后均归入父所在块的确认范围', async () => {
    const child = 's-child'
    const rows = [
      { sessionId: child, projectDir: '--p--', subagent: true, title: '子任务' },
      ...Array.from({ length: FILTER_DELETE_CHUNK_SIZE + 1 }, (_, i) => ({
        sessionId: `s-${i}`,
        projectDir: '--p--',
        subagent: false,
        title: '任务',
      })),
    ]
    const parent = `s-${FILTER_DELETE_CHUNK_SIZE}`
    const made = createFakeDeps({
      cachedRows: { status: 'ready', rows },
      members: { [parent]: [{ sessionId: `session-${child}`, projectDir: '--p--' }] },
      ownedIds: [child],
    })
    const result = await runFilterPreview(made.deps, { prefixes: ['s-'], unownedOnly: false, archivedOnly: false })
    expect(result).toMatchObject({
      available: true,
      totalSessions: rows.length,
      moveScope: {
        kind: 'all',
        total: rows.length,
        owned: 1,
        chunks: [
          {
            ids: Array.from({ length: FILTER_DELETE_CHUNK_SIZE - 1 }, (_, i) => `s-${i}`),
            guard: { extraIds: [], ownedIds: [] },
          },
          {
            ids: [`s-${FILTER_DELETE_CHUNK_SIZE - 1}`, parent],
            guard: { extraIds: [child], ownedIds: [child] },
          },
        ],
      },
    })
  })

  it('超出预览条数上限只截断 preview 样本，sessionIds / totalSessions / groups 仍覆盖全量', async () => {
    const rows = Array.from({ length: FILTER_PREVIEW_LIMIT + 25 }, (_, i) => ({
      sessionId: `mnemon-${i}`,
      projectDir: i % 2 === 0 ? '--A--' : '--B--',
      subagent: false,
      title: `任务 ${i}`,
      sizeBytes: 10,
    }))
    const made = createFakeDeps({
      cachedRows: { status: 'ready', rows },
      members: {
        'mnemon-0': [{ sessionId: 'session-external', projectDir: '--p--' }],
        'mnemon-1': [{ sessionId: 'session-external', projectDir: '--p--' }],
      },
      ownedIds: ['session-external'],
    })
    const wire = await runFilterPreview(made.deps, {
      prefixes: ['mnemon-'],
      unownedOnly: true,
      archivedOnly: false,
    })
    expect(wire.available).toBe(true)
    if (!wire.available) return
    expect(wire.totalSessions).toBe(FILTER_PREVIEW_LIMIT + 25)
    expect(wire.moveScope).toEqual({
      kind: 'all',
      total: FILTER_PREVIEW_LIMIT + 26,
      owned: 1,
      chunks: [
        {
          ids: rows.map((row) => row.sessionId),
          guard: { extraIds: ['session-external'], ownedIds: ['session-external'] },
        },
      ],
    })
    expect(wire.sessionIds).toHaveLength(FILTER_PREVIEW_LIMIT + 25)
    expect(wire.preview).toHaveLength(FILTER_PREVIEW_LIMIT)
    expect(wire.totalBytes).toBe((FILTER_PREVIEW_LIMIT + 25) * 10)
    // --A-- 63 条，--B-- 62 条：按 count 降序排。
    expect(wire.groups).toEqual([
      { projectDir: '--A--', count: 63, bytes: 630 },
      { projectDir: '--B--', count: 62, bytes: 620 },
    ])
  })

  it('新筛选维度：项目路径/转义名、闲置天数、活动日期范围与日志体积下限', async () => {
    const DAY = 86_400_000
    const NOW = Date.UTC(2026, 11, 25, 12, 0, 0)
    const made = createFakeDeps({
      cachedRows: {
        status: 'ready',
        rows: [
          {
            sessionId: 'old-big',
            projectDir: '--D-develop-GitHub-~6211~7684~9879~76EE--',
            subagent: false,
            title: '旧大日志',
            lastPromptAt: NOW - 40 * DAY,
            sizeBytes: 30 * 1024 * 1024,
          },
          {
            sessionId: 'old-small',
            projectDir: '--D-develop-GitHub-~6211~7684~9879~76EE--',
            subagent: false,
            title: '旧小日志',
            lastPromptAt: NOW - 40 * DAY,
            sizeBytes: 1024,
          },
          {
            sessionId: 'new-big',
            projectDir: '--D-develop-GitHub-~6211~7684~9879~76EE--',
            subagent: false,
            title: '新大日志',
            lastPromptAt: NOW - 5 * DAY,
            sizeBytes: 30 * 1024 * 1024,
          },
          {
            sessionId: 'no-metrics',
            projectDir: '--D-develop-GitHub-~6211~7684~9879~76EE--',
            subagent: false,
            title: '缺失时间与大小',
          },
          {
            sessionId: 'other-project',
            projectDir: '--home-user-other--',
            subagent: false,
            title: '其他项目',
            lastPromptAt: NOW - 40 * DAY,
            sizeBytes: 30 * 1024 * 1024,
          },
        ],
      },
    })

    // 1. 项目（还原中文名 + 直接粘贴带尾随分隔符的 Windows 路径都能命中）+ 闲置天数 + 最小体积
    const byProjectAndMetrics = await runFilterPreview(
      made.deps,
      filterBodyOf({
        projectQuery: 'D:\\develop\\GitHub\\我的项目\\',
        idleDays: 30,
        minBytes: 20 * 1024 * 1024,
      }),
      () => NOW,
    )
    expect(byProjectAndMetrics.available).toBe(true)
    if (!byProjectAndMetrics.available) return
    expect(byProjectAndMetrics.sessionIds).toEqual(['old-big'])

    // 2. 活动日期范围（缺时间读数不命中）
    const byDateRange = await runFilterPreview(
      made.deps,
      filterBodyOf({
        activityAfter: NOW - 10 * DAY,
        activityBefore: NOW,
      }),
      () => NOW,
    )
    expect(byDateRange.available).toBe(true)
    if (!byDateRange.available) return
    expect(byDateRange.sessionIds).toEqual(['new-big'])

    // 3. 开始时间晚于结束时间回 400
    expect(() =>
      filterBodyOf({
        activityAfter: NOW,
        activityBefore: NOW - 1000,
      }),
    ).toThrow(/开始时间不能晚于结束时间/)
  })

  it('时间与体积筛选在补暖前先收窄冷行，不给范围外冷行付 coldFillProjectionRow', async () => {
    const DAY = 86_400_000
    const NOW = Date.UTC(2026, 11, 25, 12, 0, 0)
    const made = createFakeDeps({
      cachedRows: {
        status: 'ready',
        rows: [
          {
            sessionId: 'hit-cold',
            projectDir: '--app--',
            subagent: false,
            title: '',
            cold: true,
            lastPromptAt: NOW - 50 * DAY,
            sizeBytes: 5 * 1024 * 1024,
          },
          {
            sessionId: 'recent-cold',
            projectDir: '--app--',
            subagent: false,
            title: '',
            cold: true,
            lastPromptAt: NOW - 2 * DAY,
            sizeBytes: 5 * 1024 * 1024,
          },
          {
            sessionId: 'small-cold',
            projectDir: '--app--',
            subagent: false,
            title: '',
            cold: true,
            lastPromptAt: NOW - 50 * DAY,
            sizeBytes: 100,
          },
        ],
      },
      coldFill: () => ({ status: 'filled', title: '排障记录' }),
    })
    const wire = await runFilterPreview(
      made.deps,
      filterBodyOf({
        titleQuery: '排障',
        projectQuery: 'app',
        idleDays: 30,
        minBytes: 1024 * 1024,
      }),
      () => NOW,
    )
    expect(wire.available).toBe(true)
    if (!wire.available) return
    expect(wire.sessionIds).toEqual(['hit-cold'])
    expect(made.host.coldFillProjectionRow.mock.calls.map(([id]) => id)).toEqual(['hit-cold'])
  })

  it('旧宿主 cache-missing 回退路径同样支持项目、闲置天数与体积筛选', async () => {
    const DAY = 86_400_000
    const NOW = Date.UTC(2026, 11, 25, 12, 0, 0)
    const made = createFakeDeps({
      corpus: [
        { sessionId: 's-hit', projectDir: '--proj-a--', subagent: false, createdAt: NOW - 60 * DAY },
        { sessionId: 's-small', projectDir: '--proj-a--', subagent: false, createdAt: NOW - 60 * DAY },
        { sessionId: 's-other', projectDir: '--proj-b--', subagent: false, createdAt: NOW - 60 * DAY },
      ],
      sizes: { 's-hit': 10_000, 's-small': 100, 's-other': 10_000 },
    })
    const wire = await runFilterPreview(
      made.deps,
      filterBodyOf({ projectQuery: 'proj-a', idleDays: 30, minBytes: 5000 }),
      () => NOW,
    )
    expect(wire.available).toBe(true)
    if (!wire.available) return
    expect(wire.sessionIds).toEqual(['s-hit'])
  })

  it('冷行缺 lastPromptAt 时先查 sessionActivity 补齐，仍未知的不拿 createdAt 冒充闲置', async () => {
    const DAY = 86_400_000
    const NOW = Date.UTC(2026, 11, 25, 12, 0, 0)
    const made = createFakeDeps({
      cachedRows: {
        status: 'ready',
        rows: [
          {
            sessionId: 'cold-active-recently',
            projectDir: '--app--',
            subagent: false,
            title: '',
            cold: true,
            createdAt: NOW - 60 * DAY,
          },
          {
            sessionId: 'cold-truly-idle',
            projectDir: '--app--',
            subagent: false,
            title: '',
            cold: true,
            createdAt: NOW - 60 * DAY,
          },
          {
            sessionId: 'cold-activity-unknown',
            projectDir: '--app--',
            subagent: false,
            title: '',
            cold: true,
            createdAt: NOW - 60 * DAY,
          },
        ],
      },
      activity: {
        'cold-active-recently': NOW - 1 * DAY,
        'cold-truly-idle': NOW - 45 * DAY,
      },
    })
    const wire = await runFilterPreview(made.deps, filterBodyOf({ idleDays: 30 }), () => NOW)
    expect(wire.available).toBe(true)
    if (!wire.available) return
    expect(wire.sessionIds).toEqual(['cold-truly-idle'])
    expect(made.host.sessionActivity).toHaveBeenCalledTimes(1)
  })
})
