import { expect, it } from 'vitest'
import { chatImports, workspaceArchives } from '../../../../src/server/adapters/integrations/annotations.js'

it('工作区归档与解除后保留的待处理会话按工作区标注，不构成可移入的整段对话', () => {
  const groups = workspaceArchives({
    version: 1,
    workspaces: {
      'private-one': {
        workspaceId: 'private-one',
        archived: true,
        archivedAt: 1,
        sessionIds: ['a', 'b'],
        pending: ['session-b', 'c'],
      },
      'private-two': { archived: false, archivedAt: 2, sessionIds: ['a'], pending: ['d'] },
      'private-empty': { archived: true, sessionIds: [], pending: [] },
    },
  })
  expect(groups.map((group) => group.members)).toEqual([
    [
      { sessionId: 'a', role: 'annotation' },
      { sessionId: 'b', role: 'annotation' },
      { sessionId: 'c', role: 'annotation' },
    ],
    [
      { sessionId: 'a', role: 'annotation' },
      { sessionId: 'd', role: 'annotation' },
    ],
  ])
  expect(groups.some((group) => group.conversation)).toBe(false)
  expect(new Set(groups.map((group) => group.id)).size).toBe(2)
  expect(JSON.stringify(groups)).not.toContain('private')
})

it('工作区标识或待处理 ID 非法时拒绝整个归档索引，不从残缺记录推断关联', () => {
  const valid = { archived: true, sessionIds: ['a'] }
  for (const workspaces of [{ '../private': valid }, { valid, other: { pending: ['../private'] } }]) {
    expect(() => workspaceArchives({ version: 1, workspaces })).toThrow()
  }
})

it('同一来源按子表和子键分别识别对话，重导副本各自独立，兼容单条和旧映射', () => {
  const groups = chatImports({
    version: 1,
    imports: {
      '/private/old': 'old',
      '/private/single': { kind: 'single', dshId: 'one', copies: [{ dshId: 'one-copy' }] },
      '/private/multi': {
        kind: 'multi',
        conversations: {
          privateKey: { dshId: 'a', copies: [{ dshId: 'session-a' }, { dshId: 'a-copy' }] },
          privateOther: { dshId: 'b' },
        },
        sessions: { privateKey: { dshId: 'c', copies: [{ dshId: 'c-copy' }] } },
      },
    },
  })
  expect(groups.map((group) => group.members.map((item) => item.sessionId))).toEqual([
    ['old'],
    ['one'],
    ['one-copy'],
    ['a'],
    ['a-copy'],
    ['b'],
    ['c'],
    ['c-copy'],
  ])
  expect(groups.every((group) => group.conversation && group.members.every((item) => item.role === 'annotation'))).toBe(
    true,
  )
  expect(new Set(groups.map((group) => group.id)).size).toBe(8)
  expect(JSON.stringify(groups)).not.toContain('private')
})

it('多份导入记录指向同一宿主会话时，保留各方标注且不给冲突对话派生整组操作', () => {
  const groups = chatImports({
    version: 1,
    imports: {
      first: { dshId: 'a', copies: [{ dshId: 'shared' }] },
      next: {
        kind: 'multi',
        sessions: {
          a: { dshId: 'session-shared' },
          b: { dshId: 'b' },
        },
      },
      last: 'shared',
    },
  })
  expect(groups.map((group) => group.members.map((item) => item.sessionId))).toEqual([
    ['a'],
    ['shared'],
    ['session-shared'],
    ['b'],
    ['shared'],
  ])
  expect(groups.filter((group) => group.conversation).map((group) => group.members)).toEqual([
    [{ sessionId: 'a', role: 'annotation' }],
    [{ sessionId: 'b', role: 'annotation' }],
  ])
})
