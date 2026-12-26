import { expect, it } from 'vitest'
import { dsBot } from '../../../../src/server/adapters/integrations/ds-bot.js'

it('前台、任务、群聊和群成员各自组成独立对话，索引段序优先于时间戳，现段在末尾', () => {
  const groups = dsBot({
    version: 1,
    bots: {
      first: {
        id: 'first',
        segments: [
          { sessionId: 'first', endedAt: 20 },
          { sessionId: 'second', endedAt: 10 },
        ],
        sessionId: 'third',
        tasks: [{ id: 'job', status: 'completed', segments: [{ sessionId: 'past' }], sessionId: 'done' }],
      },
      solo: {},
    },
    rooms: {
      room: {
        parts: [{ sessionId: 'room' }],
        sessionId: 'group',
        segments: { first: [{ sessionId: 'before' }] },
        sessions: { first: 'now' },
      },
    },
  })
  expect(groups.filter((g) => g.conversation).map((g) => g.members.map((m) => m.sessionId))).toEqual([
    ['first', 'second', 'third'],
    ['past', 'done'],
    ['solo'],
    ['room', 'group'],
    ['before', 'now'],
  ])
})

it('切换记录里的两代 ID 只算一份保护，现段误列在早段时仍排在末尾并拒绝迁移', () => {
  const groups = dsBot({
    version: 1,
    bots: { first: { sessionId: 'now', segments: [{ sessionId: 'session-now' }, { sessionId: 'earlier' }] } },
    switching: { old: { freshId: 'fresh', next: 'session-fresh' } },
  })
  expect(groups.filter((g) => g.hidden).flatMap((g) => g.members.map((m) => m.sessionId))).toEqual(['old', 'fresh'])
  expect(groups.filter((g) => !g.hidden).flatMap((g) => g.members)).toEqual([
    { sessionId: 'earlier', role: 'history', order: 2 },
    { sessionId: 'now', role: 'current', order: 3 },
  ])
  expect(groups.some((g) => g.conversation)).toBe(false)
})

it('旧版待交接消息只保留原会话、接收会话和途经会话的保护，不返回消息或请求身份', () => {
  const groups = dsBot({
    version: 1,
    bots: { original: {} },
    pendingHandoffInputs: [
      {
        id: 'private-request',
        content: 'private-message',
        originalSessionId: 'session-original',
        recipientSessionId: 'recipient',
        visitedSessionIds: ['session-original', 'via'],
      },
    ],
  })
  expect(groups.some((g) => g.conversation)).toBe(false)
  expect(groups.filter((g) => g.hidden).flatMap((g) => g.members.map((m) => m.sessionId))).toEqual([
    'session-original',
    'recipient',
    'via',
  ])
  expect(JSON.stringify(groups)).not.toContain('private-')
})

it('存在两代写法的同一所有者时不把分散的索引当成两条完整对话', () => {
  const groups = dsBot({
    version: 1,
    bots: { first: { sessionId: 'one' }, 'session-first': { sessionId: 'two' } },
    rooms: {
      room: {
        sessions: { first: 'current' },
        segments: { 'session-first': [{ sessionId: 'older' }] },
      },
    },
  })
  expect(groups.filter((g) => g.conversation).flatMap((g) => g.members.map((m) => m.sessionId))).toEqual(['room'])
  expect(new Set(groups.flatMap((g) => g.members.map((m) => m.sessionId)))).toEqual(
    new Set(['one', 'two', 'room', 'current', 'older']),
  )
})

it('仅余私密存档或在途记录时仍能保护，只有版本和摘要不能冒充索引', () => {
  const groups = dsBot({
    version: 1,
    privateArchives: [{ id: 'first', sessionIds: ['first', 'second'] }],
    switching: { previous: { freshId: 'fresh' } },
  })
  expect(new Set(groups.filter((g) => g.hidden).flatMap((g) => g.members.map((m) => m.sessionId)))).toEqual(
    new Set(['first', 'second', 'previous', 'fresh']),
  )
  expect(() => dsBot({ version: 1, contextParts: { other: {} } })).toThrow()
})

it('本地 Agent 续接表只补未列出的宿主绑定，不暴露 CLI 身份，也不拆散同一对话', () => {
  const groups = dsBot({
    version: 1,
    bots: { current: {} },
    localAgents: {
      sessions: {
        'session-current': { route: 'private-route', cliSessionId: 'private-cli' },
        archived: { route: 'private-route', cliSessionId: 'private-cli' },
      },
    },
    contextParts: { unbound: { sessionId: 'unbound' } },
  })
  expect(groups.flatMap((g) => g.members)).toEqual([
    { sessionId: 'current', role: 'current', order: 1 },
    { sessionId: 'archived', role: 'binding' },
  ])
  expect(groups.filter((g) => g.conversation).flatMap((g) => g.members.map((m) => m.sessionId))).toEqual(['current'])
  expect(JSON.stringify(groups)).not.toContain('private-')
})

it('私密存档的原始 ID 和其余会话只参与保护，其他线程的同 ID 引用也不露出', () => {
  const groups = dsBot({
    version: 1,
    privateArchives: [{ id: 'closed', name: 'private-name', workDir: 'private-dir', sessionIds: ['secret'] }],
    bots: { bot: { sessionId: 'visible', segments: [{ sessionId: 'session-secret' }] } },
    agents: { agent: { sessions: ['session-closed', 'ordinary'] } },
  })
  expect(groups.filter((g) => g.hidden).flatMap((g) => g.members.map((m) => m.sessionId))).toEqual(['closed', 'secret'])
  expect(groups.filter((g) => !g.hidden).flatMap((g) => g.members.map((m) => m.sessionId))).toEqual([
    'visible',
    'ordinary',
  ])
  expect(groups.some((g) => g.conversation)).toBe(false)
  expect(JSON.stringify(groups)).not.toContain('private-')
})

it('交接、并行旧段和延迟归档只用于保护，换代中的线程不提供整段迁移', () => {
  const groups = dsBot({
    version: 1,
    bots: {
      bot: { openParts: [{ sessionId: 'parallel', segments: [{ sessionId: 'parallel-past' }] }] },
      previous: { sessionId: 'new', segments: [{ sessionId: 'previous' }] },
    },
    rooms: { room: { pendingArchiveSessions: ['dropped'] } },
    retiredParts: [{ botId: 'bot', sessionId: 'retiring' }],
    retiredTasks: [{ botId: 'bot', sessionIds: ['job-old', 'job-new'] }],
    switching: { 'session-previous': { botId: 'previous', freshId: 'fresh', next: 'next' } },
  })
  expect(groups.some((g) => g.conversation)).toBe(false)
  const pending = groups.filter((g) => g.hidden).flatMap((g) => g.members)
  expect(new Set(pending.map((m) => m.sessionId))).toEqual(
    new Set([
      'parallel',
      'parallel-past',
      'dropped',
      'retiring',
      'job-old',
      'job-new',
      'session-previous',
      'fresh',
      'next',
    ]),
  )
  expect(pending.every((m) => m.role === 'shared')).toBe(true)
})

it('同组段号重复、键与声明身份不符、成员或任务缺现段时只保留关联', () => {
  const groups = dsBot({
    version: 1,
    bots: {
      duplicate: { sessionId: 'end', segments: [{ sessionId: 'duplicate' }, { sessionId: 'session-duplicate' }] },
      mismatch: { id: 'other', sessionId: 'latest' },
      bot: {
        id: 'session-bot',
        tasks: [{ id: 'unfinished', status: 'done', segments: [{ sessionId: 'partial' }] }],
      },
    },
    rooms: {
      room: {
        id: 'another',
        segments: { bot: [{ sessionId: 'member-only' }] },
        sessions: { second: 'member-now' },
      },
    },
  })
  expect(groups.filter((group) => group.conversation).map((group) => group.members)).toEqual([
    [{ sessionId: 'session-bot', role: 'current', order: 1 }],
  ])
  expect(groups.flatMap((group) => group.members.map((m) => m.sessionId))).toEqual([
    'duplicate',
    'end',
    'latest',
    'session-bot',
    'partial',
    'another',
    'member-now',
    'member-only',
  ])
})

it('任务继承、跨组复用、退役任务和 Agent 接管均保留保护，只有独占对话可整组迁移', () => {
  const groups = dsBot({
    version: 1,
    bots: {
      bot: {
        segments: [{ sessionId: 'bot' }, { sessionId: 'source' }],
        sessionId: 'current',
        tasks: [
          {
            id: 'job',
            status: 'done',
            inheritedSegments: [{ sessionId: 'session-bot', throughSeq: 3 }],
            from: 'source',
            sessionId: 'result',
          },
          { id: 'reused', status: 'running', sessionId: 'session-current' },
        ],
        retiredTaskSessions: ['retired-a', 'retired-b'],
      },
      alone: {},
    },
    agents: { adopted: { sessions: ['ordinary', 'another'] } },
  })
  expect(groups.filter((group) => group.conversation).map((group) => group.members)).toEqual([
    [{ sessionId: 'alone', role: 'current', order: 1 }],
  ])
  expect(groups.flatMap((group) => group.members).filter((m) => m.role === 'shared')).toEqual([
    { sessionId: 'bot', role: 'shared', order: 1 },
    { sessionId: 'source', role: 'shared', order: 2 },
    { sessionId: 'session-bot', role: 'shared' },
    { sessionId: 'source', role: 'shared' },
  ])
})

it('任务、切换表、并行旧段、待交接输入和群成员里的空串或 null 可选会话 ID 不使整份索引失效', () => {
  const groups = dsBot({
    version: 1,
    bots: {
      demo: {
        sessionId: 'now',
        segments: [{ sessionId: 'past' }],
        openParts: [{ sessionId: null, segments: [] }, { sessionId: '' }],
        tasks: [
          { id: 'pending', status: 'cancelled', sessionId: null, from: null },
          { id: 'finished', status: 'failed', sessionId: 'task-done', from: '' },
        ],
      },
    },
    rooms: {
      room: {
        sessionId: 'room-now',
        sessions: { memberA: 'member-live', memberB: null, memberC: '' },
        segments: { memberB: [{ sessionId: 'member-old' }] },
      },
    },
    switching: { old: { freshId: null, next: '' } },
    pendingHandoffInputs: [{ originalSessionId: null, recipientSessionId: '', visitedSessionIds: ['via'] }],
  })
  expect(groups.filter((g) => g.conversation).map((g) => g.members.map((m) => m.sessionId))).toEqual([
    ['task-done'],
    ['room-now'],
    ['member-live'],
  ])
  expect(groups.filter((g) => g.hidden).flatMap((g) => g.members.map((m) => m.sessionId))).toEqual(['old', 'via'])
  expect(groups.flatMap((g) => g.members.map((m) => m.sessionId))).toContain('member-old')
})

it('任务数字 id 与无 id 索引不撞组 id，且 retiredTaskSessions 与 agent.sessions 按 bare 去重不误标 shared', () => {
  const groups = dsBot({
    version: 1,
    bots: {
      demo: {
        sessionId: 'bot-now',
        tasks: [
          { id: '1', status: 'done', sessionId: 'task-a' },
          { status: 'done', sessionId: 'task-b' },
        ],
        retiredTaskSessions: ['retired-1', 'session-retired-1'],
      },
    },
    agents: {
      a1: { sessions: ['adopted-1', 'session-adopted-1'] },
    },
  })
  expect(new Set(groups.map((g) => g.id)).size).toBe(groups.length)
  const retired = groups.find((g) => g.label.includes('Retired'))
  expect(retired?.members).toEqual([{ sessionId: 'retired-1', role: 'history' }])
  const agent = groups.find((g) => g.label === 'Agent #1')
  expect(agent?.members).toEqual([{ sessionId: 'adopted-1', role: 'binding' }])
})
