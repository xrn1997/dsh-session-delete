// 主 subject：`src/server/services/verbs/member-move.ts`。文件按主 subject 落位（目录与 `src/` 严格 1:1 镜像）。
import { describe, expect, it } from 'vitest'
import { createLogWorld } from '../../../support/world.js'
import { createMemberPresence, withPresenceTail } from '../../../../src/server/services/verbs/member-move.js'
import { createJournal } from '../../../../src/server/services/verbs/member-move.js'

function makeHost(opts: { evicted?: 'evicted' | 'not-live' | 'unknown' } = {}) {
  const made = createLogWorld({
    evicted: opts.evicted ?? 'not-live',
    logMethods: ['evictLive', 'announceRemoved', 'announceRestored'],
    format: (method, args) =>
      `${method}(${Array.isArray(args[0]) ? (args[0] as readonly string[]).join(',') : String(args[0])})`,
  })
  return { host: made.host, log: made.calls }
}

describe('成员在场', () => {
  it('memberGone：先摘活体，再如实通告', async () => {
    const { host, log } = makeHost({ evicted: 'evicted' })
    await createMemberPresence(host).memberGone('s1')
    expect(log).toEqual(['evictLive(s1)', 'announceRemoved(s1)'])
  })

  it('memberGone：not-live 也通告（冷会话没有活体可摘，但那一行仍要消失）', async () => {
    const { host, log } = makeHost({ evicted: 'not-live' })
    await createMemberPresence(host).memberGone('s1')
    expect(log).toEqual(['evictLive(s1)', 'announceRemoved(s1)'])
  })

  it('memberGone：unknown 时不通告（宿主列表是否干净不可断言）', async () => {
    const { host, log } = makeHost({ evicted: 'unknown' })
    await createMemberPresence(host).memberGone('s1')
    expect(log).toEqual(['evictLive(s1)'])
  })

  it('memberGone：backInTrash=false 时什么都不做（恢复回滚里目录没退回回收站）', async () => {
    const { host, log } = makeHost({ evicted: 'evicted' })
    await createMemberPresence(host).memberGone('s1', { backInTrash: false })
    expect(log).toEqual([])
  })

  it('memberBack：目录与账本都回去才发 added', async () => {
    const { host, log } = makeHost()
    await createMemberPresence(host).memberBack('s1', { diskBack: true, workspaceBack: true })
    expect(log).toEqual(['announceRestored(s1)'])
  })

  it('memberBack：任一件没回去就不发（假话比不发更糟）', async () => {
    for (const facts of [
      { diskBack: false, workspaceBack: true },
      { diskBack: true, workspaceBack: false },
    ]) {
      const { host, log } = makeHost()
      await createMemberPresence(host).memberBack('s1', facts)
      expect(log).toEqual([])
    }
  })
})

/** 一条最便宜的 journal：`restored` 结果就是两步的成败，不带任何业务。 */
function journalOf(dirBack: boolean, workspaceBack: boolean) {
  return createJournal([
    { key: 'dir', label: '目录', run: async () => {}, undo: async () => ({ restored: dirBack, failures: [] }) },
    {
      key: 'workspace',
      label: '账本',
      run: async () => {},
      undo: async () => ({ restored: workspaceBack, failures: [] }),
    },
  ])
}

describe('在场尾巴工厂', () => {
  // 顺序承重：通告必须落在 journal 完全成功之后——搬一半就发 removed 是假话。
  it('run：删除尾巴在 journal 跑完之后才补离场通告', async () => {
    const { host, log } = makeHost({ evicted: 'evicted' })
    const journal = createJournal([
      {
        key: 'dir',
        label: '目录',
        run: async () => {
          log.push('step:dir')
        },
      },
    ])
    await withPresenceTail(createMemberPresence(host), journal, {
      sessionId: 's1',
      onDone: 'leave',
      onUndone: () => ({ kind: 'leave', backInTrash: true }),
    }).run()
    expect(log).toEqual(['step:dir', 'evictLive(s1)', 'announceRemoved(s1)'])
  })

  it('undo · kind:leave：目录退回回收站才发离场；没退回就什么都不发', async () => {
    for (const [dirBack, expected] of [
      [true, ['evictLive(s1)', 'announceRemoved(s1)']],
      [false, []],
    ] as const) {
      const { host, log } = makeHost({ evicted: 'evicted' })
      const journal = journalOf(dirBack, true)
      await journal.run()
      await withPresenceTail(createMemberPresence(host), journal, {
        sessionId: 's1',
        onUndone: (undo) => ({ kind: 'leave', backInTrash: undo.restored('dir') }),
      }).undo()
      expect(log).toEqual(expected)
    }
  })

  it('undo · kind:return：目录与账本都回去才发归位；缺一件就不发', async () => {
    for (const [dirBack, workspaceBack, expected] of [
      [true, true, ['announceRestored(s1)']],
      [true, false, []],
      [false, true, []],
    ] as const) {
      const { host, log } = makeHost()
      const journal = journalOf(dirBack, workspaceBack)
      await journal.run()
      await withPresenceTail(createMemberPresence(host), journal, {
        sessionId: 's1',
        onUndone: (undo) => ({
          kind: 'return',
          diskBack: undo.restored('dir'),
          workspaceBack: undo.restored('workspace'),
        }),
      }).undo()
      expect(log).toEqual(expected)
    }
  })

  it('evictOnly：只摘活体、不发通告；三态原样交回（unknown 不许被折成"可以通告"）', async () => {
    const unknown = makeHost({ evicted: 'unknown' })
    await expect(createMemberPresence(unknown.host).evictOnly('s1')).resolves.toBe('unknown')
    expect(unknown.log).toEqual(['evictLive(s1)'])
    const evicted = makeHost({ evicted: 'evicted' })
    await expect(createMemberPresence(evicted.host).evictOnly('s1')).resolves.toBe('evicted')
    expect(evicted.log).toEqual(['evictLive(s1)'])
    // backInTrash:false（恢复回滚里目录没退回回收站）什么都不做，交回 unknown 让调用方别记通告。
    const none = makeHost({ evicted: 'evicted' })
    await expect(createMemberPresence(none.host).evictOnly('s1', { backInTrash: false })).resolves.toBe('unknown')
    expect(none.log).toEqual([])
  })

  it('run · leave-deferred：只摘活体并把 id 记进批的 sink；undo 会把它从 sink 撤掉', async () => {
    const { host, log } = makeHost({ evicted: 'evicted' })
    const sink = new Set<string>()
    const journal = createJournal([
      {
        key: 'dir',
        label: '目录',
        run: async () => {
          log.push('step:dir')
        },
        undo: async () => ({ restored: true, failures: [] }),
      },
    ])
    const tail = withPresenceTail(createMemberPresence(host), journal, {
      sessionId: 's1',
      onDone: 'leave-deferred',
      goneSink: sink,
      onUndone: () => ({ kind: 'leave', backInTrash: false }),
    })
    await tail.run()
    expect(sink.has('s1')).toBe(true)
    // 批尾之前一条 removed 都不许发
    expect(log).toEqual(['step:dir', 'evictLive(s1)'])
    await tail.undo()
    expect(sink.has('s1')).toBe(false)
  })

  it('leave-deferred · 可见性：由 announceVisible 决定根条目是否进 sink；活体一律进', async () => {
    const run = async (evicted: 'evicted' | 'not-live', announceVisible: boolean): Promise<Set<string>> => {
      const { host } = makeHost({ evicted })
      const sink = new Set<string>()
      const journal = createJournal([{ key: 'dir', label: '目录', run: async () => {} }])
      await withPresenceTail(createMemberPresence(host), journal, {
        sessionId: 's1',
        onDone: 'leave-deferred',
        goneSink: sink,
        announceVisible,
        onUndone: () => ({ kind: 'leave', backInTrash: false }),
      }).run()
      return sink
    }
    // 组内子会话在宿主侧栏恒隐藏：不发（逐条发只换一次整表重建）
    expect((await run('not-live', false)).size).toBe(0)
    // 根条目：未分组/归档视图也可能显示，发
    expect((await run('not-live', true)).has('s1')).toBe(true)
    // 活体：无论归属都发（客户端可能以「运行中」显示它）
    expect((await run('evicted', false)).has('s1')).toBe(true)
  })
})
