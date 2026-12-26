import { createHash } from 'node:crypto'
import { link, mkdir, readFile, readdir, rename, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createFsPort } from '../../../src/server/adapters/ports/fs-port.js'
import { ROUTES } from '../../../src/shared/routes.js'
import { WIRE_VALUE_GUARDS, type SegmentNotesWire } from '../../../src/shared/wire.js'
import { pick } from '../../support/fixture.js'
import { createWorld, okValue, type IntegrationWorld } from './support/api.js'
import { pathExists, PROJECT_DIR, seedFile, seedSession } from './support/world.js'

function clean(w: IntegrationWorld, { groupId, revision }: SegmentNotesWire) {
  return w.request(ROUTES.cleanSegmentNotes.path, { method: 'POST', body: { groupId, revision } })
}

async function inspect(w: IntegrationWorld) {
  const value = okValue(await w.request(ROUTES.integrations.path))
  if (!WIRE_VALUE_GUARDS.integrations(value)) throw Error('invalid integrations')
  return value.sources.flatMap((source) => source.groups)
}

async function preview(w: IntegrationWorld) {
  const plan = pick(await inspect(w), 0).segmentNotes
  if (!plan) throw Error('expected a segment note preview')
  return plan
}

async function seed(w: IntegrationWorld, segments = ['old', 'lost']) {
  await seedFile(join(w.home, 'profiles/web/package.json'), '{"dependencies":{}}')
  const state = {
    version: 1,
    bots: { demo: { sessionId: 'now', segments: segments.map((sessionId) => ({ sessionId })) } },
  }
  const index = await seedFile(join(w.home, 'bot/state.json'), JSON.stringify(state))
  return { state, index, folder: join(w.home, 'bot/segment-notes') }
}

it('摘要单独确认 · 按原始段名及上游哈希规则核对，只回传计数、字节、标识与版本，保留索引及无关文件', async ({
  onTestFinished,
}) => {
  const w = await createWorld({ host: { corpus: [] } })
  onTestFinished(() => w.cleanup())
  const hashed = ['Upper', 'con', '中文', 'x'.repeat(121), 'a.b']
  const { folder, index, state } = await seed(w, ['session-old', ...hashed])
  await seedFile(join(folder, 'session-old.md'), '机密摘要')
  for (const id of hashed) {
    const digest = createHash('sha256').update(id).digest('hex').slice(0, 32)
    await seedFile(join(folder, 'h.' + digest + '.md'), 'a')
  }
  const retained = ['old.md', 'now.md', 'Upper.md', 'unclaimed.md', 'other.txt']
  for (const name of retained) await seedFile(join(folder, name))
  const plan = await preview(w)
  expect(plan).toMatchObject({ count: 6, bytes: 17 })
  expect(JSON.stringify(await inspect(w))).not.toMatch(/机密摘要|\.md|segment-notes/u)
  const extra = await w.request(ROUTES.cleanSegmentNotes.path, {
    method: 'POST',
    body: { groupId: plan.groupId, revision: plan.revision, path: 'other.txt' },
  })
  expect(extra.status).toBe(400)
  expect((await clean(w, { ...plan, groupId: '../bogus' })).body.ok).toBe(false)
  expect(okValue(await clean(w, plan))).toEqual({ removed: 6, freedBytes: 17 })
  expect((await readdir(folder)).sort()).toEqual(retained.sort())
  expect(await readFile(index, 'utf-8')).toBe(JSON.stringify(state))
  expect((await clean(w, plan)).body.ok).toBe(false)
})

it.for([
  'reinstall',
  'unknown',
  'replace',
  'new',
  'shared',
  'private',
  'session',
  'trash',
  'live',
  'external',
] as const)('打开确认后发生 %s 变化，整段保留，不扩大或缩小刚才确认的文件集', async (change, { onTestFinished }) => {
  let live = false
  const w = await createWorld({ host: { corpus: [], live: (id) => live && id === 'session-now' } })
  onTestFinished(() => w.cleanup())
  const { folder, state, index } = await seed(w)
  const old = await seedFile(join(folder, 'old.md'), 'note')
  const plan = await preview(w)
  if (change === 'reinstall')
    await seedFile(join(w.home, 'profiles/other/package.json'), '{"dependencies":{"ds-bot":"*"}}')
  if (change === 'unknown') await seedFile(join(w.home, 'profiles/other/package.json'), '{')
  if (change === 'replace') {
    const replacement = await seedFile(join(folder, 'temp'), 'same')
    await rename(replacement, old)
  }
  if (change === 'new') await seedFile(join(folder, 'lost.md'))
  if (change === 'shared')
    await writeFile(
      index,
      JSON.stringify({
        ...state,
        bots: {
          ...state.bots,
          second: {
            sessionId: 'second',
            tasks: [{ status: 'done', sessionId: 'task', inheritedSegments: [{ sessionId: 'session-lost' }] }],
          },
        },
      }),
    )
  if (change === 'private')
    await writeFile(index, JSON.stringify({ ...state, privateArchives: [{ id: 'session-lost' }] }))
  if (change === 'session') await mkdir(join(w.home, 'sessions/_no-cwd/session-lost'), { recursive: true })
  if (change === 'trash') await mkdir(join(w.home, 'session-trash/20260102T030405Z-session-lost'), { recursive: true })
  if (change === 'live') live = true
  if (change === 'external') await mkdir(join(w.home, 'sessions-archive/workspace/lost'), { recursive: true })
  expect((await clean(w, plan)).body.ok).toBe(false)
  if (!['new', 'replace', 'live'].includes(change)) expect((await inspect(w)).some((g) => g.segmentNotes)).toBe(false)
  expect(await pathExists(old)).toBe(true)
})

it('只处理普通独占文件，目录联接、硬链接或同名子目录不能连带移除其他摘要', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { corpus: [] } })
  onTestFinished(() => w.cleanup())
  const { folder } = await seed(w)
  const old = await seedFile(join(folder, 'old.md'))
  const target = await seedFile(join(w.home, 'outside/old.md'))
  const plan = await preview(w)
  const lost = join(folder, 'lost.md')
  await link(target, lost)
  expect(pick(await inspect(w), 0).segmentNotes).toBeUndefined()
  expect((await clean(w, plan)).body.ok).toBe(false)
  await rename(lost, join(folder, 'other'))
  await mkdir(lost)
  expect(pick(await inspect(w), 0).segmentNotes).toBeUndefined()
  expect(await pathExists(old)).toBe(true)
  await rename(folder, folder + '-backup')
  await symlink(join(w.home, 'outside'), folder, 'junction')
  expect(pick(await inspect(w), 0).segmentNotes).toBeUndefined()
  expect((await clean(w, plan)).body.ok).toBe(false)
  expect(await pathExists(target)).toBe(true)
})

it('共享历史段的线程取消迁移资格后，普通入口仍不能只移走当前段', async ({ onTestFinished }) => {
  const corpus = ['now', 'old'].map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false }))
  const w = await createWorld({ host: { corpus, projectDirOf: PROJECT_DIR, members: {} } })
  onTestFinished(() => w.cleanup())
  for (const row of corpus) await seedSession(w.home, row)
  const { index, state } = await seed(w, ['old'])
  const demo = {
    ...state.bots.demo,
    tasks: [{ status: 'done', sessionId: 'task', inheritedSegments: [{ sessionId: 'old' }] }],
  }
  await writeFile(index, JSON.stringify({ version: 1, bots: { demo } }))
  expect(await w.apply('delete', ['now'])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
  expect(await w.list()).toEqual([])
})

it('复查活动期间下一份摘要被同名替换，只删除已确认的首份', async ({ onTestFinished }) => {
  const fs = createFsPort()
  const remove = vi.spyOn(fs, 'removeFile')
  const w = await createWorld({ fs, host: { corpus: [] } })
  onTestFinished(() => w.cleanup())
  const { folder } = await seed(w)
  await seedFile(join(folder, 'old.md'), 'first')
  const path = await seedFile(join(folder, 'lost.md'), 'second')
  const replacement = await seedFile(join(folder, 'new.md'), 'replacement')
  const plan = await preview(w)
  let replaced = false
  w.host.isLive.mockImplementation(async () => {
    if (remove.mock.calls.length && !replaced) {
      replaced = true
      await new Promise((resolve) => setTimeout(resolve, 50))
      await rename(replacement, path)
    }
    return false
  })
  expect(okValue(await clean(w, plan))).toEqual({ removed: 1, freedBytes: 5 })
  expect(replaced).toBe(true)
  expect(await readFile(path, 'utf8')).toBe('replacement')
})

it.for(['reinstall', 'io', 'restore', 'activity', 'external'] as const)(
  '逐份复查 · 途中 %s 后如实回报，刷新只能重试尚存文件',
  async (change, { onTestFinished }) => {
    const fs = createFsPort()
    const unlink = fs.removeFile
    const remove = vi.spyOn(fs, 'removeFile')
    let active = false
    const w = await createWorld({ fs, host: { corpus: [], live: (id) => active && id === 'session-now' } })
    onTestFinished(() => w.cleanup())
    const { folder } = await seed(w)
    await seedFile(join(folder, 'old.md'), 'first')
    await seedFile(join(folder, 'lost.md'), 'second')
    if (change === 'external') {
      await mkdir(join(w.home, 'sessions-archive', PROJECT_DIR), { recursive: true })
    }
    const plan = await preview(w)
    remove.mockImplementationOnce(async (file) => {
      await unlink(file)
      if (change === 'reinstall')
        await seedFile(join(w.home, 'profiles/other/package.json'), '{"dependencies":{"ds-bot":"*"}}')
      if (change === 'restore') await seedSession(w.home, { sessionId: 'now' })
      if (change === 'activity') active = true
      if (change === 'external') {
        await mkdir(join(w.home, 'sessions-archive', PROJECT_DIR, 'lost'), { recursive: true })
      }
    })
    if (change === 'io') remove.mockRejectedValueOnce(Error('PRIVATE_PATH'))
    expect(okValue(await clean(w, plan))).toEqual({ removed: 1, freedBytes: 5 })
    expect(await readdir(folder)).toEqual(['lost.md'])
    expect((await clean(w, plan)).body.ok).toBe(false)
    if (change === 'io') {
      const retry = await preview(w)
      expect(retry.count).toBe(1)
      expect(okValue(await clean(w, retry))).toEqual({ removed: 1, freedBytes: 6 })
    } else if (change !== 'activity') expect(pick(await inspect(w), 0).segmentNotes).toBeUndefined()
  },
)
