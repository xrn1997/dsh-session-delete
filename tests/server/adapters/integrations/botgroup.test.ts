import { describe, expect, it } from 'vitest'
import {
  botGroups,
  botMainSessions,
  botSessionRemovals,
  botSupergroups,
} from '../../../../src/server/adapters/integrations/botgroup.js'

function document(name: string, tables: object) {
  return { unit: { name, version: 1 }, global: null, tables }
}

describe('MJ-CJM DSH-Bot 原生会话引用', () => {
  it('同名 Bot 按创建时间区分主会话，序列化后不含账号、目录和原始表键', () => {
    const data = document('dsh_bot_main_session', {
      bindings: {
        '["private-bot",1]': { botId: 'private-bot', botCreatedAt: 1, sessionId: 'one' },
        '["private-bot",2]': {
          botId: 'private-bot',
          botCreatedAt: 2,
          sessionId: 'session-two',
          writableDirectory: { path: '/private/dir', sessionCreatedAt: 3, directorySeq: 1 },
        },
      },
    })
    const groups = botMainSessions(data)
    expect(groups.map((group) => group.members)).toEqual([
      [{ sessionId: 'one', role: 'binding' }],
      [{ sessionId: 'session-two', role: 'binding' }],
    ])
    expect(new Set(groups.map((group) => group.id)).size).toBe(2)
    expect(JSON.stringify(groups)).not.toContain('private')
  })

  it('只允许身份键与创建代次吻合的主会话作为独立对话', () => {
    const owner = { botId: 'alpha', botCreatedAt: 1, sessionId: 'session-a' }
    const data = document('dsh_bot_main_session', { bindings: { '["alpha",1]': owner } })
    expect(botMainSessions(data)).toMatchObject([{ conversation: true }])
    const mismatch = document('dsh_bot_main_session', { bindings: { '["alpha",2]': owner } })
    expect(() => botMainSessions(mismatch)).toThrow()
  })

  it('群根可见，私有工作子会话和来源只作保护，成员、消息和上下文投影均不作会话', () => {
    const groups = botGroups(
      document('dsh_bot_groups', {
        groups: {
          room: {
            id: 'room',
            name: 'private-room',
            rootSessionId: 'group-root-1',
            supergroup: { originSessionId: 'owner' },
          },
        },
        members: { a: { bot: { botId: 'private-member', botCreatedAt: 1 } } },
        turns: { t: { inputFlowSessionId: 'group-context-private' } },
        deliveries: {
          a: { turnId: 't', childSessionId: 'child', childMessageId: 'private-message', privateActivity: true },
          b: { turnId: 't', childSessionId: 'session-child', inputFlowSessionId: 'group-context-private' },
          c: { turnId: 't', inputFlowSessionId: 'group-context-private' },
        },
      }),
    )
    expect(groups.filter((group) => !group.hidden)).toMatchObject([
      { members: [{ sessionId: 'group-root-1', role: 'binding' }] },
    ])
    expect(groups.filter((group) => group.hidden).flatMap((group) => group.members)).toEqual([
      { sessionId: 'owner', role: 'shared' },
      { sessionId: 'child', role: 'shared' },
    ])
    expect(JSON.stringify(groups)).not.toContain('private')
  })

  it('群表已清空时继续保护未完成的删除回执，兼容没有 native 字段的旧回执', () => {
    const groups = botGroups(
      document('dsh_bot_groups', {
        groups: {},
        deletions: {
          a: { rootSessionId: 'legacy', complete: false },
          b: { rootSessionId: 'pending', complete: false, native: { state: 'pending', cwd: '/private' } },
          c: { rootSessionId: 'finished', complete: true, native: { state: 'removed' } },
        },
      }),
    )
    expect(groups).toMatchObject([
      {
        hidden: true,
        members: [
          { sessionId: 'legacy', role: 'shared' },
          { sessionId: 'pending', role: 'shared' },
        ],
      },
    ])
  })

  it('超级群只保护来源、专家、协作子会话和投递目标，略过尚未启动的空子会话', () => {
    const groups = botSupergroups(
      document('dsh_bot_supergroup', {
        works: {
          'supergroup:private': {
            originSessionId: 'source',
            experts: [{ childSessionId: 'expert', memberId: 'private' }],
            collaboration: { operations: [{ childId: '' }, { childId: 'worker', diagnostic: 'private' }, {}] },
            groupInputs: [
              {},
              { delivery: { targetSessionId: 'session-source' } },
              { delivery: { targetSessionId: 'destination' } },
            ],
          },
        },
      }),
    )
    expect(groups).toMatchObject([
      {
        hidden: true,
        members: [
          { sessionId: 'source', role: 'shared' },
          { sessionId: 'expert', role: 'shared' },
          { sessionId: 'worker', role: 'shared' },
          { sessionId: 'destination', role: 'shared' },
        ],
      },
    ])
    expect(JSON.stringify(groups)).not.toContain('private')
  })

  it('宿主单文件存储容许缺失空表，仍需保护其余表的在途引用', () => {
    const groups = botGroups(
      document('dsh_bot_groups', {
        deletions: { pending: { rootSessionId: 'group-root-one', complete: false } },
      }),
    )
    expect(groups).toMatchObject([{ hidden: true, members: [{ sessionId: 'group-root-one', role: 'shared' }] }])
    expect(botMainSessions(document('dsh_bot_main_session', {}))).toEqual([])
    expect(botSessionRemovals(document('dsh_bot_session_removal', {}))).toEqual([])
    expect(botSupergroups(document('dsh_bot_supergroup', {}))).toEqual([])
  })

  it('拒绝伪造域、未知版本、路径样式的会话、未知票据状态和票据键错配', () => {
    const data = document('dsh_bot_groups', {})
    expect(() => botSupergroups(data)).toThrow()
    expect(() => botGroups({ ...data, unit: { ...data.unit, version: 2 } })).toThrow()
    expect(() =>
      botGroups(document('dsh_bot_groups', { deliveries: { a: { childSessionId: '../escape' } } })),
    ).toThrow()
    const ticket = (status: string, sessionId: string) =>
      document('dsh_bot_session_removal', { tickets: { a: { sessionId, status } } })
    expect(() => botSessionRemovals(ticket('unknown', 'a'))).toThrow()
    expect(() => botSessionRemovals(ticket('committed', 'b'))).toThrow()
  })

  it('只隐藏保护仍可能重试的移除票据，完成移除后不再占用会话', () => {
    const ticket = { botId: 'private-bot', preset: 'private-preset', fingerprint: 'a'.repeat(64) }
    const groups = botSessionRemovals(
      document('dsh_bot_session_removal', {
        tickets: {
          first: { ...ticket, sessionId: 'first', status: 'prepared' },
          second: { ...ticket, sessionId: 'second', status: 'committed' },
          last: { ...ticket, sessionId: 'last', status: 'removed' },
        },
      }),
    )
    expect(groups).toMatchObject([
      {
        hidden: true,
        members: [
          { sessionId: 'first', role: 'shared' },
          { sessionId: 'second', role: 'shared' },
        ],
      },
    ])
    expect(JSON.stringify(groups)).not.toContain('private')
  })
})
