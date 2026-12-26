import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  integrationStamp,
  installations,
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
    const channels = [
      'qq',
      'feishu',
      'wecom',
      'dingtalk',
      'telegram',
      'whatsapp',
      'slack',
      'discord',
      'matrix',
      'imessage',
      'wecom-app',
    ]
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
    expect(sources).toHaveLength(channels.length + 1)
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
    expect(new Set(sources.flatMap((s) => s.groups.map((g) => g.id))).size).toBe(channels.length + 2)
  })

  it('AuraBot V2 迁入主映射后，遗留的人格索引只作标记，迁移状态不跨次复用', async () => {
    const root = 'plugins-data/aurabot/v2/mappings'
    const persona = { chats: { privateRoom: { sessionId: 'prior', sessions: { debug: 'prior-debug' } } } }
    await save(`${root}/personas/privateUser/sessions.json`, persona)
    expect(await probeIntegrations(home)).toEqual(['dsh-aurabot'])
    const before = await readIntegrations(home)
    expect(pick(before, 0).groups).toMatchObject([
      {
        members: [
          { sessionId: 'prior', role: 'binding' },
          { sessionId: 'prior-debug', role: 'binding' },
        ],
      },
    ])
    const main = await save(`${root}/sessions.json`, {
      accountRooms: true,
      chats: { privateRoom: { sessionId: 'now' } },
    })
    const after = await readIntegrations(home)
    expect(JSON.stringify(after)).not.toContain('private')
    expect(new Set(after.map((s) => s.id)).size).toBe(2)
    expect(after.flatMap((s) => s.groups.flatMap((g) => g.members))).toEqual([
      { sessionId: 'now', role: 'binding' },
      { sessionId: 'prior', role: 'annotation' },
      { sessionId: 'prior-debug', role: 'annotation' },
    ])
    await rm(main)
    expect(pick(await readIntegrations(home), 0).groups).toEqual(pick(before, 0).groups)
  })

  it('AuraBot 两种模式复用同一会话只列一次，未识别的模式名不外发，缺失回执保留原始 ID', async () => {
    const dir = 'plugins-data/aurabot/v2/mappings'
    await save(dir + '/sessions.json', {
      chats: {
        secret: { mode: 'live', sessionId: 'session-a', sessions: { live: 'a', debug: 'session-a', privateMode: 'b' } },
      },
    })
    await save(dir + '/owned-sessions.jsonl', '"session-a"\n"session-gone"\n"gone"\n')
    const sources = await readIntegrations(home)
    expect(JSON.stringify(sources)).not.toMatch(/secret|privateMode/)
    const rows = sources.flatMap((source) => source.groups.flatMap((group) => group.members))
    expect(rows).toEqual([
      { sessionId: 'session-a', role: 'binding', modes: ['live', 'debug'] },
      { sessionId: 'b', role: 'binding' },
      { sessionId: 'session-gone', role: 'receipt' },
    ])
  })

  it('AuraBot Canvas 保留并行模式及跨实例关联，旧绑定仅作标记', async () => {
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
        { sessionId: 'c', role: 'annotation' },
      ])
  })

  it('Canvas 只认聊天模块的实例归属，复制与主配置独立，确认导入的旧人格仅标记', async () => {
    const root = 'plugins-data/aurabot/canvas'
    const instance = root + '/data/instances/7ce74651-a359-4288-abcd-fa755df02f3a'
    const state = (sessionId: string) => ({ chats: { private: { sessionId } } })
    await save(mapping, { ...state('main'), accountRooms: true })
    await save(root + '/mappings/personas/alice/sessions.json', state('persona'))
    await save(root + '/data/plugins/@aurabot-plugin/chat/instances/older/sessions.json', state('fallback'))
    await save(instance + '/owner.json', { packageName: '@aurabot-plugin/chat' })
    await save(instance + '/data/sessions.json', state('instance'))
    const other = root + '/data/instances/9fe74651-a359-4288-abcd-fa755df02f3a'
    await save(other + '/owner.json', { packageName: '@aurabot-plugin/not-chat' })
    await save(other + '/data/sessions.json', state('unrelated'))
    const before = await integrationStamp(home)
    const sources = await readIntegrations(home)
    expect(
      sources.flatMap((source) => source.groups.flatMap((g) => g.members.map((m) => [m.sessionId, m.role]))).sort(),
    ).toEqual([
      ['fallback', 'binding'],
      ['instance', 'binding'],
      ['main', 'binding'],
      ['persona', 'annotation'],
    ])
    const copy = sources.find((s) => s.groups.some((g) => g.members.some((m) => m.sessionId === 'instance')))
    expect(await copy?.current?.()).toBe(true)
    await save(instance + '/owner.json', { packageName: '@aurabot-plugin/not-chat' })
    expect(await copy?.current?.()).toBe(false)
    expect(await integrationStamp(home)).not.toBe(before)
    expect(JSON.stringify(await readIntegrations(home))).not.toContain('"sessionId":"instance"')
  })

  it('Canvas 其他模块自己的 sessions.json 不触发聊天探测或阻断其他来源的迁移', async () => {
    const dir = 'plugins-data/aurabot/canvas/data/instances/9fe74651-a359-4288-abcd-fa755df02f3a'
    await save(dir + '/owner.json', { packageName: '@aurabot-plugin/not-chat' })
    await save(dir + '/data/sessions.json', { unrelated: true })
    const initial = await integrationStamp(home)
    expect(await probeIntegrations(home)).toEqual([])
    expect(await readIntegrations(home)).toEqual([])
    await save(dir + '/data/sessions.json', { chats: { room: { sessionId: 'copy' } } })
    expect(await integrationStamp(home)).toEqual(initial)
    await save(dir + '/owner.json', { packageName: '@aurabot-plugin/chat' })
    expect(await integrationStamp(home)).not.toEqual(initial)
    expect(await probeIntegrations(home)).toEqual(['dsh-aurabot'])
    expect((await readIntegrations(home)).flatMap((s) => s.groups.flatMap((g) => g.members))).toEqual([
      { role: 'binding', sessionId: 'copy' },
    ])
  })

  it('批注、导入来源和重导副本保留关联，不返回私有内容或源路径', async () => {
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
      [['a'], ['b'], ['b2'], ['d'], ['d2'], ['c']],
    ])
    expect(sources.every((s) => s.groups.every((g) => g.members.every((m) => m.role === 'annotation')))).toBe(true)
    expect(JSON.stringify(sources)).not.toContain('private')
  })

  it('宿主参与解析的 peer 依赖同样参与全 home 判断', async () => {
    await save('profiles/main/package.json', {
      dependencies: {},
      peerDependencies: { alias: 'npm:dsh-aurabot-qq@2.0.0-beta.67' },
    })
    expect((await installations(home)).status('dsh-aurabot')).toBe('installed')
  })

  it('profile 依赖、npm 别名、禁用、旧名与只剩包入口均按整个 home 判断', async () => {
    await save('profiles/desktop/package.json', {
      dependencies: { 'ds-bot': 'file:private', alias: 'npm:@xmanrui/dsh-im@^1', 'dsh-session-manager': '*' },
      optionalDependencies: { 'dsh-bot': '*' },
    })
    await save('profiles/second/package.json', { dsh: { profile: { bundles: ['dsh-aurabot-qq', 'dsh-light-guard'] } } })
    const first = await installations(home)
    for (const provider of [
      'ds-bot',
      'dsh-im',
      'dsh-aurabot',
      'hkkz9522-session-manager',
      'dsh-qingzhou',
      'dsh-bot-recovery',
    ] as const)
      expect(first.status(provider)).toBe('installed')
    expect(first.status('dsh-chat-import')).toBe('uninstalled')
    await mkdir(join(home, 'profiles/desktop/node_modules/dsh-chat-import'), { recursive: true })
    const next = await installations(home)
    expect(next.stamp).not.toBe(first.stamp)
    expect(next.status('dsh-chat-import')).toBe('installed')
    const outside = await save('unrelated/package.json', { dependencies: {} })
    await symlink(dirname(outside), join(home, 'profiles/linked'), process.platform === 'win32' ? 'junction' : 'dir')
    await save('profiles/second/package.json', { dependencies: {} })
    const incomplete = await installations(home)
    expect(incomplete.status('dsh-aurabot')).toBe('unknown')
    expect(incomplete.status('ds-bot')).toBe('installed')
  })

  it('工作区标注和 DSH-Bot 多份存储独立识别，不外发工作区键和机器人身份', async () => {
    await save('dsh-session-manager/workspace-archives.v1.json', {
      version: 1,
      workspaces: { private: { sessionIds: ['ann'] } },
    })
    await save('storages/dsh_bot_main_session.json', {
      unit: { name: 'dsh_bot_main_session', version: 1 },
      tables: { bindings: { '["private",1]': { botId: 'private', botCreatedAt: 1, sessionId: 'bot' } } },
    })
    await save('storages/dsh_bot_groups.json', {
      unit: { name: 'dsh_bot_groups', version: 1 },
      tables: { groups: { private: { rootSessionId: 'room' } } },
    })
    const sources = await readIntegrations(home)
    expect(
      sources
        .flatMap((s) => s.groups.flatMap((g) => g.members))
        .map((m) => m.sessionId)
        .sort(),
    ).toEqual(['ann', 'bot', 'room'])
    expect(new Set(sources.map((s) => s.id)).size).toBe(3)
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

  it('AuraBot 历代旧目录（V2 旧版、升级前人格、Canvas 旧版与扁平副实例）与空绑定项均正确识别', async () => {
    // 升级前布局：config/.layout-v2 存在且 v2/config/.layout-v2 缺席，v2/mappings 不存在
    await save('plugins-data/aurabot/config/.layout-v2', '2\n')
    await save('plugins-data/aurabot/mappings/personas/private-pre/sessions.json', {
      chats: { room: { sessionId: 'pre-persona', sessions: { live: 'pre-persona', debug: null } } },
    })
    // V2 legacy + legacy persona（accountRooms: true 合并后人格仅作标记）
    await save('plugins-data/aurabot/v2/sessions.json', {
      accountRooms: true,
      chats: { room: { sessionId: 'v2-legacy-main' }, empty: { sessionId: '', sessions: { live: '' } } },
    })
    await save('plugins-data/aurabot/v2/persona-data/private-p/sessions.json', {
      chats: { room: { sessionId: 'v2-legacy-persona' } },
    })
    // Canvas legacy + legacy persona + flat instance
    await save('plugins-data/aurabot/canvas/sessions.json', {
      chats: { room: { sessionId: 'canvas-legacy-main' } },
    })
    await save('plugins-data/aurabot/canvas/persona-data/private-cp/sessions.json', {
      chats: { room: { sessionId: 'canvas-legacy-persona' } },
    })
    await save('plugins-data/aurabot/canvas/modules-data/chat/instances/private-flat/sessions.json', {
      chats: { room: { sessionId: 'canvas-flat' } },
    })
    const sources = await readIntegrations(home)
    expect(sources.every((s) => s.status === 'ok')).toBe(true)
    expect(JSON.stringify(sources)).not.toContain('private-')
    expect(sources.flatMap((s) => s.groups.flatMap((g) => g.members.map((m) => [m.sessionId, m.role]))).sort()).toEqual(
      [
        ['canvas-flat', 'binding'],
        ['canvas-legacy-main', 'binding'],
        ['canvas-legacy-persona', 'binding'],
        ['pre-persona', 'binding'],
        ['v2-legacy-main', 'binding'],
        ['v2-legacy-persona', 'annotation'],
      ],
    )
  })

  it('轻舟清册中的 null 标题按空标题处理', async () => {
    await save('storages/dsh-light-guard/archive-index.json', {
      version: 1,
      entries: [{ sessionId: 'archived-one', workspace: '--p--', title: null }],
    })
    const sources = await readIntegrations(home)
    expect(sources).toMatchObject([
      {
        provider: 'dsh-qingzhou',
        status: 'ok',
        groups: [
          { members: [{ sessionId: 'archived-one', role: 'binding' }], archive: { projectDir: '--p--', title: '' } },
        ],
      },
    ])
  })

  it('多 profile 回归：作用域包入口、空 profile、dev 依赖、无版本 npm 别名与 node_modules 联接按最严口径判定', async () => {
    await save('profiles/a/package.json', { dependencies: {} })
    await save('profiles/b/package.json', {
      dependencies: {},
      devDependencies: { custom: 'npm:ds-bot' },
    })
    await mkdir(join(home, 'profiles/a/node_modules/@xmanrui/dsh-im'), { recursive: true })
    await mkdir(join(home, 'profiles/a/node_modules/@dsh-external/dsh-session-manager'), { recursive: true })
    // 忽略 profiles 根下的非目录普通文件
    await save('profiles/.DS_Store', 'junk')
    const first = await installations(home)
    expect(first.status('ds-bot')).toBe('installed')
    expect(first.status('dsh-im')).toBe('installed')
    expect(first.status('hkkz9522-session-manager')).toBe('installed')
    expect(first.status('dsh-qingzhou')).toBe('uninstalled')
    expect(first.status('dsh-aurabot')).toBe('uninstalled')

    // 空 profile 目录（缺 package.json）使未命中的插件退回 unknown，已命中的仍为 installed
    await mkdir(join(home, 'profiles/empty-profile'), { recursive: true })
    const second = await installations(home)
    expect(second.stamp).not.toBe(first.stamp)
    expect(second.status('ds-bot')).toBe('installed')
    expect(second.status('dsh-qingzhou')).toBe('unknown')

    // 移除空目录，改为把 node_modules 换成联接：同样退回 unknown（拒绝跟随联接）
    await rm(join(home, 'profiles/empty-profile'), { recursive: true, force: true })
    const target = join(home, 'elsewhere-nm')
    await mkdir(target, { recursive: true })
    await symlink(target, join(home, 'profiles/b/node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    const third = await installations(home)
    expect(third.stamp).not.toBe(first.stamp)
    expect(third.status('dsh-qingzhou')).toBe('unknown')
    expect(third.status('ds-bot')).toBe('installed')
  })
})
