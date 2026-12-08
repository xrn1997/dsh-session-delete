/**
 * 按条件筛选预览（`src/verbs/filter-preview.ts`）：前缀解析、无条件拒否、组合筛选（前缀 / 标题 / 未归属 / 已归档）、
 * 子代理 label 匹配、`corpus-missing`、`cache-missing` 旧宿主回退与 100 条预览截断。
 */
import { describe, expect, it } from 'vitest'
import { hasUsableIdPrefix, parseIdPrefixes } from '../src/shared/id-prefix.js'
import {
  FILTER_PREVIEW_LIMIT,
  filterBodyOf,
  runFilterPreview,
} from '../src/verbs/filter-preview.js'
import { createFakeDeps } from './support/fake-deps.js'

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

  it('四维条件全空时回 400；任一条件在场均归一交回', () => {
    expect(() => filterBodyOf({
      idPrefix: '*** , ',
      titleQuery: '   ',
      unownedOnly: false,
      archivedOnly: false,
    })).toThrow(/至少设置一个筛选条件/)

    expect(filterBodyOf({
      idPrefix: 'mnemon-*',
      titleQuery: '  Task  ',
      unownedOnly: true,
      archivedOnly: undefined,
    })).toEqual({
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
      prefixes: [], titleQuery: '记忆', unownedOnly: false, archivedOnly: false,
    })
    if (!preview.available) throw new Error('语料应当可见')
    expect(preview.sessionIds).toEqual(['mnemon-1'])
    expect(made.host.coldFillProjectionRow.mock.calls.map(([id]) => id)).toEqual(['mnemon-1'])
    expect(made.host.titleSnapshots).not.toHaveBeenCalled()
  })

  it('补暖失败的行走一次批量 titleSnapshots，不逐行调宿主', async () => {
    const made = createFakeDeps({
      cachedRows: {
        status: 'ready',
        rows: [
          { sessionId: 'mnemon-1', projectDir: '--A--', subagent: false, title: '', cold: true },
          { sessionId: 'mnemon-2', projectDir: '--A--', subagent: false, title: '', cold: true },
        ],
      },
      coldFill: () => ({ status: 'failed' }),
      titles: { 'mnemon-1': '记忆任务', 'mnemon-2': '另一条记忆' },
    })
    const preview = await runFilterPreview(made.deps, {
      prefixes: [], titleQuery: '记忆', unownedOnly: false, archivedOnly: false,
    })
    if (!preview.available) throw new Error('语料应当可见')
    expect(preview.sessionIds).toEqual(['mnemon-1', 'mnemon-2'])
    // 先走补暖、失败后才回退：两条冷行各被补暖一次（旧实现在这一步是 0 次）。
    expect(made.host.coldFillProjectionRow.mock.calls.map(([id]) => id)).toEqual(['mnemon-1', 'mnemon-2'])
    expect(made.host.titleSnapshots).toHaveBeenCalledTimes(1)
    expect(made.host.titleSnapshots).toHaveBeenCalledWith(['mnemon-1', 'mnemon-2'])
  })

  it('补暖失败的子会话行仍按批面回退补 label：显示名是 label 优先，不能把 label 丢掉', async () => {
    const made = createFakeDeps({
      cachedRows: {
        status: 'ready',
        rows: [{ sessionId: 'kid-1', projectDir: '--A--', subagent: true, title: '', cold: true }],
      },
      coldFill: () => ({ status: 'failed' }),
      label: '记忆子任务',
    })
    const preview = await runFilterPreview(made.deps, {
      prefixes: [], titleQuery: '记忆', unownedOnly: false, archivedOnly: false,
    })
    if (!preview.available) throw new Error('语料应当可见')
    expect(preview.sessionIds).toEqual(['kid-1'])
    expect(preview.preview[0]?.label).toBe('记忆子任务')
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
      prefixes: [], titleQuery: '前代', unownedOnly: false, archivedOnly: false,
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
      prefixes: [], titleQuery: '记忆', unownedOnly: false, archivedOnly: false,
    })
    if (!preview.available) throw new Error('语料应当可见')
    expect(preview.sessionIds).toEqual(['mnemon-1'])
    expect(made.host.coldFillProjectionRow).toHaveBeenCalledTimes(1)
  })

  it('predecessor 回退出标题的冷行仍补暖：有标题不等于有记录', async () => {
    const made = createFakeDeps({
      cachedRows: {
        status: 'ready',
        rows: [{ sessionId: 'mnemon-1', projectDir: '--A--', subagent: false, title: '前代标题', cold: true }],
      },
      coldFill: () => ({ status: 'filled', title: '记忆任务' }),
    })
    const preview = await runFilterPreview(made.deps, {
      prefixes: [], titleQuery: '记忆', unownedOnly: false, archivedOnly: false,
    })
    if (!preview.available) throw new Error('语料应当可见')
    expect(preview.sessionIds).toEqual(['mnemon-1'])
    expect(made.host.coldFillProjectionRow.mock.calls.map(([id]) => id)).toEqual(['mnemon-1'])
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
    await expect(runFilterPreview(made.deps, {
      prefixes: ['mnemon-'],
      unownedOnly: false,
      archivedOnly: false,
    })).resolves.toEqual({ available: false })
  })

  it('cache-missing 旧宿主回退：先按范围前缀预筛，无标题关键字时不读 titleSnapshots/labelOf', async () => {
    const made = createFakeDeps({
      archivedIds: ['mnemon-1'],
      ownedIds: ['normal-1'],
      corpus: [
        { sessionId: 'mnemon-1', projectDir: '--A--', subagent: true, createdAt: 10 },
        { sessionId: 'normal-1', projectDir: '--A--', subagent: false, createdAt: 20 },
      ],
      sizes: { 'mnemon-1': 88, 'normal-1': 99 },
      titles: { 'mnemon-1': '记忆', 'normal-1': '普通' },
      activity: { 'mnemon-1': 50 },
    })

    const noTitle = await runFilterPreview(made.deps, {
      prefixes: ['mnemon-'],
      unownedOnly: true,
      archivedOnly: false,
    })
    expect(noTitle).toMatchObject({
      available: true,
      sessionIds: ['mnemon-1'],
      totalSessions: 1,
      totalBytes: 88,
      // 旧宿主也读一次提问时间：预览的「最后活动」与快路径同口径。
      preview: [{ sessionId: 'mnemon-1', updatedAt: 50, updatedAtSource: 'prompt' }],
    })
    expect(made.host.titleSnapshots).not.toHaveBeenCalled()
    expect(made.host.labelOf).not.toHaveBeenCalled()

    const withTitle = await runFilterPreview(made.deps, {
      prefixes: [],
      titleQuery: '记忆',
      unownedOnly: true,
      archivedOnly: false,
    })
    expect(withTitle).toMatchObject({
      available: true,
      sessionIds: ['mnemon-1'],
      preview: [{ sessionId: 'mnemon-1', updatedAt: 50, updatedAtSource: 'prompt' }],
    })
    expect(made.host.titleSnapshots).toHaveBeenCalledWith(['mnemon-1'])
    expect(made.host.labelOf).toHaveBeenCalledWith('mnemon-1')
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
    })
    const wire = await runFilterPreview(made.deps, {
      prefixes: ['mnemon-'],
      unownedOnly: true,
      archivedOnly: false,
    })
    expect(wire.available).toBe(true)
    if (!wire.available) return
    expect(wire.totalSessions).toBe(FILTER_PREVIEW_LIMIT + 25)
    expect(wire.sessionIds).toHaveLength(FILTER_PREVIEW_LIMIT + 25)
    expect(wire.preview).toHaveLength(FILTER_PREVIEW_LIMIT)
    expect(wire.totalBytes).toBe((FILTER_PREVIEW_LIMIT + 25) * 10)
    // --A-- 63 条，--B-- 62 条：按 count 降序排。
    expect(wire.groups).toEqual([
      { projectDir: '--A--', count: 63, bytes: 630 },
      { projectDir: '--B--', count: 62, bytes: 620 },
    ])
  })
})
