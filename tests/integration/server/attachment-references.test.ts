/** 只从维护与永久删除的真实路由观察回执和临时 home 里的对象。宿主清单与读盘时机可控。 */
import { link, mkdir, rename, utimes } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createFsPort } from '../../../src/server/adapters/ports/fs-port.js'
import { attachmentPathOf, fileAliasDirOf } from '../../../src/server/services/trash/attachments.js'
import { ROUTES } from '../../../src/shared/routes.js'
import { pick } from '../../support/fixture.js'
import { createWorld, failureOf, okValue, purgeOutcomeOf, type IntegrationWorld } from './support/api.js'
import {
  PROJECT_DIR,
  imageIdOf,
  pathExists,
  seedFile,
  seedImage,
  seedSession,
  seedTrashDir,
  sessionDirOf,
  sessionLogLines,
  zstdFrame,
  zstdSessionLog,
  trashRootOfHome,
  type SessionSpec,
} from './support/world.js'

const SHARED = imageIdOf('shared')
const EXCLUSIVE = imageIdOf('exclusive')
const kept = { sessionId: 'session-保留~', projectDir: PROJECT_DIR, subagent: false, live: false }
const target = { sessionId: 'session-removed', images: [SHARED, EXCLUSIVE] }
const latest = 'session.v4.jsonl.zstd'

function log(spec: SessionSpec, version: number) {
  const lines = sessionLogLines(spec)
  const header = { ...(JSON.parse(pick(lines, 0)) as Record<string, unknown>), version }
  return zstdSessionLog([JSON.stringify(header), ...lines.slice(1)])
}

async function purge(w: IntegrationWorld) {
  const row = await seedTrashDir(w.home, target, 1000)
  await w.list()
  const result = purgeOutcomeOf(pick(await w.apply('purge', [row.entryId]), 0))
  expect(result.removed).toBe(1)
  expect(await pathExists(row.dir)).toBe(false)
  return result.attachments
}

const clean = async (w: IntegrationWorld) =>
  okValue(await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} }))

it('非空回收站离线时不清附件、不重建根，重新上线后仍可恢复', async () => {
  const w = await createWorld({ host: { projectDirOf: PROJECT_DIR, corpus: [] } })
  onTestFinished(() => w.cleanup())
  const image = await seedImage(w.home, SHARED)
  const original = await seedSession(w.home, target)
  await w.apply('delete', [target.sessionId])
  const entry = pick(await w.list(), 0)
  const root = trashRootOfHome(w.home)
  const offline = join(w.home, 'offline')
  await rename(root, offline)
  expect(failureOf(await w.request(ROUTES.attachmentOrphans.path))).toMatchObject({ code: 'sessiondelete/io' })
  const result = await clean(w)
  expect(result).toMatchObject({ removed: 0 })
  expect(result).toHaveProperty('skipped', expect.any(String))
  const next = await seedSession(w.home, kept)
  w.host.detach.mockClear()
  expect(await w.apply('delete', [kept.sessionId])).toMatchObject([{ ok: false }])
  expect(w.host.detach).not.toHaveBeenCalled()
  expect(await pathExists(next)).toBe(true)
  expect(await pathExists(root)).toBe(false)
  await rename(offline, root)
  expect(await w.apply('restore', [entry.id])).toMatchObject([{ ok: true }])
  expect(await pathExists(original)).toBe(true)
  expect(await pathExists(image)).toBe(true)
})

describe.each(['孤儿附件清理', '永久删除'])('%s 保留多代日志中的引用', (operation) => {
  const sharedLog = { ...kept, images: [SHARED] }
  it.each([
    { mode: '只有旧代', valid: true, raw: undefined },
    { mode: '两代都引用', valid: true, raw: log(sharedLog, 4) },
    { mode: '只有旧代引用', valid: true, raw: log(kept, 4) },
    { mode: '坏压缩数据', valid: false, raw: Buffer.from('broken zstd') },
    { mode: '零字节', valid: false, raw: Buffer.alloc(0) },
    { mode: '可解析但无头', valid: false, raw: zstdFrame(['{}']) },
    { mode: '头与文件代次不符', valid: false, raw: log(kept, 3) },
    { mode: '头与目录身份不符', valid: false, raw: log({ sessionId: 'session-other' }, 4) },
    { mode: '同 ID 不同创建时刻', valid: false, raw: log({ ...kept, createdAt: 9 }, 4) },
    { mode: '重复会话头', valid: false, raw: Buffer.concat([log(kept, 4), log(kept, 4)]) },
  ])('v3 旁的 v4 为 $mode', async ({ raw, valid }) => {
    const w = await createWorld({ host: { corpus: [kept] } })
    onTestFinished(() => w.cleanup())
    const dir = sessionDirOf(w.home, kept)
    const old = await seedFile(join(dir, 'session.v3.jsonl.zstd'), log(sharedLog, 3))
    if (raw !== undefined) await seedFile(join(dir, latest), raw)
    const shared = await seedImage(w.home, SHARED)
    const exclusive = await seedImage(w.home, EXCLUSIVE)

    const report = operation === '孤儿附件清理' ? await w.request(ROUTES.attachmentOrphans.path) : undefined
    const result = operation === '孤儿附件清理' ? await clean(w) : await purge(w)
    expect(await pathExists(old)).toBe(true)
    expect(await pathExists(shared)).toBe(true)
    expect(await pathExists(exclusive)).toBe(!valid)
    if (valid) {
      if (report) expect(okValue(report)).toMatchObject({ count: 1, items: [{ attachmentId: EXCLUSIVE }] })
      expect(result).toMatchObject({ removed: 1, freedBytes: 3, failed: 0 })
      expect(result).not.toHaveProperty('skipped')
    } else {
      if (report) expect(failureOf(report)).toMatchObject({ code: 'sessiondelete/io' })
      expect(result).toMatchObject({ removed: 0, failed: 0 })
      expect(result).toHaveProperty('skipped', expect.any(String))
    }
  })
})

describe.each(['孤儿附件清理', '永久删除'])('%s 复核扫描期间出现的引用', (operation) => {
  it.each([
    '扫描前已有',
    '新增活体',
    '新增非活体',
    '现有日志更新',
    '仅磁盘新增',
    '仅宿主新增',
    '仅宿主已有',
    '目录内是另一代',
  ])('%s', async (mode) => {
    const fs = createFsPort()
    const corpus = [{ ...kept, createdAt: 1 }]
    const sessionId = mode === '现有日志更新' ? kept.sessionId : 'session-added'
    const spec = { sessionId, images: [SHARED] }
    const event = {
      type: 'user/message',
      time: 2,
      data: { content: [{ type: 'image', attachment: { attachmentId: SHARED } }] },
    }
    let changed = false
    let deleted = false
    const add = async () => {
      changed = true
      if (mode === '目录内是另一代') await seedSession(w.home, { sessionId, createdAt: 2 })
      else if (mode !== '仅宿主新增' && mode !== '仅宿主已有') await seedSession(w.home, spec)
      if (sessionId !== kept.sessionId && mode !== '仅磁盘新增')
        corpus.push({ ...kept, sessionId, createdAt: 1, live: mode === '新增活体' })
    }
    const w: IntegrationWorld = await createWorld({
      host: { corpus, logs: { [sessionId]: { session: {}, events: [event] } } },
      fs: {
        ...fs,
        removeDir: async (path, scope) => {
          await fs.removeDir(path, scope)
          deleted = true
        },
        readFile: async (path) => {
          const raw = await fs.readFile(path)
          // 永久删除时等删完目录，专门命中批尾的最终复核。
          if (!changed && path.startsWith(sessionDirOf(w.home, kept)) && (deleted || operation === '孤儿附件清理'))
            await add()
          return raw
        },
      },
    })
    onTestFinished(() => w.cleanup())
    await seedSession(w.home, kept)
    const shared = await seedImage(w.home, SHARED)
    const exclusive = await seedImage(w.home, EXCLUSIVE)
    if (mode === '扫描前已有' || mode === '仅宿主已有' || mode === '目录内是另一代') await add()
    const result = operation === '孤儿附件清理' ? await clean(w) : await purge(w)
    expect(changed).toBe(true)
    expect(await pathExists(shared)).toBe(true)
    expect(await pathExists(exclusive)).toBe(false)
    expect(result).toMatchObject({ removed: 1, freedBytes: 3, failed: 0 })
  })
})

/** zstd 在不同 Node 版本的输出长度可变，取首对等长、引用不同图片的真实日志。 */
function sameSizeLogs() {
  const samples = new Map<number, Buffer>()
  for (let i = 0; i < 64; i++) {
    const image = imageIdOf(`same-size-${i}`)
    const next = log({ ...kept, images: [image] }, 4)
    const original = samples.get(next.length)
    if (original) return { original, next, image }
    samples.set(next.length, next)
  }
  throw new Error('没有找到等长压缩日志')
}

it('同名等长替换且修改时间相同仍按新日志保护图片', async () => {
  const fs = createFsPort()
  let changed = false
  const w: IntegrationWorld = await createWorld({
    host: { corpus: [kept] },
    fs: {
      ...fs,
      readFile: async (path) => {
        const raw = await fs.readFile(path)
        if (!changed && path.endsWith(latest)) {
          changed = true
          await rename(replacement, path)
        }
        return raw
      },
    },
  })
  onTestFinished(() => w.cleanup())
  const { original, next, image } = sameSizeLogs()
  const current = await seedFile(join(sessionDirOf(w.home, kept), latest), original)
  const replacement = await seedFile(join(w.home, 'replacement'), next)
  await utimes(current, 1, 1)
  await utimes(replacement, 1, 1)
  const shared = await seedImage(w.home, image)
  const exclusive = await seedImage(w.home, EXCLUSIVE)
  expect(await clean(w)).toMatchObject({ removed: 1, failed: 0 })
  expect(changed).toBe(true)
  expect(await pathExists(shared)).toBe(true)
  expect(await pathExists(exclusive)).toBe(false)
})

it('复核中日志仍在改写时整批保留并提示重试', async () => {
  const fs = createFsPort()
  let changes = 0
  const w: IntegrationWorld = await createWorld({
    host: { corpus: [kept] },
    fs: {
      ...fs,
      readFile: async (path) => {
        const raw = await fs.readFile(path)
        if (path.endsWith(latest)) {
          changes++
          await seedSession(w.home, { ...kept, text: '更新'.repeat(changes), images: [SHARED] })
        }
        return raw
      },
    },
  })
  onTestFinished(() => w.cleanup())
  await seedSession(w.home, kept)
  const shared = await seedImage(w.home, SHARED)
  const exclusive = await seedImage(w.home, EXCLUSIVE)
  const result = await clean(w)
  expect(result).toMatchObject({ removed: 0, failed: 0 })
  expect(result).toHaveProperty('skipped', expect.any(String))
  expect(changes).toBeGreaterThan(1)
  expect(await pathExists(shared)).toBe(true)
  expect(await pathExists(exclusive)).toBe(true)
})

it('清册外的回收站 v0、v3 日志共存时保住普通文件和别名，不影响同摘要的孤儿图片', async () => {
  const w = await createWorld({ host: { corpus: [] } })
  onTestFinished(() => w.cleanup())
  const row = await seedTrashDir(w.home, kept, 1000)
  const spec = { ...kept, files: [{ id: SHARED, name: 'readme.txt' }] }
  const v0 = { type: 'session', version: 0, id: kept.sessionId, createdAt: 1, delegationDepth: 0 }
  await seedFile(join(row.dir, 'session.jsonl.zstd'), zstdFrame([JSON.stringify(v0)]))
  await seedFile(join(row.dir, 'session.v3.jsonl.zstd'), log(spec, 3))
  const object = await seedFile(attachmentPathOf(w.home, 'file', SHARED), 'shared')
  const alias = join(fileAliasDirOf(w.home, SHARED), 'readme.txt')
  await mkdir(dirname(alias), { recursive: true })
  await link(object, alias)
  const orphan = await seedImage(w.home, SHARED)
  expect(await clean(w)).toMatchObject({ removed: 1, freedBytes: 3, failed: 0 })
  expect(await pathExists(object)).toBe(true)
  expect(await pathExists(alias)).toBe(true)
  expect(await pathExists(orphan)).toBe(false)
})

it.each(['日志', 'JSON'])('旧宿主回退读取 JSON 期间新增的%s引用也能阻止误删', async (mode) => {
  const fs = createFsPort()
  let changed = false
  const w: IntegrationWorld = await createWorld({
    fs: {
      ...fs,
      readFileHead: async (path, size) => {
        const raw = await fs.readFileHead(path, size)
        if (!changed && path.endsWith('ref.json')) {
          changed = true
          if (mode === '日志') await seedSession(w.home, { ...kept, images: [SHARED] })
          else await seedFile(path, JSON.stringify({ attachmentId: SHARED }))
        }
        return raw
      },
    },
  })
  onTestFinished(() => w.cleanup())
  await seedFile(join(w.home, 'storages', 'ref.json'), '{}')
  const shared = await seedImage(w.home, SHARED)
  const result = await clean(w)
  expect(changed).toBe(true)
  expect(await pathExists(shared)).toBe(true)
  expect(result).toMatchObject({ removed: 0, failed: 0 })
})
