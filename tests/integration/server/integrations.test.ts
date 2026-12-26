import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { DEFAULT_CONFIG } from '../../../src/server/config.js'
import { ROUTES } from '../../../src/shared/routes.js'
import { WIRE_VALUE_GUARDS } from '../../../src/shared/wire.js'
import { createWorld, okValue, type IntegrationWorld } from './support/api.js'
import { PROJECT_DIR, seedSession, pathExists } from './support/world.js'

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

async function moveHistory(w: IntegrationWorld, integrationRevision: string, ids: string[]) {
  const result = okValue(
    await w.request(ROUTES.apply.path, {
      method: 'POST',
      body: { action: 'delete', ids, filterGuard: { integrationRevision, extraIds: [], ownedIds: ids } },
    }),
  )
  if (!WIRE_VALUE_GUARDS.apply(result)) throw Error('invalid apply response')
  return result
}

it('第三方 · 长对话只搬选中的前一百段，批量恢复后归档和关联仍在', async ({ onTestFinished }) => {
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
  const before = await inspect(w)
  const selected = archivedIds.slice(0, 100)
  const moved = await moveHistory(w, before.revision, selected)
  expect(moved).toHaveLength(selected.length)
  expect(moved.filter((row) => !row.ok)).toEqual([])
  const entries = await w.list()
  expect(entries.map((row) => row.sessionId).sort()).toEqual([...selected].sort())
  const after = await inspect(w)
  const rows = after.sources.flatMap((s) => s.groups.flatMap((g) => g.members))
  expect(rows.filter((row) => row.movable)).toHaveLength(89)
  expect(rows.filter((row) => row.location === 'trash' && row.archived)).toHaveLength(100)
  expect(rows).toContainEqual(expect.objectContaining({ sessionId: 'now', location: 'session', reason: 'protected' }))
  const restored = await w.apply(
    'restore',
    entries.map((entry) => entry.id),
  )
  expect(restored).toHaveLength(selected.length)
  expect(restored.filter((row) => !row.ok)).toEqual([])
  expect((await inspect(w)).sources).toEqual(before.sources)
  expect(await readFile(source, 'utf8')).toBe(data)
}, 30_000)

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
  const before = await inspect(w)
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
  const result = await moveHistory(w, before.revision, [old.sessionId])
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
  await bot(w)
  const report = await inspect(w)
  const result = await moveHistory(w, report.revision, ['old'])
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
  await w.request(ROUTES.empty.path, { method: 'POST', body: {} })
  expect(await w.list()).toHaveLength(1)
  await bot(w, 'other')
  await w.empty()
  expect(await w.list()).toHaveLength(0)
})

it('第三方 · 过期预览或替换为非历史段的 id 均不得移入', async ({ onTestFinished }) => {
  const corpus = ['old', 'other'].map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false }))
  const w = await createWorld({
    host: { corpus, archivedIds: ['old', 'other'], archived: () => true, projectDirOf: PROJECT_DIR },
  })
  onTestFinished(() => w.cleanup())
  for (const row of corpus) await seedSession(w.home, row)
  await bot(w)
  const { revision } = await inspect(w)
  expect(await moveHistory(w, revision, ['other'])).toMatchObject([{ ok: false }])
  await bot(w, 'another')
  expect(await moveHistory(w, revision, ['old'])).toMatchObject([{ ok: false }])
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
      const dir = await seedSession(w.home, identity)
      await bot(w)
      const before = await inspect(w)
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
      expect(await moveHistory(w, before.revision, ['old'])).toMatchObject([{ ok: false }])
      expect(await pathExists(dir)).toBe(true)
      expect(w.host.detach).not.toHaveBeenCalled()
      expect(await moveHistory(w, (await inspect(w)).revision, ['old'])).toMatchObject([{ ok: true }])
    } finally {
      await w.cleanup()
    }
  },
)

it('第三方 · 只允许独立归档历史段，移入后按实际清册身份重读', async ({ onTestFinished }) => {
  const corpus = ['old', 'current'].map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false }))
  const w = await createWorld({
    host: { corpus, archivedIds: ['old'], archived: (id) => id === 'old', projectDirOf: PROJECT_DIR, members: {} },
  })
  onTestFinished(() => w.cleanup())
  for (const row of corpus) await seedSession(w.home, row)
  await bot(w)
  expect(okValue(await w.request(ROUTES.capabilities.path))).toMatchObject({ integrations: true })
  const report = await inspect(w)
  expect(JSON.stringify(report)).not.toContain('NEVER-REPORT')
  const rows = report.sources.flatMap((s) => s.groups.flatMap((g) => g.members))
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ sessionId: 'old', location: 'session', movable: true }),
      expect.objectContaining({ sessionId: 'lost', location: 'missing', movable: false }),
      expect.objectContaining({ sessionId: 'current', reason: 'protected', movable: false }),
    ]),
  )
  const result = await moveHistory(w, report.revision, ['old'])
  expect(result).toMatchObject([{ ok: true }])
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
