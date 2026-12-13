/**
 * ADR-0070 回归。事故 2026-11-24（v0.10.0）：预裁决把请求根预先塞进全局 seen，同批同时点名父与子时，
 * 子根从父闭包里消失 ⇒ 两条都被判 fresh、重复搬迁/误报 not-found。判据：父闭包含子根及其后代，后到的孩子回幂等 null。
 */
import { describe, expect, it } from 'vitest'
import { applyActions } from '../../../../src/server/services/verbs/batch.js'
import { createFakeDeps } from '../../../support/fake-deps.js'

const NOW = Date.UTC(2026, 8, 30, 13, 5, 0)

describe('ADR-0070 · 父+子同批的闭包与幂等', () => {
  // 2026-11-24 · 同批父+子时子根从父闭包消失 → 双搬 / not-found；判据：父闭包带走子根与后代、子回幂等 null。
  it('同批点名父与子：父闭包带走子根与后代，子回幂等 null，三条目录各只搬一次', async () => {
    const kid = { sessionId: 'session-kid', projectDir: '--p--' }
    const grand = { sessionId: 'session-grand', projectDir: '--p--' }
    const { deps, fs, manifest } = createFakeDeps({
      now: NOW,
      fs: { size: 0 },
      // 真 adapter 的 `subagentMembersOf([父])` 是传递闭包：父那一格本来就含子根与后代。
      members: { 'session-parent': [kid, grand], 'session-kid': [grand] },
    })

    const outcomes = await applyActions(deps, 'delete', ['session-parent', 'session-kid'])
    expect(outcomes.map((outcome) => outcome.id)).toEqual(['session-parent', 'session-kid'])
    expect(outcomes[0]).toMatchObject({ ok: true })
    // 子根被父闭包带走 ⇒ 它自己那一条是一次幂等 no-op（不是报错、也不是双搬）。
    expect(outcomes[1]).toMatchObject({ ok: true, value: null })

    const rows = await manifest.list()
    expect(rows.map((row) => row.sessionId).sort()).toEqual(['session-grand', 'session-kid', 'session-parent'])
    const parentRow = rows.find((row) => row.sessionId === 'session-parent')
    expect(parentRow).toBeDefined()
    // 后代一起进回收站：孩子与孙辈都挂在组根条目下（flat children）。
    for (const id of ['session-kid', 'session-grand']) {
      expect(rows.find((row) => row.sessionId === id)?.parentEntryId).toBe(parentRow?.id)
    }
    const movesOf = (id: string): number =>
      fs.rename.mock.calls.filter((call) => call.some((arg) => arg.includes(id))).length
    expect(movesOf('session-parent')).toBe(1)
    expect(movesOf('session-kid')).toBe(1)
    expect(movesOf('session-grand')).toBe(1)
  })

  it('反例 C4：单条删除已在回收站里的会话如实报 not-found（不伪装成幂等空值）；批量跨块仍按 bareSessionId 判幂等', async () => {
    const existing = {
      id: '20260930T130500Z-session-already',
      sessionId: 'session-already',
      projectDir: '--p--',
      workspaceId: '',
      wasArchived: false,
      deletedAt: NOW,
      title: '已在回收站',
      sizeBytes: 0,
    }
    const { deps } = createFakeDeps({ now: NOW, seed: [existing], fs: { exists: false, size: 0 } })
    const single = await applyActions(deps, 'delete', ['session-already'])
    expect(single[0]).toMatchObject({ ok: false, error: { code: 'sessiondelete/not-found' } })

    const batch = await applyActions(deps, 'delete', ['already', 'session-missing'])
    expect(batch[0]).toEqual({ id: 'already', action: 'delete', ok: true, value: null })
    expect(batch[1]).toMatchObject({ ok: false, error: { code: 'sessiondelete/not-found' } })
  })
})
