import { mkdir, readFile, readdir, realpath, rename, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG } from '../../../src/server/config.js'
import { MANIFEST_BATCH_FLUSH_SIZE } from '../../../src/server/services/trash/manifest.js'
import { ROUTES } from '../../../src/shared/routes.js'
import { WIRE_VALUE_GUARDS } from '../../../src/shared/wire.js'
import { pick } from '../../support/fixture.js'
import { createWorld, failureOf, okValue, type IntegrationWorld } from './support/api.js'
import {
  PROJECT_DIR,
  makeHome,
  removeHome,
  seedFile,
  seedSession,
  seedTrashDir,
  pathExists,
  sessionLogLines,
  zstdFrame,
  zstdSessionLog,
} from './support/world.js'

async function bot(w: IntegrationWorld, current = 'current') {
  await mkdir(join(w.home, 'bot'), { recursive: true })
  await writeFile(
    join(w.home, 'bot', 'state.json'),
    JSON.stringify({
      version: 1,
      bots: { old: { id: 'old', sessionId: current, segments: [{ sessionId: 'old' }, { sessionId: 'lost' }] } },
      rooms: {},
      token: 'NEVER-REPORT',
    }),
  )
}
async function inspect(w: IntegrationWorld) {
  const value = okValue(await w.request(ROUTES.integrations.path))
  if (!WIRE_VALUE_GUARDS.integrations(value)) throw Error('invalid integrations response')
  return value
}

async function profile(
  w: IntegrationWorld,
  name: string,
  dependencies: Record<string, string> = {},
  bundles: string[] = [],
) {
  return seedFile(
    join(w.home, 'profiles', name, 'package.json'),
    JSON.stringify({ dependencies, dsh: { profile: { bundles } } }),
  )
}

it('DSH_HOME 为目录链接时，普通会话可移入并恢复，绑定后仍受保护', async ({ onTestFinished }) => {
  const parent = await makeHome()
  onTestFinished(() => removeHome(parent))
  const row = { sessionId: 'ordinary', projectDir: PROJECT_DIR, subagent: false }
  const w = await createWorld({ host: { corpus: [row], projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'desktop')
  const dir = await seedSession(w.home, row)
  const target = join(parent, 'data')
  await rename(w.home, target)
  await symlink(target, w.home, process.platform === 'win32' ? 'junction' : 'dir')

  expect(await w.apply('delete', [row.sessionId])).toMatchObject([{ ok: true }])
  expect(await pathExists(dir)).toBe(false)
  const entry = pick(await w.list(), 0)
  expect(entry.sessionId).toBe(row.sessionId)
  expect(await w.apply('restore', [entry.id])).toMatchObject([{ ok: true }])
  expect(await pathExists(dir)).toBe(true)

  await profile(w, 'desktop', { 'ds-bot': '*' })
  await bot(w, row.sessionId)
  expect((await inspect(w)).sources).toMatchObject([{ installation: 'installed' }])
  expect(await w.apply('delete', [row.sessionId])).toMatchObject([
    { ok: false, error: { details: { text: { code: 'integration-protected' } } } },
  ])
  expect(await pathExists(dir)).toBe(true)
})

it('共享 home · 任何 profile 的依赖即使未启用也保护整段，清单未齐不推断卸载', async ({ onTestFinished }) => {
  const corpus = ['old', 'current'].map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false }))
  const w = await createWorld({
    host: { corpus, projectDirOf: PROJECT_DIR, archivedIds: ['old'], archived: (id) => id === 'old' },
  })
  onTestFinished(() => w.cleanup())
  for (const row of corpus) await seedSession(w.home, row)
  await bot(w)
  const source = async () => pick((await inspect(w)).sources, 0)
  expect(await source()).toMatchObject({ installation: 'unknown' })
  await profile(w, 'desktop')
  const other = await profile(w, 'private-profile', { 'ds-bot': 'link:PRIVATE_PATH' })
  const installed = await source()
  expect(installed).toMatchObject({ installation: 'installed' })
  expect(JSON.stringify(installed)).not.toMatch(/private-profile|PRIVATE_PATH/)
  expect(await w.apply('delete', ['old', 'current'])).toMatchObject([
    { ok: false, error: { code: 'sessiondelete/live' } },
    { ok: false, error: { code: 'sessiondelete/live' } },
  ])
  await writeFile(other, '{')
  expect(await source()).toMatchObject({ installation: 'unknown' })
  expect(await w.apply('delete', ['old'])).toMatchObject([{ ok: false }])
  await profile(w, 'private-profile')
  expect(await source()).toMatchObject({ installation: 'uninstalled' })
})

async function migrate(w: IntegrationWorld, integrationRevision: string, ids: string[], integrationGroups?: string[]) {
  const result = okValue(
    await w.request(ROUTES.apply.path, {
      method: 'POST',
      body: {
        action: 'delete',
        ids,
        filterGuard: { integrationRevision, integrationGroups, extraIds: [], ownedIds: ids },
      },
    }),
  )
  if (!WIRE_VALUE_GUARDS.apply(result)) throw Error('invalid apply response')
  return result
}

// 实际执行 380 次目录 rename，Windows 并行跑全套时磁盘等待可能超过 30 秒。这里只验完整性，不设性能门。
it('第三方 · 190 段必须整组确认，包含末段，恢复后归档和关联仍在', async ({ onTestFinished }) => {
  const archivedIds = Array.from({ length: 189 }, (_, index) => `part-${index}`)
  const corpus = [...archivedIds, 'now'].map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false }))
  const w = await createWorld({
    host: { corpus, archivedIds, archived: (id) => id !== 'now', projectDirOf: PROJECT_DIR, members: {} },
  })
  onTestFinished(() => w.cleanup())
  await Promise.all(corpus.map((row) => seedSession(w.home, row)))
  const segments = archivedIds.map((sessionId) => ({ sessionId }))
  const data = JSON.stringify({ version: 1, bots: { demo: { sessionId: 'now', segments } } })
  await mkdir(join(w.home, 'bot'))
  const source = join(w.home, 'bot', 'state.json')
  await writeFile(source, data)
  await profile(w, 'web')
  const before = await inspect(w)
  const selected = [...archivedIds, 'now']
  const group = pick(pick(before.sources, 0).groups, 0)
  expect(group.members.filter((row) => row.movable)).toHaveLength(190)
  expect((await migrate(w, before.revision, selected.slice(0, 100), [group.id])).every((r) => !r.ok)).toBe(true)
  expect(await w.list()).toEqual([])
  const moved = await migrate(w, before.revision, selected, [group.id])
  expect(moved).toHaveLength(selected.length)
  expect(moved.filter((row) => !row.ok)).toEqual([])
  const entries = await w.list()
  expect(entries.map((row) => row.sessionId).sort()).toEqual([...selected].sort())
  const after = await inspect(w)
  const rows = after.sources.flatMap((s) => s.groups.flatMap((g) => g.members))
  expect(rows.filter((row) => row.movable)).toHaveLength(0)
  expect(rows.filter((row) => row.location === 'trash' && row.archived)).toHaveLength(189)
  expect(rows).toContainEqual(expect.objectContaining({ sessionId: 'now', location: 'trash', archived: false }))
  const restored = await w.apply(
    'restore',
    entries.map((entry) => entry.id),
  )
  expect(restored).toHaveLength(selected.length)
  expect(restored.filter((row) => !row.ok)).toEqual([])
  expect((await inspect(w)).sources).toEqual(before.sources)
  expect(await readFile(source, 'utf8')).toBe(data)
}, 60_000)

it('190 段混合位置 · 4 条待迁、10 条已入站、176 条缺失，普通入口不能拆段，迁后统一管理 14 条', async ({
  onTestFinished,
}) => {
  const parts = Array.from({ length: 190 }, (_, i) => `session-segment-${i}`)
  const inTrash = parts.slice(0, 10)
  const onHost = parts.slice(-4)
  const corpus = [...inTrash, ...onHost].map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false }))
  const w = await createWorld({ host: { corpus, projectDirOf: PROJECT_DIR, members: {} } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'desktop')
  await profile(w, 'web')
  await Promise.all(corpus.map((row) => seedSession(w.home, row)))
  expect((await w.apply('delete', inTrash)).every((o) => o.ok)).toBe(true)
  const initial = await w.list()
  const notes = join(w.home, 'bot', 'segment-notes')
  await mkdir(notes, { recursive: true })
  for (const id of parts.slice(0, -1)) await writeFile(join(notes, id + '.md'), 'note')
  await writeFile(join(notes, 'unrelated.md'), 'other')
  await seedFile(
    join(w.home, 'bot/state.json'),
    JSON.stringify({
      version: 1,
      bots: {
        demo: {
          segments: parts.slice(0, -1).map((sessionId) => ({ sessionId })),
          sessionId: pick(parts, 189),
        },
      },
    }),
  )
  const { sources, revision } = await inspect(w)
  const group = pick(pick(sources, 0).groups, 0)
  expect(group.members.filter((m) => m.location === 'missing')).toHaveLength(176)
  expect(group.members.filter((m) => m.hasSegmentNote)).toHaveLength(189)
  expect(group.segmentNotes).toBeUndefined()
  expect(group.members.filter((m) => m.location === 'trash')).toHaveLength(10)
  expect(group.members.filter((m) => m.movable).map((m) => m.sessionId)).toEqual(onHost)
  expect(await w.apply('delete', [pick(onHost, 0)])).toMatchObject([{ ok: false }])
  expect((await migrate(w, revision, onHost, [group.id])).every((o) => o.ok)).toBe(true)
  const after = pick(pick((await inspect(w)).sources, 0).groups, 0)
  const rows = await w.list()
  expect(rows).toHaveLength(14)
  expect(rows).toEqual(expect.arrayContaining(initial))
  expect(new Set(after.trashEntryIds)).toEqual(new Set(rows.map((row) => row.id)))
  expect(after.segmentNotes).toBeUndefined()
  expect(await readdir(notes)).toHaveLength(190)
  const result = await w.apply(
    'purge',
    rows.map((row) => row.id),
  )
  expect(result.every((o) => o.ok)).toBe(true)
  expect(await w.list()).toEqual([])
  const plan = pick(pick((await inspect(w)).sources, 0).groups, 0).segmentNotes
  expect(plan).toMatchObject({ groupId: group.id, count: 189, bytes: 756 })
  expect(pick(result, 0)).toMatchObject({ value: { segmentNotes: plan } })
  expect(await readdir(notes)).toHaveLength(190)
  expect(
    okValue(
      await w.request(ROUTES.cleanSegmentNotes.path, {
        method: 'POST',
        body: { groupId: group.id, revision: plan?.revision },
      }),
    ),
  ).toEqual({ removed: 189, freedBytes: 756 })
  expect(await readdir(notes)).toEqual(['unrelated.md'])
  expect(pick(pick((await inspect(w)).sources, 0).groups, 0).segmentNotes).toBeUndefined()
}, 60_000)

it('隐藏入口时仍可探测已知来源并保护绑定，探测只返回产品名称标识', async ({ onTestFinished }) => {
  const w = await createWorld({
    config: { ...DEFAULT_CONFIG, integrationDisplay: 'hidden' },
    host: { projectDirOf: PROJECT_DIR },
  })
  onTestFinished(() => w.cleanup())
  await seedSession(w.home, { sessionId: 'current' })
  await bot(w)
  await mkdir(join(w.home, 'sessions-archive'))
  for (const name of ['secret1', 'secret2']) {
    const folder = join(w.home, 'integrations', 'dsh-qq', 'bots', name)
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'state.json'), '{')
  }
  const result = okValue(await w.request(ROUTES.capabilities.path))
  expect(result).toMatchObject({
    integrationDisplay: 'hidden',
    integrationSources: ['ds-bot', 'dsh-im', 'dsh-qingzhou'],
  })
  expect(JSON.stringify(result)).not.toMatch(/secret|current|NEVER-REPORT/)
  const { sources } = await inspect(w)
  expect(sources.map((source) => source.provider)).toEqual(['ds-bot', 'dsh-im', 'dsh-im', 'dsh-qingzhou'])
  expect(new Set(sources.map((source) => source.id)).size).toBe(sources.length)
  expect(await w.apply('delete', ['current'])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
})

it('未检测到任何来源时也能读取始终显示的设置', async ({ onTestFinished }) => {
  const w = await createWorld({ config: { ...DEFAULT_CONFIG, integrationDisplay: 'always' } })
  onTestFinished(() => w.cleanup())
  expect(okValue(await w.request(ROUTES.capabilities.path))).toMatchObject({ integrationDisplay: 'always' })
})

it('AuraBot 的创建回执只补登记未见于映射的 ID，不能拼成对话、扩大迁移或阻止永久删除', async ({ onTestFinished }) => {
  const corpus = ['current', 'retired', 'receipt'].map((sessionId) => ({
    sessionId,
    projectDir: PROJECT_DIR,
    subagent: false,
  }))
  const w = await createWorld({ host: { corpus, projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web', { 'dsh-aurabot-qq': '*' })
  await Promise.all(corpus.map((row) => seedSession(w.home, row)))
  const folder = join(w.home, 'plugins-data/aurabot/v2/mappings')
  await seedFile(
    join(folder, 'sessions.json'),
    JSON.stringify({
      chats: { room: { sessionId: 'current' } },
      bindings: { old: { chatId: 'room', sessionId: 'retired' } },
    }),
  )
  const data = '\uFEFF"session-current"\n"retired"\r\n\n"receipt"\n"session-receipt"\n'
  const path = await seedFile(join(folder, 'owned-sessions.jsonl'), data)
  const groups = async () => (await inspect(w)).sources.flatMap((s) => s.groups)
  expect((await groups()).flatMap((g) => g.members).map((row) => [row.sessionId, row.role, row.movable])).toEqual([
    ['current', 'binding', false],
    ['retired', 'annotation', false],
    ['receipt', 'receipt', false],
  ])
  expect((await w.apply('delete', ['retired', 'receipt'])).every((result) => result.ok)).toBe(true)
  await w.empty()
  expect(await w.list()).toEqual([])
  await profile(w, 'web')
  expect(
    (await groups())
      .flatMap((g) => g.members)
      .filter((row) => row.movable)
      .map((row) => row.sessionId),
  ).toEqual(['current'])
  expect(await readFile(path, 'utf8')).toEqual(data)
  await writeFile(path, '{"secret":"NEVER-REPORT"}\n')
  const after = await inspect(w)
  expect(JSON.stringify(after)).not.toContain('NEVER-REPORT')
  expect(after.sources.flatMap((s) => s.groups.flatMap((g) => g.members.filter((row) => row.movable)))).toHaveLength(1)
})

it('AuraBot V2 · 其他会话识别正式和调试绑定，两个模式都禁止移入', async ({ onTestFinished }) => {
  const corpus = ['live', 'debug'].map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false }))
  const w = await createWorld({ host: { corpus, projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  for (const row of corpus) await seedSession(w.home, row)
  await seedFile(
    join(w.home, 'plugins-data/aurabot/v2/mappings/sessions.json'),
    JSON.stringify({
      accountRooms: true,
      chats: { privateRoom: { sessionId: 'live', sessions: { live: 'live', debug: 'session-debug' } } },
      bindings: { live: { chatId: 'privateRoom', sessionId: 'session-live' } },
    }),
  )
  expect(okValue(await w.request(ROUTES.capabilities.path))).toMatchObject({ integrationSources: ['dsh-aurabot'] })
  const { sources } = await inspect(w)
  expect(JSON.stringify(sources)).not.toContain('privateRoom')
  expect(sources.flatMap((s) => s.groups.flatMap((g) => g.members))).toMatchObject([
    { sessionId: 'live', role: 'binding', modes: ['live'], reason: 'protected', movable: false },
    { sessionId: 'debug', role: 'binding', modes: ['debug'], reason: 'protected', movable: false },
  ])
  expect(await w.apply('delete', ['live', 'debug'])).toMatchObject([
    { ok: false, error: { code: 'sessiondelete/live' } },
    { ok: false, error: { code: 'sessiondelete/live' } },
  ])
  expect(await w.list()).toEqual([])
})

it('AuraBot V2 · 卸载后按聊天迁移正式与调试会话，历史绑定不随迁', async ({ onTestFinished }) => {
  const corpus = ['live', 'debug', 'former'].map((sessionId) => ({
    sessionId,
    projectDir: PROJECT_DIR,
    subagent: false,
  }))
  const w = await createWorld({ host: { corpus, projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  for (const row of corpus) await seedSession(w.home, row)
  await profile(w, 'desktop')
  const path = await seedFile(
    join(w.home, 'plugins-data/aurabot/v2/mappings/sessions.json'),
    JSON.stringify({
      chats: { room: { sessionId: 'session-live', sessions: { live: 'live', debug: 'debug' } } },
      bindings: { former: { chatId: 'room', sessionId: 'former' } },
    }),
  )
  const { sources, revision } = await inspect(w)
  const group = pick(pick(sources, 0).groups, 0)
  expect(group.members.map((m) => [m.sessionId, m.movable])).toEqual([
    ['live', true],
    ['debug', true],
    ['former', false],
  ])
  const result = await migrate(w, revision, ['live', 'debug'], [group.id])
  expect(result).toMatchObject([{ ok: true }, { ok: true }])
  expect((await w.list()).map((row) => row.sessionId).sort()).toEqual(['debug', 'live'])
  expect(await readFile(path, 'utf8')).toContain('former')
})

it('AuraBot V2 · 旧绑定仅作标记，彻底删除前重新绑定会拦截，解绑即放行', async ({ onTestFinished }) => {
  const old = { sessionId: 'old', projectDir: PROJECT_DIR, subagent: false }
  const w = await createWorld({
    host: { corpus: [old], projectDirOf: PROJECT_DIR, archivedIds: ['old'], archived: true },
  })
  onTestFinished(() => w.cleanup())
  await seedSession(w.home, old)
  const dir = join(w.home, 'plugins-data/aurabot/v2/mappings')
  const bindings = { old: { chatId: 'room', sessionId: 'session-old' } }
  const previous = JSON.stringify({ chats: {}, bindings })
  const index = await seedFile(join(dir, 'sessions.json'), previous)
  await seedFile(join(dir, 'owned-sessions.jsonl'), '"session-old"\n')
  const rows = async () => (await inspect(w)).sources.flatMap((s) => s.groups.flatMap((g) => g.members))
  expect(await rows()).toMatchObject([{ sessionId: 'old', role: 'annotation', archived: true, movable: false }])
  expect(await w.apply('delete', ['old'])).toMatchObject([{ ok: true }])
  const entry = pick(await w.list(), 0)
  expect(await rows()).toMatchObject([{ location: 'trash', entryId: entry.id, role: 'annotation' }])

  await writeFile(index, JSON.stringify({ chats: { room: { sessionId: 'session-old' } }, bindings }))
  expect(await w.apply('purge', [entry.id])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
  expect(await w.list()).toEqual([entry])
  await writeFile(index, previous)
  expect(await w.apply('purge', [entry.id])).toMatchObject([{ ok: true }])
  expect(await w.list()).toEqual([])
  expect(await readFile(index, 'utf8')).toBe(previous)
})

it('AuraBot V2 · 升级后只按新目录保护，原地保留的旧副本不再阻止清空', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await seedSession(w.home, { sessionId: 'old' })
  const root = join(w.home, 'plugins-data/aurabot')
  await seedFile(join(root, 'config/.layout-v2'), '2\n')
  await seedFile(join(root, 'mappings/sessions.json'), JSON.stringify({ chats: { room: { sessionId: 'old' } } }))
  expect(await w.apply('delete', ['old'])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])

  await seedFile(join(root, 'v2/config/.layout-v2'), '2\n')
  expect((await inspect(w)).sources).toEqual([])
  await seedFile(
    join(root, 'v2/mappings/sessions.json'),
    JSON.stringify({ chats: {}, bindings: { old: { chatId: 'room', sessionId: 'old' } } }),
  )
  expect(await w.apply('delete', ['old'])).toMatchObject([{ ok: true }])
  await w.empty()
  expect(await w.list()).toEqual([])
})

it('第三方 · 大量导入记录不能挤掉另一插件的当前绑定保护', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await seedSession(w.home, { sessionId: 'old' })
  const im = join(w.home, 'integrations', 'dsh-qq', 'bots', 'one')
  const imported = join(w.home, 'dsh-chat-import')
  await mkdir(im, { recursive: true })
  await mkdir(imported)
  await writeFile(join(im, 'state.json'), JSON.stringify({ version: 1, sessions: { secret: 'old' } }))
  const imports = Object.fromEntries(Array.from({ length: 25_000 }, (_, i) => [`source${i}`, `id${i}`]))
  await writeFile(join(imported, 'imports.json'), JSON.stringify({ version: 1, imports }))
  expect(await w.apply('delete', ['old'])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
})

it('第三方 · 前一个插件的历史段占满展示预算后，后续来源的绑定仍能阻止移入与永久删除', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  for (const sessionId of ['kept', 'trashed']) await seedSession(w.home, { sessionId })
  await w.apply('delete', ['trashed'])
  const entries = await w.list()
  expect(entries).toHaveLength(1)
  const segments = Array.from({ length: 24_999 }, (_, i) => ({ sessionId: `segment-${i}` }))
  await mkdir(join(w.home, 'bot'))
  await writeFile(join(w.home, 'bot', 'state.json'), JSON.stringify({ version: 1, bots: { demo: { segments } } }))
  const im = join(w.home, 'integrations', 'dsh-qq', 'bots', 'one')
  await mkdir(im, { recursive: true })
  await writeFile(join(im, 'state.json'), JSON.stringify({ version: 1, sessions: { a: 'kept', b: 'trashed' } }))
  expect(await w.apply('delete', ['kept'])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
  expect(
    await w.apply(
      'purge',
      entries.map((row) => row.id),
    ),
  ).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
  expect(await w.list()).toEqual(entries)
})

it('第三方 · 绑定超过缓存容量后，只拦本次实际命中的两代 ID', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  for (const sessionId of ['free', 'kept']) await seedSession(w.home, { sessionId })
  const sessions = Array.from({ length: 25_000 }, (_, i) => `agent-${i}`)
  sessions.push('session-kept')
  await mkdir(join(w.home, 'bot'))
  await writeFile(join(w.home, 'bot', 'state.json'), JSON.stringify({ version: 1, agents: { demo: { sessions } } }))
  expect(await w.apply('delete', ['free'])).toMatchObject([{ ok: true }])
  expect(await w.apply('delete', ['kept'])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
})

it('第三方 · 前两个有效索引占完列表字节预算，后续渠道的绑定仍能保护会话', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await seedSession(w.home, { sessionId: 'kept' })
  const bots = join(w.home, 'integrations', 'dsh-qq', 'bots')
  for (const name of ['a', 'b', 'c']) {
    const dir = join(bots, name)
    await mkdir(dir, { recursive: true })
    const data = JSON.stringify({ version: 1, sessions: { chat: name === 'c' ? 'kept' : name } })
    await writeFile(join(dir, 'state.json'), name === 'c' ? data : data.padEnd(16 * 1024 * 1024))
  }
  expect(await w.apply('delete', ['kept'])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
})

it('第三方 · 同一会话既是历史段也是另一来源的当前绑定，两种 id 都受保护且不泄露账号', async ({ onTestFinished }) => {
  const old = { sessionId: 'session-old', projectDir: PROJECT_DIR, subagent: false }
  const w = await createWorld({
    host: { corpus: [old], archivedIds: [old.sessionId], archived: () => true, projectDirOf: PROJECT_DIR },
  })
  onTestFinished(() => w.cleanup())
  const path = await seedSession(w.home, old)
  await bot(w)
  const im = join(w.home, 'integrations', 'dsh-qq', 'bots', 'private-instance')
  await mkdir(im, { recursive: true })
  await writeFile(
    join(im, 'state.json'),
    JSON.stringify({ version: 1, sessions: { 'private-account': old.sessionId } }),
  )
  const report = await inspect(w)
  expect(JSON.stringify(report)).not.toContain('private-')
  const links = report.sources
    .flatMap((s) => s.groups.flatMap((g) => g.members))
    .filter((m) => m.sessionId === old.sessionId)
  expect(links).toMatchObject([
    { role: 'history', reason: 'protected', movable: false, archived: true },
    { role: 'binding', reason: 'protected', movable: false, archived: true },
  ])
  const group = report.sources
    .flatMap((s) => s.groups)
    .find((g) => g.members.some((m) => m.sessionId === old.sessionId))
  if (!group) throw Error('expected a group covering the protected session')
  const result = await migrate(w, report.revision, [old.sessionId], [group.id])
  expect(result).toMatchObject([{ ok: false }])
  expect(await w.apply('delete', [old.sessionId])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
  expect(await pathExists(path)).toBe(true)
})

it('第三方 · 语料和批量缓存指向不同项目时不搬任何一份', async ({ onTestFinished }) => {
  const identity = { sessionId: 'old', projectDir: PROJECT_DIR, subagent: false }
  const stale = { ...identity, projectDir: 'other', title: 'other' }
  const w = await createWorld({
    host: {
      corpus: [identity],
      cachedRows: { status: 'ready', rows: [stale] },
      archivedIds: ['old'],
      archived: () => true,
      projectDirOf: PROJECT_DIR,
    },
  })
  onTestFinished(() => w.cleanup())
  const path = await seedSession(w.home, identity)
  const other = await seedSession(w.home, stale)
  await profile(w, 'web')
  await bot(w)
  const report = await inspect(w)
  const result = await migrate(w, report.revision, ['old'], [pick(pick(report.sources, 0).groups, 0).id])
  expect(result).toMatchObject([{ ok: false }])
  expect(await pathExists(path)).toBe(true)
  expect(await pathExists(other)).toBe(true)
})

it('第三方 · 普通移入和清空都不能绕开新的聊天绑定，解除绑定后可再次操作', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await seedSession(w.home, { sessionId: 'session-current', projectDir: PROJECT_DIR })
  await bot(w)
  expect(await w.apply('delete', ['session-current'])).toMatchObject([
    { ok: false, error: { code: 'sessiondelete/live' } },
  ])
  await bot(w, 'other')
  expect(await w.apply('delete', ['session-current'])).toMatchObject([{ ok: true }])
  await bot(w)
  expect(
    (
      await w.request(ROUTES.empty.path, {
        method: 'POST',
        body: { revision: (await w.listing()).revision },
      })
    ).body,
  ).toMatchObject({ ok: false, error: { code: 'sessiondelete/live' } })
  expect(await w.list()).toHaveLength(1)
  await bot(w, 'other')
  await w.empty()
  expect(await w.list()).toHaveLength(0)
})

it('彻底删除 · 摘工作区时其他插件接管了子会话，保留整组和工作区', async ({ onTestFinished }) => {
  const child = { sessionId: 'session-current', projectDir: PROJECT_DIR }
  const w = await createWorld({ host: { members: { parent: [child] } } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web', { 'ds-bot': '*' })
  const { entryId, dir } = await seedTrashDir(w.home, { sessionId: 'parent' }, w.clock.value)
  const kept = await seedSession(w.home, child)
  w.host.detach.mockImplementationOnce(() => bot(w))
  expect(await w.apply('purge', [entryId])).toMatchObject([
    { ok: false, error: { code: 'sessiondelete/live', details: { text: { code: 'integration-protected' } } } },
  ])
  expect(await pathExists(dir)).toBe(true)
  expect(await pathExists(kept)).toBe(true)
  expect(w.host.attach).toHaveBeenCalledWith(child.sessionId, 'ws-1', 'if-unassigned')
})

it.for(['摘工作区时', '目录占用重试前'])(
  '普通移入 · %s 新增绑定，保留原目录和工作区',
  async (timing, { onTestFinished }) => {
    const w = await createWorld({ host: { projectDirOf: PROJECT_DIR } })
    onTestFinished(() => w.cleanup())
    await profile(w, 'web', { 'ds-bot': '*' })
    await bot(w, 'other')
    const id = 'session-current'
    const dir = await seedSession(w.home, { sessionId: id })
    if (timing === '摘工作区时') w.host.detach.mockImplementationOnce(() => bot(w))
    else {
      vi.spyOn(w.fs, 'rename').mockImplementationOnce(async () => {
        await bot(w)
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      })
    }
    expect(await w.apply('delete', [id])).toMatchObject([
      { ok: false, error: { code: 'sessiondelete/live', details: { text: { code: 'integration-protected' } } } },
    ])
    expect(await pathExists(dir)).toBe(true)
    expect(await w.list()).toEqual([])
    expect(w.host.attach).toHaveBeenCalledWith(id, 'ws-1', 'if-unassigned')
    expect(w.host.evictLive).not.toHaveBeenCalled()
    expect(w.host.announceRemoved).not.toHaveBeenCalled()
    await bot(w, 'other')
    expect(await w.apply('delete', [id])).toMatchObject([{ ok: true }])
  },
)

it('普通移入 · 目录占用重试前开始活动，保留目录、工作区和活体', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  const sessionId = 'session-current'
  const dir = await seedSession(w.home, { sessionId })
  vi.spyOn(w.fs, 'rename').mockImplementationOnce(async () => {
    w.host.isLive.mockResolvedValue(true)
    throw Object.assign(new Error('busy'), { code: 'EBUSY' })
  })
  expect(await w.apply('delete', [sessionId])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
  expect(await pathExists(dir)).toBe(true)
  expect(await w.list()).toEqual([])
  expect(w.host.attach).toHaveBeenCalledWith(sessionId, 'ws-1', 'if-unassigned')
  expect(w.host.evictLive).not.toHaveBeenCalled()
})

it('卸载后普通入口不能拆走继承任务自己的历史段或当前段', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  const task = { status: 'done', from: 'source', segments: [{ sessionId: 'part' }], sessionId: 'now' }
  await seedFile(join(w.home, 'bot/state.json'), JSON.stringify({ version: 1, bots: { demo: { tasks: [task] } } }))
  for (const sessionId of ['part', 'now', 'source']) await seedSession(w.home, { sessionId })
  for (const id of ['part', 'now']) {
    expect(await w.apply('delete', [id])).toMatchObject([
      { ok: false, error: { details: { text: { code: 'integration-whole' } } } },
    ])
  }
  expect(await w.list()).toEqual([])
  expect(await w.apply('delete', ['source'])).toMatchObject([{ ok: true }])
})

it.for(['读取归档态时', '目录占用重试前'])('恢复 · %s 新增绑定，条目留在回收站', async (timing, { onTestFinished }) => {
  const w = await createWorld({ host: { projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web', { 'ds-bot': '*' })
  const sessionId = 'session-current'
  const dir = await seedSession(w.home, { sessionId })
  expect(await w.apply('delete', [sessionId])).toMatchObject([{ ok: true }])
  const entry = pick(await w.list(), 0)
  if (timing === '读取归档态时')
    w.host.isArchived.mockImplementationOnce(async () => {
      await bot(w)
      return false
    })
  else
    vi.spyOn(w.fs, 'rename').mockImplementationOnce(async () => {
      await bot(w)
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    })
  expect(await w.apply('restore', [entry.id])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
  expect(await pathExists(dir)).toBe(false)
  expect(await w.list()).toEqual([entry])
  expect(w.host.attach).not.toHaveBeenCalled()
  await bot(w, 'other')
  expect(await w.apply('restore', [entry.id])).toMatchObject([{ ok: true }])
})

it('第三方 · 过期预览或替换为非历史段的 id 均不得移入', async ({ onTestFinished }) => {
  const corpus = ['old', 'other'].map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false }))
  const w = await createWorld({
    host: { corpus, archivedIds: ['old', 'other'], archived: () => true, projectDirOf: PROJECT_DIR },
  })
  onTestFinished(() => w.cleanup())
  for (const row of corpus) await seedSession(w.home, row)
  await bot(w)
  await profile(w, 'desktop')
  const { revision, sources } = await inspect(w)
  const group = pick(pick(sources, 0).groups, 0)
  // 缺少一半迁移信息、或混入筛选扩展范围时，不能按普通筛选移入执行。
  for (const guard of [
    { integrationRevision: revision },
    { integrationGroups: [group.id] },
    { integrationRevision: revision, integrationGroups: [group.id], extraIds: ['other'] },
  ]) {
    const invalid = await w.request(ROUTES.apply.path, {
      method: 'POST',
      body: {
        action: 'delete',
        ids: ['old'],
        filterGuard: { extraIds: [], ownedIds: ['old'], ...guard },
      },
    })
    expect(failureOf(invalid)).toMatchObject({ status: 400 })
  }
  expect(w.host.detach).not.toHaveBeenCalled()
  expect(await migrate(w, revision, ['other'], [group.id])).toMatchObject([{ ok: false }])
  expect(await migrate(w, revision, ['old'], ['forged'])).toMatchObject([{ ok: false }])
  await bot(w, 'another')
  expect(await migrate(w, revision, ['old'], [group.id])).toMatchObject([{ ok: false }])
  expect(await w.list()).toHaveLength(0)
})

it.each(['确认前', '写入复核期间'])(
  '第三方 · %s替换了同项目同 ID 的无日期历史段，旧确认不能移入新日志',
  async (stage) => {
    const identity = { sessionId: 'old', projectDir: PROJECT_DIR, subagent: false }
    const w = await createWorld({
      host: { corpus: [identity], archivedIds: ['old'], archived: true, projectDirOf: PROJECT_DIR },
    })
    try {
      await profile(w, 'web')
      const dir = await seedSession(w.home, identity)
      await bot(w)
      const before = await inspect(w)
      const groups = [pick(pick(before.sources, 0).groups, 0).id]
      expect(before.sources.flatMap((s) => s.groups.flatMap((g) => g.members))).toContainEqual(
        expect.objectContaining({ sessionId: 'old', movable: true }),
      )
      const replace = () => seedSession(w.home, { ...identity, createdAt: 99, text: '新会话' })
      if (stage === '确认前') await replace()
      else
        w.host.isArchived.mockImplementationOnce(async () => {
          await replace()
          return true
        })
      expect(await migrate(w, before.revision, ['old'], groups)).toMatchObject([{ ok: false }])
      expect(await pathExists(dir)).toBe(true)
      expect(w.host.detach).not.toHaveBeenCalled()
      expect(await migrate(w, (await inspect(w)).revision, ['old'], groups)).toMatchObject([{ ok: true }])
    } finally {
      await w.cleanup()
    }
  },
)

it.for(['原日志', '绑定索引'])('第三方 · 目录占用后%s变化，不再尝试搬移', async (changed, { onTestFinished }) => {
  const row = { sessionId: 'old', projectDir: PROJECT_DIR, subagent: false }
  const w = await createWorld({ host: { corpus: [row], projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  const dir = await seedSession(w.home, row)
  await bot(w)
  const { revision, sources } = await inspect(w)
  const group = pick(pick(sources, 0).groups, 0)
  const rename = vi.spyOn(w.fs, 'rename').mockImplementationOnce(async () => {
    if (changed === '绑定索引') await bot(w, 'other-session')
    else await seedSession(w.home, { ...row, createdAt: 999, text: '其他内容' })
    throw Object.assign(new Error('busy'), { code: 'EBUSY' })
  })
  expect(await migrate(w, revision, ['old'], [group.id])).toMatchObject([{ ok: false }])
  expect(rename).toHaveBeenCalledTimes(1)
  expect(await pathExists(dir)).toBe(true)
  expect(await w.ledger.raw()).toEqual([])
})

it('宿主未收录的原目录不能算缺失段，旧确认也不能先搬走其余段再回滚', async ({ onTestFinished }) => {
  const row = { sessionId: 'old', projectDir: PROJECT_DIR, subagent: false }
  const w = await createWorld({ host: { corpus: [row], projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  await bot(w)
  await seedSession(w.home, row)
  const before = await inspect(w)
  const group = pick(pick(before.sources, 0).groups, 0)
  expect(group.members.some((member) => member.movable)).toBe(true)
  await mkdir(join(w.home, 'sessions/other/session-lost'), { recursive: true })
  expect(await migrate(w, before.revision, ['old'], [group.id])).toMatchObject([{ ok: false }])
  expect(w.host.detach).not.toHaveBeenCalled()
  expect(w.host.evictLive).not.toHaveBeenCalled()
  expect(pick(pick((await inspect(w)).sources, 0).groups, 0).blocked).toBe('conflict')
})

it('第三方 · 缺失段只保留关联，其他在场段整体迁移，按原清册身份重读', async ({ onTestFinished }) => {
  const corpus = ['old', 'current'].map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false }))
  const w = await createWorld({
    host: { corpus, archivedIds: ['old'], archived: (id) => id === 'old', projectDirOf: PROJECT_DIR, members: {} },
  })
  onTestFinished(() => w.cleanup())
  for (const row of corpus) await seedSession(w.home, row)
  await bot(w)
  await profile(w, 'web')
  expect(okValue(await w.request(ROUTES.capabilities.path))).toMatchObject({ integrations: true })
  const report = await inspect(w)
  expect(JSON.stringify(report)).not.toContain('NEVER-REPORT')
  const rows = report.sources.flatMap((s) => s.groups.flatMap((g) => g.members))
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ sessionId: 'old', location: 'session', movable: true }),
      expect.objectContaining({ sessionId: 'lost', location: 'missing', movable: false }),
      expect.objectContaining({ sessionId: 'current', archived: false, movable: true }),
    ]),
  )
  const result = await migrate(w, report.revision, ['old', 'current'], [pick(pick(report.sources, 0).groups, 0).id])
  expect(result).toMatchObject([{ ok: true }, { ok: true }])
  const after = await inspect(w)
  expect(after.sources.flatMap((s) => s.groups.flatMap((g) => g.members))).toContainEqual(
    expect.objectContaining({
      sessionId: 'old',
      location: 'trash',
      entryId: (await w.list()).find((row) => row.sessionId === 'old')?.id,
      movable: false,
    }),
  )
})

it('第三方 · 摘账本期间原日志被替换，归还工作区且不动新日志', async ({ onTestFinished }) => {
  const row = { sessionId: 'old', projectDir: PROJECT_DIR, subagent: false }
  const w = await createWorld({ host: { corpus: [row], projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  const dir = await seedSession(w.home, row)
  await bot(w)
  const { revision, sources } = await inspect(w)
  const group = pick(pick(sources, 0).groups, 0)
  w.host.detach.mockImplementationOnce(async () => {
    await seedSession(w.home, { ...row, createdAt: 45, text: '新日志' })
  })
  expect(await migrate(w, revision, ['old'], [group.id])).toMatchObject([{ ok: false }])
  expect(await pathExists(dir)).toBe(true)
  expect(w.host.attach).toHaveBeenCalledWith('old', 'ws-1', 'if-unassigned')
  expect(await w.ledger.raw()).toEqual([])
})

it.for(['外部来源', '宿主目录', '后台活动'])(
  '第三方 · 最后一次搬移期间缺失段出现%s，整组撤回',
  async (place, { onTestFinished }) => {
    const row = { sessionId: 'old', projectDir: PROJECT_DIR, subagent: false }
    const w = await createWorld({ host: { corpus: [row], projectDirOf: PROJECT_DIR } })
    onTestFinished(() => w.cleanup())
    await profile(w, 'web')
    const dir = await seedSession(w.home, row)
    await bot(w)
    const { revision, sources } = await inspect(w)
    const group = pick(pick(sources, 0).groups, 0)
    const move = w.fs.rename
    vi.spyOn(w.fs, 'rename').mockImplementationOnce(async (from, to) => {
      await move(from, to)
      if (place === '外部来源') await external(w, archiveRoot, 'current')
      if (place === '宿主目录') await seedSession(w.home, { ...row, sessionId: 'current' })
      if (place === '后台活动') w.host.isLive.mockImplementation(async (id) => id === 'session-current')
    })
    expect(await migrate(w, revision, ['old'], [group.id])).toMatchObject([{ ok: false }])
    expect(await pathExists(dir)).toBe(true)
    if (place === '外部来源') expect(await pathExists(join(w.home, archiveRoot, 'current'))).toBe(true)
    expect(await w.ledger.raw()).toEqual([])
  },
)

it('第三方 · 目标回收站为目录联接时不进入写入流程', async ({ onTestFinished }) => {
  const row = { sessionId: 'old', projectDir: PROJECT_DIR, subagent: false }
  const w = await createWorld({ host: { corpus: [row], projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  const dir = await seedSession(w.home, row)
  await bot(w)
  const linked = join(w.home, 'elsewhere')
  await mkdir(linked)
  await symlink(linked, join(w.home, 'session-trash'), 'junction')
  const { revision, sources } = await inspect(w)
  const group = pick(pick(sources, 0).groups, 0)
  expect(group.members.some((row) => row.movable)).toBe(false)
  expect(await migrate(w, revision, ['old'], [group.id])).toMatchObject([{ ok: false }])
  expect(await pathExists(dir)).toBe(true)
  expect(w.host.detach).not.toHaveBeenCalled()
})

it.each(['末段目录失败', '清册落盘失败', '其他 profile 重新安装'])(
  '第三方 · %s 时撤销整段搬移并保留原目录',
  async (fault) => {
    const corpus = ['old', 'current'].map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false }))
    const w = await createWorld({ host: { corpus, projectDirOf: PROJECT_DIR } })
    try {
      const paths = await Promise.all(corpus.map((row) => seedSession(w.home, row)))
      await bot(w)
      await profile(w, 'web')
      const report = await inspect(w)
      const group = pick(pick(report.sources, 0).groups, 0)
      const rename = w.fs.rename
      if (fault === '清册落盘失败') vi.spyOn(w.domain, 'put').mockRejectedValueOnce(Error('storage unavailable'))
      else
        vi.spyOn(w.fs, 'rename').mockImplementation(async (from, to) => {
          if (fault === '末段目录失败' && from === pick(paths, 1)) throw Error('EXDEV')
          await rename(from, to)
          if (fault === '其他 profile 重新安装' && from === pick(paths, 0))
            await profile(w, 'desktop', { 'ds-bot': '*' })
        })
      expect(await migrate(w, report.revision, ['old', 'current'], [group.id])).toMatchObject([
        { ok: false },
        { ok: false },
      ])
      expect(await Promise.all(paths.map(pathExists))).toEqual([true, true])
      expect(await w.ledger.raw()).toEqual([])
      expect(w.host.attach).toHaveBeenCalledWith('old', 'ws-1', 'if-unassigned')
      expect(w.host.announceRemoved).not.toHaveBeenCalled()
    } finally {
      await w.cleanup()
    }
  },
)

const archiveProject = '--work-project--'
const archiveRoot = join('sessions-archive', archiveProject)
const recoveryRoot = join('dsh-bot-session-recovery', 'a'.repeat(64))

async function external(w: IntegrationWorld, root: string, sessionId: string) {
  const path = await seedSession(w.home, { sessionId, projectDir: archiveProject })
  await mkdir(join(w.home, root), { recursive: true })
  // 与外部目录扫描使用同一个规范路径，避免 Windows 临时目录短名让 rename 故障注入失效。
  const target = join(await realpath(w.home), root, sessionId)
  await rename(path, target)
  return { target, path }
}

it.each(['头和消息合帧', '头跨帧', '头后多空行', '空行在头前', '换行在下一帧'])(
  '外部归档 · %s 时可预览，拒绝迁移并保留原件',
  async (defect) => {
    const sessionId = 'session-framing'
    const w = await createWorld({ host: { corpus: [], projectDirOf: () => undefined, workspaceOf: () => undefined } })
    try {
      await profile(w, 'web')
      const { target, path } = await external(w, archiveRoot, sessionId)
      const file = join(target, 'session.v4.jsonl.zstd')
      const lines = sessionLogLines({ sessionId, text: '保留预览' })
      const header = pick(lines, 0)
      const event = pick(lines, 1)
      let original = zstdFrame(lines)
      if (defect === '头跨帧')
        original = Buffer.concat([zstdCompressSync(header.slice(0, 10)), zstdFrame([header.slice(10), event])])
      if (defect === '头后多空行') original = Buffer.concat([zstdFrame([header, '']), zstdFrame([event])])
      if (defect === '空行在头前') original = Buffer.concat([zstdFrame(['']), zstdFrame([header]), zstdFrame([event])])
      if (defect === '换行在下一帧') original = Buffer.concat([zstdCompressSync(header), zstdFrame(['', event])])
      await writeFile(file, original)
      const { revision, sources } = await inspect(w)
      const group = pick(pick(sources, 0).groups, 0)
      const row = pick(group.members, 0)
      const detail = await w.request(ROUTES.integrationDetail.path, {
        method: 'POST',
        body: { sessionId, readKey: row.readKey },
      })
      expect(okValue(detail)).toMatchObject({ blocks: [{ kind: 'user', text: '保留预览' }] })
      expect(await migrate(w, revision, [sessionId], [group.id])).toMatchObject([{ ok: false }])
      expect(row.movable).toBe(false)
      expect(await readFile(file)).toEqual(original)
      expect(await pathExists(path)).toBe(false)
      expect(await w.list()).toEqual([])
    } finally {
      await w.cleanup()
    }
  },
)

/** RFC 8878 单段、单个原始块。用空格补齐 JSON 行，让窗口恰好缺一字节或只读到下一帧的首字节。 */
function headerAtWindowEdge(line: string, delta: number) {
  const size = 64 * 1024 + delta - 10
  const frame = Buffer.alloc(size + 10, 0x20)
  frame.writeUInt32LE(0xfd2fb528)
  frame[4] = 0x60
  frame.writeUInt16LE(size - 256, 5)
  frame.writeUIntLE((size << 3) | 1, 7, 3)
  frame.write(line, 10)
  frame[frame.length - 1] = 10
  return frame
}

it.for([-1, 1])('外部归档 · 独立会话头与读取窗口相差 %i 字节时仍可核实并迁移', async (delta, { onTestFinished }) => {
  const w = await createWorld({ host: { corpus: [], projectDirOf: () => undefined, workspaceOf: () => undefined } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  const sessionId = 'session-large-header'
  const { target } = await external(w, archiveRoot, sessionId)
  const lines = sessionLogLines({ sessionId })
  const first = headerAtWindowEdge(pick(lines, 0), delta)
  await writeFile(join(target, 'session.v4.jsonl.zstd'), Buffer.concat([first, zstdFrame(lines.slice(1))]))
  const { revision, sources } = await inspect(w)
  const group = pick(pick(sources, 0).groups, 0)
  expect(group.members).toMatchObject([{ sessionId, movable: true }])
  expect(await migrate(w, revision, [sessionId], [group.id])).toMatchObject([{ ok: true }])
})

it('回收站已有的合帧日志仍可按原样取回', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { corpus: [] } })
  onTestFinished(() => w.cleanup())
  const sessionId = 'session-rescue'
  const { entryId, dir } = await seedTrashDir(w.home, { sessionId }, w.clock.value)
  const raw = zstdFrame(sessionLogLines({ sessionId }))
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), raw)
  const entry = pick(await w.list(), 0)
  await mkdir(join(w.home, 'sessions', entry.projectDir), { recursive: true })
  expect(await w.apply('restore', [entryId])).toMatchObject([{ ok: true }])
  expect(await readFile(join(w.home, 'sessions', entry.projectDir, sessionId, 'session.v4.jsonl.zstd'))).toEqual(raw)
})

it.each([
  [archiveRoot, 'dsh-light-guard'],
  [recoveryRoot, 'dsh-bot'],
])('外部残留 · %s 在任一 profile 安装时只读，卸载后迁移并恢复到真实项目', async (root, plugin) => {
  const id = 'session-ext'
  const w = await createWorld({ host: { corpus: [], projectDirOf: () => undefined, workspaceOf: () => undefined } })
  try {
    await profile(w, 'web')
    await profile(w, 'desktop', {}, [plugin])
    const { target, path } = await external(w, root, id)
    const original = await readFile(join(target, 'session.v4.jsonl.zstd'))
    const index = await seedFile(join(w.home, root, 'archive-index.json'), '{"retained":true}')
    const groupOf = async () => {
      const { revision, sources } = await inspect(w)
      return { revision, group: pick(pick(sources, 0).groups, 0) }
    }
    const protectedGroup = await groupOf()
    expect(protectedGroup.group.members).toMatchObject([{ sessionId: id, location: 'external', movable: false }])
    expect(await migrate(w, protectedGroup.revision, [id], [protectedGroup.group.id])).toMatchObject([{ ok: false }])
    expect(await pathExists(target)).toBe(true)
    await profile(w, 'desktop')
    const { revision, group } = await groupOf()
    expect(group.members).toMatchObject([
      { sessionId: id, location: 'external', projectDir: archiveProject, movable: true, sizeBytes: original.length },
    ])
    expect(await migrate(w, revision, [id], [group.id])).toMatchObject([{ ok: true }])
    expect(w.host.announcePersistenceChanges).not.toHaveBeenCalled()
    expect(await pathExists(target)).toBe(false)
    const row = pick(await w.list(), 0)
    expect(row).toMatchObject({ sessionId: id, projectDir: archiveProject, wasArchived: false, workspaceId: '' })
    expect(await w.apply('restore', [row.id])).toMatchObject([{ ok: true }])
    expect(w.host.announcePersistenceChanges.mock.calls).toEqual([[[], [id]]])
    expect(await readFile(join(path, 'session.v4.jsonl.zstd'))).toEqual(original)
    expect(await readFile(index, 'utf8')).toBe('{"retained":true}')
  } finally {
    await w.cleanup()
  }
})

it('混合位置 · 同一段对话含宿主、轻舟、已入站和缺失，不能从外部来源绕开整段迁移', async ({ onTestFinished }) => {
  const corpus = ['current', 'trashed'].map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false }))
  const w = await createWorld({
    host: {
      corpus,
      projectDirOf: (id) => (id === 'old' ? undefined : PROJECT_DIR),
      workspaceOf: (id) => (id === 'old' ? undefined : 'ws'),
    },
  })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  for (const row of corpus) await seedSession(w.home, row)
  await w.apply('delete', ['trashed'])
  const entry = pick(await w.list(), 0)
  await external(w, archiveRoot, 'old')
  await seedFile(
    join(w.home, 'bot/state.json'),
    JSON.stringify({
      version: 1,
      bots: {
        old: { sessionId: 'current', segments: ['old', 'missing', 'trashed'].map((sessionId) => ({ sessionId })) },
      },
    }),
  )
  const { revision, sources } = await inspect(w)
  const group = pick(pick(sources, 0).groups, 0)
  const copy = pick(pick(sources, 1).groups, 0)
  expect(group.members.map((m) => [m.location, m.movable])).toEqual([
    ['external', true],
    ['missing', false],
    ['trash', false],
    ['session', true],
  ])
  expect(copy.members).toMatchObject([{ movable: false }])
  expect(await migrate(w, revision, ['old'], [copy.id])).toMatchObject([{ ok: false }])
  expect(await migrate(w, revision, ['current', 'old'], [group.id])).toMatchObject([{ ok: true }, { ok: true }])
  const rows = await w.list()
  expect(rows.map((row) => row.sessionId).sort()).toEqual(['current', 'old', 'trashed'])
  expect(rows).toContainEqual(entry)
  const migrated = pick(pick((await inspect(w)).sources, 0).groups, 0)
  expect(migrated.trashEntryIds?.slice().sort()).toEqual(rows.map((row) => row.id).sort())
  await profile(w, 'desktop', { 'ds-bot': '1' })
  expect(pick(pick((await inspect(w)).sources, 0).groups, 0).trashEntryIds).toBeUndefined()
  expect(
    (
      await w.apply(
        'purge',
        rows.map((row) => row.id),
      )
    ).every((r) => !r.ok),
  ).toBe(true)
  expect(await w.list()).toHaveLength(3)
})

it.each([false, true])('迁移混合对话 · 末段写失败要保留可恢复的原件且不泄露路径（搬回失败 %s）', async (stuck) => {
  const current = { sessionId: 'current', projectDir: PROJECT_DIR, subagent: false }
  const w = await createWorld({
    host: {
      corpus: [current],
      projectDirOf: (id) => (id === 'current' ? PROJECT_DIR : undefined),
      workspaceOf: (id) => (id === 'current' ? 'ws' : undefined),
    },
  })
  try {
    await profile(w, 'web')
    await bot(w)
    const hosted = await seedSession(w.home, current)
    const { target } = await external(w, archiveRoot, 'old')
    const file = join(target, 'session.v4.jsonl.zstd')
    const bytes = await readFile(file)
    const report = await inspect(w)
    const group = pick(pick(report.sources, 0).groups, 0)
    const rename = w.fs.rename
    vi.spyOn(w.fs, 'rename').mockImplementation(async (from, to) => {
      if (from === hosted || (stuck && to === target)) throw new Error('EXDEV: NEVER-REPORT ' + from + ' -> ' + to)
      await rename(from, to)
    })
    const results = await migrate(w, report.revision, ['current', 'old'], [group.id])
    expect(results).toMatchObject([{ ok: false }, { ok: false }])
    expect(await pathExists(hosted)).toBe(true)
    // 只有外部归档目录动过，回滚通告不能让宿主索引复查外部会话。
    expect(w.host.announcePersistenceChanges).not.toHaveBeenCalled()
    if (stuck) {
      expect(await w.list()).toMatchObject([{ sessionId: 'old', projectDir: archiveProject }])
      expect(pick(results, 0)).toMatchObject({ error: { details: { text: { code: 'rollback-incomplete' } } } })
    } else {
      expect(await w.ledger.raw()).toEqual([])
      expect(await readFile(file)).toEqual(bytes)
    }
    expect(JSON.stringify(results)).not.toContain('NEVER-REPORT')
  } finally {
    await w.cleanup()
  }
})

it.each(['联接', '新目录'])('迁移失败时归档父目录已被替换为%s，保留可恢复条目，不转交给另一位置', async (kind) => {
  const w = await createWorld({ host: { corpus: [], projectDirOf: () => undefined, workspaceOf: () => undefined } })
  try {
    await profile(w, 'web')
    const { target } = await external(w, archiveRoot, 'old')
    const parent = join(w.home, archiveRoot)
    const parked = join(w.home, 'parked')
    const elsewhere = join(w.home, 'elsewhere')
    const report = await inspect(w)
    const group = pick(pick(report.sources, 0).groups, 0)
    const move = w.fs.rename
    vi.spyOn(w.fs, 'rename').mockImplementation(async (from, to) => {
      await move(from, to)
      if (from !== target) return
      await rename(parent, parked)
      if (kind === '联接') {
        await mkdir(elsewhere)
        await symlink(elsewhere, parent, 'junction')
      } else await mkdir(parent)
      await profile(w, 'tablet', { 'dsh-qingzhou': '*' })
    })
    const result = await migrate(w, report.revision, ['old'], [group.id])
    expect(await pathExists(target)).toBe(false)
    expect(await pathExists(join(elsewhere, 'old'))).toBe(false)
    expect(result).toMatchObject([{ ok: false, error: { details: { text: { code: 'rollback-incomplete' } } } }])
    expect(await w.list()).toMatchObject([{ sessionId: 'old', projectDir: archiveProject }])
  } finally {
    await w.cleanup()
  }
})

it.each(['无序号', '缺操作', '无消息ID', '角色错误', '跳号', '缺继承标记'])(
  '外部正文仅可预览 · v4 事件%s时整段不得开始搬移',
  async (defect) => {
    const current = { sessionId: 'current', projectDir: PROJECT_DIR, subagent: false }
    const w = await createWorld({
      host: {
        corpus: [current],
        projectDirOf: (id) => (id === 'current' ? PROJECT_DIR : undefined),
        workspaceOf: (id) => (id === 'current' ? 'ws' : undefined),
      },
    })
    try {
      await profile(w, 'web')
      await bot(w)
      const hosted = await seedSession(w.home, current)
      const { target } = await external(w, archiveRoot, 'old')
      const file = join(target, 'session.v4.jsonl.zstd')
      const lines = sessionLogLines({ sessionId: 'old' })
      const header = JSON.parse(pick(lines, 0)) as Record<string, unknown>
      const event = JSON.parse(pick(lines, 1)) as {
        seq?: number
        surfaceOp?: string
        data: { id?: string; role: string }
      }
      if (defect === '无序号') delete event.seq
      if (defect === '缺操作') delete event.surfaceOp
      if (defect === '无消息ID') delete event.data.id
      if (defect === '角色错误') event.data.role = 'assistant'
      if (defect === '跳号') event.seq = 1
      if (defect === '缺继承标记') header.isSeeded = true
      const original = zstdSessionLog([JSON.stringify(header), JSON.stringify(event)])
      await writeFile(file, original)
      const report = await inspect(w)
      const group = pick(pick(report.sources, 0).groups, 0)
      expect(group.members.filter((row) => row.movable)).toHaveLength(2)
      const results = await migrate(w, report.revision, ['current', 'old'], [group.id])
      expect(results).toMatchObject([
        { ok: false, error: { details: { text: { code: 'integration-unreadable' } } } },
        { ok: false },
      ])
      expect(await readFile(file)).toEqual(original)
      expect(await pathExists(hosted)).toBe(true)
      expect(w.host.detach).not.toHaveBeenCalled()
      expect(await w.list()).toEqual([])
    } finally {
      await w.cleanup()
    }
  },
)

it('同一恢复指纹下有两份会话时都可以预览但不得迁移', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { corpus: [], projectDirOf: () => undefined } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'desktop')
  await external(w, recoveryRoot, 'first')
  await external(w, recoveryRoot, 'second')
  const { sources } = await inspect(w)
  const rows = sources.flatMap((s) => s.groups.flatMap((g) => g.members))
  expect(rows.map((m) => m.sessionId)).toEqual(['first', 'second'])
  expect(rows.every((m) => m.readKey && !m.movable)).toBe(true)
})

it.each(['重装', '目录占用', '换同名日志', '完整性失败', '清册失败'])(
  '外部残留 · %s 后不能凭旧确认移走原目录',
  async (fault) => {
    const id = 'session-archive'
    const w = await createWorld({ host: { corpus: [], projectDirOf: () => undefined, workspaceOf: () => undefined } })
    try {
      await profile(w, 'desktop')
      const { target, path } = await external(w, archiveRoot, id)
      const file = join(target, 'session.v4.jsonl.zstd')
      if (fault === '完整性失败') {
        const raw = await readFile(file)
        await writeFile(file, Buffer.concat([raw, zstdFrame(['not json'])]))
      }
      const { revision, sources } = await inspect(w)
      const group = pick(pick(sources, 0).groups, 0)
      if (fault === '重装') await profile(w, 'desktop', { 'dsh-qingzhou': '*' })
      if (fault === '目录占用') await mkdir(path)
      if (fault === '换同名日志')
        await writeFile(file, zstdSessionLog(sessionLogLines({ sessionId: id, createdAt: 100 })))
      if (fault === '清册失败') vi.spyOn(w.domain, 'put').mockRejectedValueOnce(Error('put failed'))
      const original = await readFile(file)
      expect(await migrate(w, revision, [id], [group.id])).toMatchObject([{ ok: false }])
      expect(await readFile(file)).toEqual(original)
      expect(await w.ledger.raw()).toEqual([])
      expect(await pathExists(path)).toBe(fault === '目录占用')
    } finally {
      await w.cleanup()
    }
  },
)

it.for(['/work/project', '', null])(
  '跨目录依赖不随孩子 cwd=%s 的可用性丢失，未知路径不会传到客户端',
  async (cwd, { onTestFinished }) => {
    const w = await createWorld({ host: { corpus: [], projectDirOf: () => undefined } })
    onTestFinished(() => w.cleanup())
    await profile(w, 'desktop')
    await external(w, archiveRoot, 'root')
    const entry = await external(w, archiveRoot, 'child')
    const lines = sessionLogLines({ sessionId: 'child' })
    lines[0] = JSON.stringify({
      type: 'session',
      version: 4,
      id: 'child',
      cwd,
      origin: 'side',
      parentSession: 'session-root',
    })
    await writeFile(join(entry.target, 'session.v4.jsonl.zstd'), zstdSessionLog(lines))
    const { sources } = await inspect(w)
    expect(sources.flatMap((s) => s.groups.map((g) => g.blocked))).toEqual(['dependent', 'dependent'])
    expect(JSON.stringify(sources)).not.toContain(w.home)
  },
)

it('缺失父段仍有依赖孩子时，整段不能进入迁移流程', async ({ onTestFinished }) => {
  const row = { sessionId: 'current', projectDir: PROJECT_DIR, subagent: false }
  const child = { ...row, sessionId: 'kid', parentSessionId: 'lost', side: true }
  const w = await createWorld({ host: { corpus: [row, child], projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  await seedSession(w.home, row)
  await seedSession(w.home, child)
  await bot(w)
  const { sources, revision } = await inspect(w)
  const group = pick(pick(sources, 0).groups, 0)
  expect(group.blocked).toBe('dependent')
  expect(await migrate(w, revision, ['current'], [group.id])).toMatchObject([{ ok: false }])
  expect(w.host.detach).not.toHaveBeenCalled()
})

it('插件保持安装时，归档解除、恢复、永久删除和清空不能接管历史段，独立条目不受影响', async ({ onTestFinished }) => {
  const corpus = ['old', 'current', 'free'].map((sessionId) => ({
    sessionId,
    projectDir: PROJECT_DIR,
    subagent: false,
  }))
  const w = await createWorld({
    config: { ...DEFAULT_CONFIG, integrationDisplay: 'hidden' },
    host: { corpus, archived: true, archivedIds: ['old', 'current'] },
  })
  onTestFinished(() => w.cleanup())
  for (const row of corpus) await seedSession(w.home, row)
  await w.apply('delete', ['old'])
  const original = pick(await w.list(), 0)
  await profile(w, 'desktop', { 'ds-bot': '*' })
  await bot(w)
  expect(await w.apply('unarchive', ['current'])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
  expect(w.host.unarchive).not.toHaveBeenCalled()
  expect(await w.apply('restore', [original.id])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
  expect(await w.apply('purge', [original.id])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
  expect(await w.apply('delete', ['free'])).toMatchObject([{ ok: true }])
  expect(
    (
      await w.request(ROUTES.empty.path, {
        method: 'POST',
        body: { revision: (await w.listing()).revision },
      })
    ).body,
  ).toMatchObject({
    ok: false,
    error: { code: 'sessiondelete/live' },
  })
  const remaining = await w.list()
  expect(remaining).toContainEqual(original)
  const other = pick(
    remaining.filter((row) => row.sessionId === 'free'),
    0,
  )
  expect(await w.apply('purge', [other.id])).toMatchObject([{ ok: true }])
  expect(await w.list()).toEqual([original])
  await profile(w, 'desktop')
  expect(await w.apply('restore', [original.id])).toMatchObject([{ ok: true }])
})

it('轻舟索引为匹配的实际副本补标题，不冒充整段所有者，旧工作区路径不能决定恢复地址', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { corpus: [], projectDirOf: () => undefined, workspaceOf: () => undefined } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'desktop')
  await external(w, archiveRoot, 'old')
  const data = JSON.stringify({
    version: 1,
    entries: [
      {
        workspace: archiveProject,
        sessionId: 'old',
        title: '从旧归档迁入',
        originWorkspaceId: 'NEVER-REPORT',
        wasOfficialArchived: true,
      },
    ],
  })
  const index = await seedFile(join(w.home, 'storages/dsh-light-guard/archive-index.json'), data)
  await bot(w)
  const { revision, sources } = await inspect(w)
  const group = pick(pick(sources, 0).groups, 0)
  const locations = sources
    .flatMap((source) => source.groups.flatMap((g) => g.members))
    .filter((row) => row.sessionId === 'old')
  expect(locations).toMatchObject([
    { role: 'history', movable: true, title: '从旧归档迁入' },
    { role: 'external', movable: false, title: '从旧归档迁入' },
  ])
  expect(JSON.stringify(sources)).not.toContain('NEVER-REPORT')
  expect(await migrate(w, revision, ['old'], [group.id])).toMatchObject([{ ok: true }])
  expect(pick(await w.list(), 0)).toMatchObject({ title: '从旧归档迁入', workspaceId: '', wasArchived: false })
  const after = (await inspect(w)).sources.flatMap((source) => source.groups)
  expect(after.filter((item) => item.trashEntryIds)).toMatchObject([
    { id: group.id, trashEntryIds: [pick(await w.list(), 0).id] },
  ])
  expect(await readFile(index, 'utf8')).toBe(data)
})

it('外部残留 · 预览兼容的精简头缺少宿主必填字段时不允许迁移', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { corpus: [], projectDirOf: () => undefined } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  const { target } = await external(w, archiveRoot, 'old')
  const lines = sessionLogLines({ sessionId: 'old' })
  lines[0] = JSON.stringify({ type: 'session', version: 4, id: 'old', cwd: '/work/project', createdAt: 1 })
  await writeFile(join(target, 'session.v4.jsonl.zstd'), zstdSessionLog(lines))
  const { sources, revision } = await inspect(w)
  const group = pick(pick(sources, 0).groups, 0)
  expect(group.members).toMatchObject([{ location: 'external', movable: false }])
  expect(await migrate(w, revision, ['old'], [group.id])).toMatchObject([{ ok: false }])
  expect(await pathExists(target)).toBe(true)
})

it('DS-Bot 私密归档不能通过聊天映射或外部副本泄露，同段剩余成员不得分拆迁移', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { corpus: [], projectDirOf: () => undefined } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  await external(w, archiveRoot, 'private-log')
  await external(w, archiveRoot, 'sibling')
  await seedFile(
    join(w.home, 'bot/state.json'),
    JSON.stringify({ version: 1, privateArchives: [{ id: 'private-root', sessionIds: ['session-private-log'] }] }),
  )
  await seedFile(
    join(w.home, 'plugins-data/aurabot/v2/mappings/sessions.json'),
    JSON.stringify({ chats: { one: { sessions: { live: 'private-log', debug: 'sibling' } } } }),
  )
  const { sources } = await inspect(w)
  expect(JSON.stringify(sources)).not.toContain('private-log')
  const rows = sources.flatMap((source) => source.groups.flatMap((group) => group.members))
  expect(rows.some((row) => row.sessionId === 'sibling')).toBe(true)
  expect(rows.some((row) => row.movable)).toBe(false)
})

it('重导副本可能已各自续聊，卸载后逐个对话确认，不能用主记录捎带副本', async ({ onTestFinished }) => {
  const corpus = ['original', 'copy'].map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false }))
  const w = await createWorld({ host: { corpus, projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web', { 'dsh-chat-import': '*' })
  const paths = await Promise.all(corpus.map((row) => seedSession(w.home, row)))
  await seedFile(
    join(w.home, 'dsh-chat-import/imports.json'),
    JSON.stringify({ version: 1, imports: { item: { dshId: 'original', copies: [{ dshId: 'copy' }] } } }),
  )
  expect(await w.apply('delete', ['copy'])).toMatchObject([{ ok: false }])
  await profile(w, 'web')
  const { sources, revision } = await inspect(w)
  const main = pick(pick(sources, 0).groups, 0)
  expect(await migrate(w, revision, ['original', 'copy'], [main.id])).toMatchObject([{ ok: false }, { ok: false }])
  expect(await migrate(w, revision, ['original'], [main.id])).toMatchObject([{ ok: true }])
  expect(await pathExists(pick(paths, 1))).toBe(true)
})

it('安装中的 AuraBot 旧声明格式不完整也能保护当前聊天，主映射读不全时不放行清空', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web', { 'dsh-aurabot-qq': '*' })
  for (const sessionId of ['past', 'active']) await seedSession(w.home, { sessionId })
  expect(await w.apply('delete', ['past'])).toMatchObject([{ ok: true }])
  const path = await seedFile(
    join(w.home, 'plugins-data/aurabot/v2/mappings/sessions.json'),
    JSON.stringify({
      chats: { room: { sessionId: 'active' } },
      bindings: { past: { sessionId: 'past' } },
    }),
  )
  expect(await w.apply('delete', ['active'])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
  await writeFile(path, '{')
  expect(
    (
      await w.request(ROUTES.empty.path, {
        method: 'POST',
        body: { revision: (await w.listing()).revision },
      })
    ).body,
  ).toMatchObject({ ok: false })
  expect(await w.list()).toHaveLength(1)
  await profile(w, 'web')
  await w.empty()
  expect(await w.list()).toEqual([])
})

it('第三方 · 私密归档变化使同名外部预览失效，未知任务状态不应让私密 ID 重新露出', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { corpus: [], projectDirOf: () => undefined } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  await external(w, archiveRoot, 'sensitive')
  const get = async () =>
    (await inspect(w)).sources.flatMap((source) => source.groups.flatMap((group) => group.members))
  const row = pick(await get(), 0)
  const detail = async () =>
    w.request(ROUTES.integrationDetail.path, {
      method: 'POST',
      body: { sessionId: row.sessionId, readKey: row.readKey },
    })
  expect((await detail()).body).toMatchObject({ ok: true })
  const state = { version: 1, privateArchives: [{ id: 'sensitive' }] }
  const path = await seedFile(join(w.home, 'bot/state.json'), JSON.stringify(state))
  expect((await detail()).body).toMatchObject({ ok: false })
  await writeFile(path, JSON.stringify({ ...state, bots: { one: { tasks: [{ status: 'unknown' }] } } }))
  expect(JSON.stringify(await get())).not.toContain('sensitive')
})

it('未知插件的回收站与索引不触发入口或认领会话，已支持的批注仍可见', async ({ onTestFinished }) => {
  const row = { sessionId: 'original', projectDir: PROJECT_DIR, subagent: false }
  const w = await createWorld({ host: { corpus: [row], archived: true, archivedIds: [row.sessionId] } })
  onTestFinished(() => w.cleanup())
  await seedSession(w.home, row)
  await profile(w, 'desktop', { 'dsh-session-manager': '*', 'example-plugin': '1' })
  const index = JSON.stringify({
    unit: { name: 'example_plugin', version: 1 },
    global: { entries: [{ sessionId: row.sessionId, deletedAt: 7 }] },
    tables: {},
  })
  const file = await seedFile(join(w.home, 'storages/example_plugin.json'), index)
  const log = zstdFrame(sessionLogLines({ sessionId: 'external' }))
  const path = await seedFile(join(w.home, 'example-plugin-trash/external/session.v4.jsonl.zstd'), log)
  const capabilities = () => w.request(ROUTES.capabilities.path).then(okValue)
  expect(await capabilities()).not.toHaveProperty('integrationSources')
  expect((await inspect(w)).sources).toEqual([])

  const marker = {
    revision: 1,
    updatedAt: 1,
    favorite: true,
    reviewLater: false,
    priority: null,
    tags: [],
    note: 'note',
  }
  await seedFile(
    join(w.home, 'dsh-session-manager/annotations.v1.json'),
    JSON.stringify({ version: 1, sessions: { original: marker } }),
  )
  expect(await capabilities()).toMatchObject({ integrationSources: ['hkkz9522-session-manager'] })
  expect((await inspect(w)).sources).toMatchObject([
    {
      provider: 'hkkz9522-session-manager',
      installation: 'installed',
      groups: [{ blocked: 'reference', members: [{ sessionId: row.sessionId, role: 'annotation', movable: false }] }],
    },
  ])
  expect(await w.apply('delete', [row.sessionId])).toMatchObject([{ ok: true }])
  expect(pick(await w.list(), 0)).toMatchObject({ sessionId: row.sessionId, wasArchived: true })
  expect(await readFile(file, 'utf8')).toBe(index)
  expect(await readFile(path)).toEqual(log)
})

it('外部 v4 日志含 isSeeded + session/end-seed、replace 操作与插件自定义事件时正常迁移并可恢复', async ({
  onTestFinished,
}) => {
  const id = 'session-rich-v4'
  const w = await createWorld({ host: { corpus: [], projectDirOf: () => undefined, workspaceOf: () => undefined } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  const { target, path } = await external(w, archiveRoot, id)
  const richLines = [
    JSON.stringify({
      type: 'session',
      version: 4,
      id,
      createdAt: 100,
      isSeeded: true,
      delegationDepth: 0,
      cwd: '/work/project',
      agentPreset: 'default',
    }),
    JSON.stringify({
      type: 'user/message',
      seq: 0,
      time: 101,
      surfaceOp: 'append',
      data: { id: 'm0', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'seed' }] },
    }),
    JSON.stringify({
      type: 'session/end-seed',
      seq: 1,
      time: 102,
      data: { inherited: true },
    }),
    JSON.stringify({
      type: 'assistant/message',
      seq: 2,
      time: 103,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
      data: {
        message: {
          id: 'm2',
          role: 'assistant',
          source: { kind: 'assistant' },
          content: [{ type: 'text', text: 'ok' }],
        },
      },
    }),
    JSON.stringify({
      type: 'plugin/custom-telemetry',
      seq: 3,
      time: 104,
      ignorable: true,
      data: { note: 'custom' },
    }),
  ]
  const raw = zstdSessionLog(richLines)
  await writeFile(join(target, 'session.v4.jsonl.zstd'), raw)
  const { revision, sources } = await inspect(w)
  const group = pick(pick(sources, 0).groups, 0)
  expect(group.members).toMatchObject([{ sessionId: id, location: 'external', movable: true }])
  expect(await migrate(w, revision, [id], [group.id])).toMatchObject([{ ok: true }])
  expect(await pathExists(target)).toBe(false)
  const entry = pick(await w.list(), 0)
  expect(await w.apply('restore', [entry.id])).toMatchObject([{ ok: true }])
  expect(await readFile(join(path, 'session.v4.jsonl.zstd'))).toEqual(raw)
})

it('sessions/ 与 session-trash/ 根下的隐藏目录（如 .dsh-go-lifecycle）不阻断迁移与摘要清理', async ({
  onTestFinished,
}) => {
  const row = { sessionId: 'old', projectDir: PROJECT_DIR, subagent: false }
  const w = await createWorld({ host: { corpus: [row], projectDirOf: PROJECT_DIR, members: {} } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  await seedSession(w.home, row)
  await mkdir(join(w.home, 'sessions', '.dsh-go-lifecycle'), { recursive: true })
  await writeFile(join(w.home, 'sessions', '.dsh-go-lifecycle', 'state.json'), '{}')
  await mkdir(join(w.home, 'session-trash', '.tmp-other'), { recursive: true })
  await seedFile(
    join(w.home, 'bot/state.json'),
    JSON.stringify({ version: 1, bots: { demo: { sessionId: 'now', segments: [{ sessionId: 'old' }] } } }),
  )
  await seedFile(join(w.home, 'bot/segment-notes/old.md'), 'note')
  const { revision, sources } = await inspect(w)
  const group = pick(pick(sources, 0).groups, 0)
  expect(await migrate(w, revision, ['old'], [group.id])).toMatchObject([{ ok: true }])
  const entry = pick(await w.list(), 0)
  expect(await w.apply('purge', [entry.id])).toMatchObject([{ ok: true }])
  const plan = pick(pick((await inspect(w)).sources, 0).groups, 0).segmentNotes
  expect(plan).toMatchObject({ count: 1, bytes: 4 })
  expect(
    okValue(
      await w.request(ROUTES.cleanSegmentNotes.path, {
        method: 'POST',
        body: { groupId: plan?.groupId, revision: plan?.revision },
      }),
    ),
  ).toEqual({ removed: 1, freedBytes: 4 })
})

it('超水位（260 段）首块落盘后末段失败：一次批删回滚清册，全部归位后重试整段成功', async ({ onTestFinished }) => {
  const total = MANIFEST_BATCH_FLUSH_SIZE + 4
  const parts = Array.from({ length: total }, (_, i) => `seg-${i}`)
  const corpus = parts.map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false }))
  const w = await createWorld({ host: { corpus, projectDirOf: PROJECT_DIR, members: {} } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  const paths = await Promise.all(corpus.map((row) => seedSession(w.home, row)))
  await seedFile(
    join(w.home, 'bot/state.json'),
    JSON.stringify({
      version: 1,
      bots: {
        demo: {
          segments: parts.slice(0, -1).map((sessionId) => ({ sessionId })),
          sessionId: parts.at(-1),
        },
      },
    }),
  )
  const before = await inspect(w)
  const group = pick(pick(before.sources, 0).groups, 0)
  const realRename = w.fs.rename
  const removeSpy = vi.spyOn(w.manifest, 'remove')
  const removeManySpy = vi.spyOn(w.manifest, 'removeMany')
  const failTarget = pick(paths, total - 1)
  let injected = false
  const renameSpy = vi.spyOn(w.fs, 'rename').mockImplementation(async (from, to) => {
    if (!injected && from === failTarget) {
      injected = true
      throw new Error('EXDEV')
    }
    await realRename(from, to)
  })
  const failed = await migrate(w, before.revision, parts, [group.id])
  expect(failed.every((r) => !r.ok)).toBe(true)
  expect(removeSpy).not.toHaveBeenCalled()
  expect(removeManySpy).toHaveBeenCalledTimes(1)
  expect(await w.ledger.raw()).toEqual([])
  expect((await Promise.all(paths.map(pathExists))).every(Boolean)).toBe(true)

  renameSpy.mockRestore()
  const after = await inspect(w)
  const retried = await migrate(w, after.revision, parts, [group.id])
  expect(retried.every((r) => r.ok)).toBe(true)
  expect(await w.list()).toHaveLength(total)
}, 60_000)

it('迁移中断崩溃恢复与断点重试：未落清册的回收站目录先冲突保护，对账后复用已入站段并迁完余段', async ({
  onTestFinished,
}) => {
  const parts = ['seg-0', 'seg-1', 'seg-2', 'seg-3']
  const corpus = parts.map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false }))
  const w = await createWorld({ host: { corpus, projectDirOf: PROJECT_DIR, members: {} } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  const paths = await Promise.all(corpus.map((row) => seedSession(w.home, row)))
  await seedFile(
    join(w.home, 'bot/state.json'),
    JSON.stringify({
      version: 1,
      bots: {
        demo: {
          segments: parts.slice(0, -1).map((sessionId) => ({ sessionId })),
          sessionId: parts.at(-1),
        },
      },
    }),
  )
  // 模拟崩溃：前两段已搬进 session-trash/ 但清册尚未落盘
  await mkdir(join(w.home, 'session-trash'), { recursive: true })
  await rename(pick(paths, 0), join(w.home, 'session-trash', '20260101T000000Z-seg-0'))
  await rename(pick(paths, 1), join(w.home, 'session-trash', '20260101T000001Z-seg-1'))

  // 未对账前，其他会话识别为 conflict 且整段禁止迁移
  const crashed = await inspect(w)
  const crashedGroup = pick(pick(crashed.sources, 0).groups, 0)
  expect(crashedGroup.blocked).toBe('conflict')
  expect(await migrate(w, crashed.revision, ['seg-2', 'seg-3'], [crashedGroup.id])).toMatchObject([
    { ok: false },
    { ok: false },
  ])

  // 打开回收站触发对账后，前两段成为合法 trash 条目，刷新其他会话即可断点续迁剩余两段
  const reconciled = await w.list()
  expect(reconciled.map((row) => row.sessionId).sort()).toEqual(['seg-0', 'seg-1'])
  const resumed = await inspect(w)
  const resumedGroup = pick(pick(resumed.sources, 0).groups, 0)
  expect(resumedGroup.blocked).toBeUndefined()
  expect(resumedGroup.members.map((m) => [m.sessionId, m.location, m.movable])).toEqual([
    ['seg-0', 'trash', false],
    ['seg-1', 'trash', false],
    ['seg-2', 'session', true],
    ['seg-3', 'session', true],
  ])
  expect(await migrate(w, resumed.revision, ['seg-2', 'seg-3'], [resumedGroup.id])).toMatchObject([
    { ok: true },
    { ok: true },
  ])
  const allEntries = await w.list()
  expect(allEntries.map((row) => row.sessionId).sort()).toEqual(parts)
  const doneGroup = pick(pick((await inspect(w)).sources, 0).groups, 0)
  expect(doneGroup.trashEntryIds?.slice().sort()).toEqual(allEntries.map((row) => row.id).sort())
})

it('部分回滚留滞回收站后断点重试：复用已留滞条目并补迁余段', async ({ onTestFinished }) => {
  const parts = ['seg-a', 'seg-b', 'seg-c']
  const corpus = parts.map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false }))
  const w = await createWorld({ host: { corpus, projectDirOf: PROJECT_DIR, members: {} } })
  onTestFinished(() => w.cleanup())
  await profile(w, 'web')
  const paths = await Promise.all(corpus.map((row) => seedSession(w.home, row)))
  await seedFile(
    join(w.home, 'bot/state.json'),
    JSON.stringify({
      version: 1,
      bots: {
        demo: {
          segments: parts.slice(0, -1).map((sessionId) => ({ sessionId })),
          sessionId: parts.at(-1),
        },
      },
    }),
  )
  const before = await inspect(w)
  const group = pick(pick(before.sources, 0).groups, 0)
  const realRename = w.fs.rename
  const renameSpy = vi.spyOn(w.fs, 'rename').mockImplementation(async (from, to) => {
    if (from === pick(paths, 2)) throw new Error('EXDEV')
    if (to === pick(paths, 0)) throw new Error('EBUSY')
    await realRename(from, to)
  })
  const failed = await migrate(w, before.revision, parts, [group.id])
  expect(failed.every((r) => !r.ok)).toBe(true)
  expect(await w.list()).toMatchObject([{ sessionId: 'seg-a' }])
  expect(await pathExists(pick(paths, 1))).toBe(true)
  expect(await pathExists(pick(paths, 2))).toBe(true)

  renameSpy.mockRestore()
  const after = await inspect(w)
  const nextGroup = pick(pick(after.sources, 0).groups, 0)
  expect(nextGroup.members.filter((m) => m.movable).map((m) => m.sessionId)).toEqual(['seg-b', 'seg-c'])
  expect(await migrate(w, after.revision, ['seg-b', 'seg-c'], [nextGroup.id])).toMatchObject([
    { ok: true },
    { ok: true },
  ])
  const final = await w.list()
  expect(final.map((row) => row.sessionId).sort()).toEqual(parts)
  expect(
    pick(pick((await inspect(w)).sources, 0).groups, 0)
      .trashEntryIds?.slice()
      .sort(),
  ).toEqual(final.map((row) => row.id).sort())
})
