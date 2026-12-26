import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  integrationStamp,
  probeIntegrations,
  readIntegrations,
} from '../../../../src/server/adapters/integrations/index.js'
import { directoryLookup, readIndex, statIndex } from '../../../../src/server/adapters/integrations/snapshot.js'
import { pick } from '../../../support/fixture.js'

let home: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dsd-integrations-'))
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

async function save(path: string, data: unknown) {
  const file = join(home, path)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, typeof data === 'string' ? data : JSON.stringify(data))
  return file
}
const qq = 'integrations/dsh-qq/bots/private-qq/state.json'
const bot = 'bot/state.json'
const annotations = 'dsh-session-manager/annotations.v1.json'
const imports = 'dsh-chat-import/imports.json'
const mapping = 'plugins-data/aurabot/canvas/mappings/sessions.json'

describe('插件会话索引 · 只读快照', () => {
  it('空 home、配置文件、微信令牌、未知渠道与 DS-Bot 的摘要均不触发探测', async () => {
    expect(await probeIntegrations(home)).toEqual([])
    const before = await integrationStamp(home)
    for (const path of [
      'integrations/dsh-qq/config.json',
      'integrations/dsh-weixin/accounts/user/state.json',
      'integrations/dsh-unknown/bots/bot/state.json',
      'bot/segment-notes/test.md',
      'bot/state.lock',
    ]) {
      await save(path, { version: 1, sessions: { secret: 'private' } })
    }
    expect(await probeIntegrations(home)).toEqual([])
    expect(await readIntegrations(home)).toEqual([])
    expect(await integrationStamp(home)).toBe(before)
  })

  it('四类 DS-Bot 对话保留分段顺序，继承和多重归属跨两代 ID 标明共享，当前优先', async () => {
    const data = {
      version: 1,
      bots: {
        first: {
          name: '小助手',
          sessionId: 'now',
          segments: [
            { sessionId: 'first' },
            { sessionId: 'second' },
            { sessionId: 'session-third' },
            { sessionId: 'fourth' },
          ],
          tasks: [
            {
              id: 'private-job',
              status: 'waiting_work',
              sessionId: 'live',
              segments: [{ sessionId: 'task-old' }],
              inheritedSegments: [{ sessionId: 'session-second', throughSeq: 28 }],
              from: 'third',
            },
            { id: 'private-job2', status: 'completed', sessionId: 'finished' },
          ],
        },
        solo: { name: 'private/user' },
      },
      rooms: {
        room: {
          name: '工作群',
          parts: [{ sessionId: 'session-fourth' }],
          sessions: { first: 'member', solo: 'other' },
          segments: { first: [{ sessionId: 'prior' }, { sessionId: 'session-member' }], gone: [{ sessionId: 'last' }] },
        },
      },
      contextParts: { privateContext: {} },
    }
    const file = await save(bot, data)
    expect(await probeIntegrations(home)).toEqual(['ds-bot'])
    const source = pick(await readIntegrations(home), 0)
    expect(source).toMatchObject({ id: 'ds-bot', status: 'ok' })
    expect(pick(source.groups, 0).label).toContain('小助手')
    expect(pick(source.groups, 4).label).toContain('工作群')
    expect(source.groups.map((g) => g.members)).toEqual([
      [
        { sessionId: 'first', role: 'history', order: 1 },
        { sessionId: 'second', role: 'shared', order: 2 },
        { sessionId: 'session-third', role: 'shared', order: 3 },
        { sessionId: 'fourth', role: 'shared', order: 4 },
        { sessionId: 'now', role: 'current', order: 5 },
      ],
      [
        { sessionId: 'session-second', role: 'shared' },
        { sessionId: 'third', role: 'shared' },
        { sessionId: 'task-old', role: 'history', order: 1 },
        { sessionId: 'live', role: 'current', order: 2 },
      ],
      [{ sessionId: 'finished', role: 'history', order: 1 }],
      [{ sessionId: 'solo', role: 'current', order: 1 }],
      [
        { sessionId: 'session-fourth', role: 'shared', order: 1 },
        { sessionId: 'room', role: 'current', order: 2 },
      ],
      [
        { sessionId: 'prior', role: 'history', order: 1 },
        { sessionId: 'member', role: 'current', order: 3 },
      ],
      [{ sessionId: 'other', role: 'current', order: 1 }],
      [{ sessionId: 'last', role: 'history', order: 1 }],
    ])
    expect(JSON.stringify(source)).not.toContain('private')
    expect(await readFile(file, 'utf8')).toBe(JSON.stringify(data))
    expect(await readdir(join(home, 'bot'))).toEqual(['state.json'])
  })

  it('DS-Bot 的 Agent 可以接管已有会话，归档解除归属后才释放共享保护', async () => {
    const bots = { first: { sessionId: 'now', segments: [{ sessionId: 'first' }] } }
    const agents = { privateKey: { sessions: ['session-first', 'adopted'] } }
    await save(bot, { version: 1, bots, agents })
    const source = pick(await readIntegrations(home), 0)
    expect(source.groups).toMatchObject([
      {
        members: [
          { role: 'shared', sessionId: 'first' },
          { role: 'current', sessionId: 'now' },
        ],
      },
      {
        members: [
          { role: 'binding', sessionId: 'session-first' },
          { role: 'binding', sessionId: 'adopted' },
        ],
      },
    ])
    expect(JSON.stringify(source)).not.toContain('privateKey')
    await save(bot, { version: 1, bots, agents: { privateKey: { sessions: [] } } })
    expect(pick(await readIntegrations(home), 0).groups).toMatchObject([
      {
        members: [
          { role: 'history', sessionId: 'first' },
          { role: 'current', sessionId: 'now' },
        ],
      },
    ])
  })

  it('长对话只按声明过的分段归组，未知任务状态拒绝整份来源', async () => {
    const segments = Array.from({ length: 189 }, (_, n) => ({ sessionId: `part-${n + 1}` }))
    await save(bot, { version: 1, bots: { id: { segments, sessionId: 'latest' } } })
    const group = pick(pick(await readIntegrations(home), 0).groups, 0)
    expect(group.members).toHaveLength(190)
    expect(pick(group.members, 189)).toEqual({ sessionId: 'latest', order: 190, role: 'current' })
    await save(bot, { version: 1, bots: { id: { segments, tasks: [{ status: 'unknown', sessionId: 'maybe-live' }] } } })
    expect(await readIntegrations(home)).toMatchObject([{ status: 'unsupported', groups: [] }])
  })

  it('逐渠道读取 dsh-im 当前绑定、导航环和待投递引用，飞书还包含关注和同步引用', async () => {
    const channels = ['qq', 'feishu', 'wecom', 'dingtalk', 'telegram', 'whatsapp', 'slack', 'discord', 'matrix']
    for (const channel of channels) {
      await save(`integrations/dsh-${channel}/bots/private-bot/state.json`, {
        version: 1,
        sessions: { privateChat: 'session-bound' },
        rings: { privateChat: { entries: [{ sessionId: 'bound' }, { sessionId: 'listed', title: 'private title' }] } },
        deferred: { privateChat: [{ sessionId: 'pending', text: 'private pending message' }] },
        authors: { privateChat: { senderId: 'private' } },
      })
    }
    await save('integrations/dsh-feishu/state.json', {
      version: 1,
      sessions: {},
      watches: { private: [{ sessionId: 'watch' }] },
      mirrors: { mirror: { id: 'private' } },
    })
    const sources = await readIntegrations(home)
    expect(sources).toHaveLength(10)
    expect(JSON.stringify(sources)).not.toContain('private')
    expect(pick(sources, 0).groups.flatMap((g) => g.members)).toEqual([
      { sessionId: 'watch', role: 'shared' },
      { sessionId: 'mirror', role: 'shared' },
    ])
    for (const source of sources.slice(1)) {
      expect(source.status).toBe('ok')
      expect(source.groups.flatMap((g) => g.members)).toEqual([
        { sessionId: 'session-bound', role: 'binding' },
        { sessionId: 'listed', role: 'shared' },
        { sessionId: 'pending', role: 'shared' },
      ])
    }
    expect(new Set(sources.flatMap((s) => s.groups.map((g) => g.id))).size).toBe(11)
  })

  it('AuraBot 并行模式及跨实例关联均保留，旧映射只表明共享', async () => {
    const data = {
      chats: { privateRoom: { sessionId: 'a', sessions: { mode1: 'a', mode2: 'b' } } },
      bindings: { privateOwner: { sessionId: 'c', chatId: 'privateRoom' } },
    }
    await save(mapping, data)
    await save('plugins-data/aurabot/canvas/mappings/personas/privateUser/sessions.json', data)
    const sources = await readIntegrations(home)
    expect(sources).toHaveLength(2)
    expect(JSON.stringify(sources)).not.toContain('private')
    for (const s of sources)
      expect(pick(s.groups, 0).members).toEqual([
        { sessionId: 'a', role: 'binding' },
        { sessionId: 'b', role: 'binding' },
        { sessionId: 'c', role: 'shared' },
      ])
  })

  it('批注、导入来源和重导副本仅作标记，不返回私有内容或源路径', async () => {
    const fields = {
      revision: 1,
      updatedAt: 1,
      favorite: false,
      reviewLater: false,
      tags: ['private tag'],
      note: 'private note',
      priority: null,
    }
    await save(annotations, {
      version: 1,
      sessions: {
        a: { ...fields, favorite: true },
        b: { ...fields, reviewLater: true },
        c: fields,
        empty: { ...fields, tags: [], note: '' },
      },
    })
    await save(imports, {
      version: 1,
      imports: {
        '/private/one': 'a',
        '/private/two': { kind: 'single', dshId: 'b', copies: [{ dshId: 'b2' }] },
        '/private/multi': {
          kind: 'multi',
          sessions: { privateKey: { dshId: 'c' } },
          conversations: { privateId: { dshId: 'd', copies: [{ dshId: 'd2' }] } },
        },
      },
    })
    const sources = await readIntegrations(home)
    expect(sources.map((s) => s.groups.map((g) => g.members.map((m) => m.sessionId).sort()))).toEqual([
      [['a'], ['b'], ['c']],
      [['a'], ['b', 'b2'], ['c', 'd', 'd2']],
    ])
    expect(sources.every((s) => s.groups.every((g) => g.members.every((m) => m.role === 'annotation')))).toBe(true)
    expect(JSON.stringify(sources)).not.toContain('private')
  })

  it('来源损坏、未知版本及不可信 ID 分别隔离，仍能读取其他实例', async () => {
    await save(bot, '{')
    await save(mapping, { version: 2, chats: {} })
    await save(imports, { version: 1, imports: { key: '../escape' } })
    await save(qq, { version: 2, sessions: { a: 'not-supported' } })
    await save('integrations/dsh-qq/bots/second/state.json', { version: 1, sessions: { a: 'valid' } })
    expect(new Set(await probeIntegrations(home))).toEqual(
      new Set(['ds-bot', 'dsh-aurabot', 'dsh-chat-import', 'dsh-im']),
    )
    const sources = await readIntegrations(home)
    expect(sources).toHaveLength(5)
    expect(sources.find((s) => s.id === 'ds-bot')).toMatchObject({ status: 'unreadable', groups: [] })
    for (const id of ['dsh-aurabot', 'dsh-chat-import']) {
      expect(sources.find((s) => s.id === id)).toMatchObject({ status: 'unsupported', groups: [] })
    }
    expect(sources.filter((s) => s.id.startsWith('dsh-im-qq-'))).toMatchObject([
      { status: 'unsupported', groups: [] },
      { status: 'ok', groups: [{ members: [{ sessionId: 'valid' }] }] },
    ])
  })

  it('拒绝目录联接、文件硬链接及过大的索引', async () => {
    const outside = await save('unrelated/state.json', { version: 1, bots: { hidden: {} } })
    await symlink(dirname(outside), join(home, 'bot'), process.platform === 'win32' ? 'junction' : 'dir')
    const path = join(home, qq)
    await mkdir(dirname(path), { recursive: true })
    await link(outside, path)
    const big = await save(imports, '{}')
    await truncate(big, 17 * 1024 * 1024)
    const sources = await readIntegrations(home)
    expect(sources).toHaveLength(3)
    for (const source of sources) expect(source).toMatchObject({ status: 'unreadable', groups: [] })
  })

  it('指纹只看已知文件，能区分出现、内容更新、同内容替换、实例改名和不可读', async () => {
    const stamps = new Set([await integrationStamp(home)])
    const first = await save(qq, { version: 1, sessions: { secret: 'one' } })
    stamps.add(await integrationStamp(home))
    await save(qq, { version: 1, sessions: { secret: 'longer' } })
    stamps.add(await integrationStamp(home))
    const next = await save('next.json', { version: 1, sessions: { secret: 'longer' } })
    await rename(next, first)
    stamps.add(await integrationStamp(home))
    const moved = join(dirname(dirname(first)), 'new-name')
    await rename(dirname(first), moved)
    const stamp = await integrationStamp(home)
    stamps.add(stamp)
    await readIntegrations(home)
    expect(await integrationStamp(home)).toBe(stamp)
    await mkdir(join(home, bot), { recursive: true })
    stamps.add(await integrationStamp(home))
    expect(stamps.size).toBe(6)
    expect(stamp).not.toContain('new-name')
  })
  it('限制结构深度和节点数，正文中的转义和标点不消耗结构预算', async () => {
    await save(bot, { version: 1, bots: { bot: {} }, extra: '"\\,{{['.repeat(60000) })
    await save(qq, { version: 1, sessions: {}, extra: new Array(150001).fill(0) })
    await save(imports, '['.repeat(110) + '0' + ']'.repeat(110))
    expect(await readIntegrations(home)).toMatchObject([
      { status: 'ok' },
      { status: 'unreadable' },
      { status: 'unreadable' },
    ])
  })

  it('拒绝通过自有 __proto__ 键隐藏的绑定', async () => {
    await save(qq, '{"version":1,"sessions":{"__proto__":"hidden"}}')
    expect(await readIntegrations(home)).toMatchObject([{ status: 'unreadable', groups: [] }])
  })

  it('探测后即使替换成同尺寸、合法的索引，该次读取也拒绝沿用旧身份', async () => {
    const file = await save(bot, { version: 1, bots: { old: {} } })
    const index = await statIndex(directoryLookup(home), ['bot'], 'state.json')
    if (typeof index === 'string') throw new Error('夹具缺少 DS-Bot 索引')
    const next = await save('next.json', { version: 1, bots: { new: {} } })
    await rename(next, file)
    await expect(readIndex(home, ['bot'], 'state.json', index)).rejects.toThrow()
    expect(await readIntegrations(home)).toMatchObject([
      { status: 'ok', groups: [{ members: [{ sessionId: 'new' }] }] },
    ])
  })

  it.runIf(process.platform !== 'win32')('叶文件软链不跟随', async () => {
    const outside = await save('unrelated.json', { version: 1, bots: { hidden: {} } })
    await mkdir(join(home, 'bot'))
    await symlink(outside, join(home, bot))
    expect(await readIntegrations(home)).toMatchObject([{ status: 'unreadable', groups: [] }])
  })
})
