import { link, mkdir, readFile, rename, symlink, truncate } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFsPort } from '../../../src/server/adapters/ports/fs-port.js'
import { MAX_SESSION_LOG_BYTES } from '../../../src/server/services/log/session-log.js'
import { attachmentPathOf, fileAliasDirOf } from '../../../src/server/services/trash/attachments.js'
import { SafeSnapshot } from '../../../src/server/adapters/ports/safe-snapshot.js'
import { probeExternalSessions, readExternalSessions } from '../../../src/server/services/trash/external-sessions.js'
import { ROUTES } from '../../../src/shared/routes.js'
import { WIRE_VALUE_GUARDS } from '../../../src/shared/wire.js'
import { pick } from '../../support/fixture.js'
import { createWorld, entryOutcomeOf, okValue, purgeOutcomeOf, type IntegrationWorld } from './support/api.js'
import {
  PROJECT_DIR,
  imageIdOf,
  pathExists,
  seedFile,
  seedImage,
  seedSession,
  seedTrashDir,
  sessionLogLines,
  zstdFrame,
} from './support/world.js'

const worlds: IntegrationWorld[] = []
afterEach(async () => {
  for (const w of worlds.splice(0).reverse()) await w.cleanup()
})

const local = 'session-a'
const image = imageIdOf('aaa')
const file = { id: imageIdOf('full text'), name: 'notes.txt' }
const exclusive = imageIdOf('unused')
const recovery = join('dsh-bot-session-recovery', 'a'.repeat(64))
const bot = 'session-bbbbbbbb-bbbb-4000-8000-cccccccccccc'
const archive = 'sessions-archive'
const workspace = join(archive, PROJECT_DIR)

async function world(fs = createFsPort()): Promise<IntegrationWorld> {
  const w = await createWorld({
    fs,
    host: {
      projectDirOf: () => PROJECT_DIR,
      workspaceOf: () => 'ws',
      live: () => false,
      corpus: [],
    },
  })
  worlds.push(w)
  return w
}

async function clean(w: IntegrationWorld) {
  return okValue(await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} }))
}

describe('集成 · 外部会话为宿主会话、缓存与附件提供保留依据', () => {
  it('宿主查询与外部恢复交错时，宁可终止本轮清理也不把父的投影当孤儿', async () => {
    const sessionId = 'session-parent'
    const w = await createWorld({ host: { corpus: [], projectionCache: [sessionId] } })
    worlds.push(w)
    const original = await seedSession(w.home, { sessionId })
    const dest = join(w.home, archive, 'workspace', sessionId)
    await mkdir(dirname(dest), { recursive: true })
    await rename(original, dest)
    w.host.listSessions.mockImplementationOnce(async () => {
      await rename(dest, original)
      return { available: true, value: [] }
    })
    const response = await w.request(ROUTES.projectionClean.path, { method: 'POST', body: {} })
    expect(w.host.dropProjectionCache).not.toHaveBeenCalled()
    expect(response.body).toMatchObject({ ok: false, error: { code: 'sessiondelete/io' } })
    expect(JSON.stringify(response.body)).not.toContain(w.home)
  })

  it('外部父仍在，宿主侧聊及父的投影都不算孤儿，旧清理请求也不能删除孩子', async () => {
    const child = {
      sessionId: 'session-child',
      parentSessionId: 'parent',
      projectDir: PROJECT_DIR,
      subagent: false,
      side: true,
    }
    const w = await createWorld({ host: { corpus: [child], projectionCache: ['session-parent', 'session-unrelated'] } })
    worlds.push(w)
    const path = await seedSession(w.home, child)
    const before = await w.orphans()
    const parent = await seedSession(w.home, { sessionId: 'session-parent' })
    const dest = join(w.home, archive, 'workspace', 'session-parent')
    await mkdir(dirname(dest), { recursive: true })
    await rename(parent, dest)
    expect(okValue(await w.request(ROUTES.orphans.path))).toMatchObject({ totalSessions: 0 })
    expect(okValue(await w.request(ROUTES.projectionOrphans.path))).toMatchObject({ count: 1 })
    expect(await w.cleanOrphans(before)).toMatchObject([{ ok: false }])
    expect(await pathExists(path)).toBe(true)
  })

  it('孤儿闭包遇到外部同名父时，不能顺着宿主副本把孩子与投影一起清掉', async () => {
    const parent = { sessionId: 'session-parent', projectDir: PROJECT_DIR, parentSessionId: 'missing', subagent: true }
    const child = { sessionId: 'child', projectDir: PROJECT_DIR, parentSessionId: 'parent', subagent: true }
    const w = await createWorld({ host: { corpus: [parent, child] } })
    worlds.push(w)
    await seedSession(w.home, parent)
    const childDir = await seedSession(w.home, child)
    const before = await w.orphans()
    await seedFile(
      join(w.home, archive, 'workspace', 'parent', 'session.v4.jsonl.zstd'),
      zstdFrame(sessionLogLines({ sessionId: 'parent' })),
    )
    expect(okValue(await w.request(ROUTES.orphans.path))).toMatchObject({ totalSessions: 0 })
    expect(await w.cleanOrphans(before)).toMatchObject([{ ok: false }])
    expect(await pathExists(childDir)).toBe(true)
    expect(w.host.dropProjectionCache).not.toHaveBeenCalled()
  })

  it.each(['purge', 'empty'])('%s 只清本插件的同名条目，保留外部父的宿主孩子与投影', async (action) => {
    const sessionId = 'session-parent'
    const child = {
      sessionId: 'child',
      projectDir: PROJECT_DIR,
      parentSessionId: 'parent',
      side: true,
      subagent: false,
    }
    const w = await createWorld({ host: { corpus: [child], members: { [sessionId]: [child] } } })
    worlds.push(w)
    const { entryId, dir } = await seedTrashDir(w.home, { sessionId }, w.clock.value)
    const childDir = await seedSession(w.home, child)
    const external = await seedFile(
      join(w.home, archive, 'workspace', 'parent', 'session.v4.jsonl.zstd'),
      zstdFrame(sessionLogLines({ sessionId: 'parent' })),
    )
    const listed = await w.list()
    const preview = okValue(await w.request(ROUTES.releasePreview.path, { method: 'POST', body: { ids: [entryId] } }))
    expect(preview).toMatchObject({ groups: [{ id: entryId, bytes: await createFsPort().sizeOfDir(dir) }] })
    if (action === 'purge') expect(await w.apply('purge', [entryId])).toMatchObject([{ ok: true }])
    else await w.empty()
    expect(await pathExists(dir)).toBe(false)
    expect(await pathExists(childDir)).toBe(true)
    expect(await pathExists(external)).toBe(true)
    expect(w.host.dropProjectionCache).not.toHaveBeenCalled()
    expect(pick(listed, 0).strandedSubagents).toBeUndefined()
  })

  it.each(['purge', 'empty'])('%s 遇到外部目录不完整时只清已确认的本地条目，不碰宿主分支和缓存', async (action) => {
    const child = { sessionId: 'child', projectDir: PROJECT_DIR, subagent: true, parentSessionId: 'parent' }
    const w = await createWorld({ host: { corpus: [child], members: { parent: [child] } } })
    worlds.push(w)
    const { entryId, dir } = await seedTrashDir(w.home, { sessionId: 'parent' }, w.clock.value)
    const childDir = await seedSession(w.home, child)
    const external = await seedFile(
      join(w.home, archive, 'workspace', 'parent', 'session.v4.jsonl.zstd'),
      Buffer.from('damaged'),
    )
    expect(pick(await w.list(), 0).strandedSubagents).toBeUndefined()
    if (action === 'purge') expect(await w.apply('purge', [entryId])).toMatchObject([{ ok: true }])
    else await w.empty()
    expect(await pathExists(dir)).toBe(false)
    expect(await pathExists(external)).toBe(true)
    expect(await pathExists(childDir)).toBe(true)
    expect(w.host.dropProjectionCache).not.toHaveBeenCalled()
  })

  it.each(['读取归档', '摘工作区', '已删除子目录'])('%s时出现同名外部父，停止后续删除', async (timing) => {
    const child = { sessionId: 'child', projectDir: PROJECT_DIR, subagent: true, parentSessionId: 'parent' }
    const sibling = { ...child, sessionId: 'sibling' }
    const children = [sibling, child]
    const w = await createWorld({ host: { corpus: children, members: { parent: children } } })
    worlds.push(w)
    const { entryId, dir } = await seedTrashDir(w.home, { sessionId: 'parent' }, w.clock.value)
    const childDir = await seedSession(w.home, child)
    const siblingDir = await seedSession(w.home, sibling)
    await w.list()
    const restoreParent = async () => {
      await seedFile(
        join(w.home, archive, 'workspace', 'parent', 'session.v4.jsonl.zstd'),
        zstdFrame(sessionLogLines({ sessionId: 'parent' })),
      )
    }
    if (timing === '读取归档')
      w.host.isArchived.mockImplementationOnce(async () => {
        await restoreParent()
        return false
      })
    else if (timing === '摘工作区') w.host.detach.mockImplementationOnce(restoreParent)
    else {
      const removeDir = w.fs.removeDir
      vi.spyOn(w.fs, 'removeDir').mockImplementationOnce(async (target, scope) => {
        await removeDir(target, scope)
        await restoreParent()
      })
    }
    expect(await w.apply('purge', [entryId])).toMatchObject([{ ok: false }])
    expect(await pathExists(childDir)).toBe(timing !== '已删除子目录')
    expect(await pathExists(siblingDir)).toBe(true)
    expect(await pathExists(dir)).toBe(true)
    expect(w.host.dropProjectionCache.mock.calls.flat(2)).not.toContain('parent')
  })

  it('孤儿计划量完后外部父重新出现，写前停止清理并保留孩子和投影', async () => {
    const child = { sessionId: 'child', projectDir: PROJECT_DIR, subagent: true, parentSessionId: 'parent' }
    const w = await createWorld({ host: { corpus: [child] } })
    worlds.push(w)
    const childDir = await seedSession(w.home, child)
    w.host.isArchived.mockImplementationOnce(async () => {
      await seedFile(
        join(w.home, workspace, 'session-parent', 'session.v4.jsonl.zstd'),
        zstdFrame(sessionLogLines({ sessionId: 'session-parent' })),
      )
      return false
    })
    expect(await w.cleanOrphans(await w.orphans())).toMatchObject([{ ok: false }])
    expect(await pathExists(childDir)).toBe(true)
    expect(w.host.unarchive).not.toHaveBeenCalled()
    expect(w.host.dropProjectionCache).not.toHaveBeenCalled()
  })

  it('盘上中间节点另有外部副本时，保留该分支，但仍删除不共享的同级子会话', async () => {
    const child = { sessionId: 'child', projectDir: PROJECT_DIR }
    const grand = { sessionId: 'grand', projectDir: PROJECT_DIR }
    const sibling = { sessionId: 'sibling', projectDir: PROJECT_DIR }
    const w = await createWorld({ host: { members: { parent: [child, grand, sibling], child: [grand] } } })
    worlds.push(w)
    const { entryId } = await seedTrashDir(w.home, { sessionId: 'parent' }, w.clock.value)
    const kept = await seedSession(w.home, child)
    const nested = await seedSession(w.home, grand)
    const other = await seedSession(w.home, sibling)
    await seedFile(
      join(w.home, archive, 'workspace', 'session-child', 'session.v4.jsonl.zstd'),
      zstdFrame(sessionLogLines({ sessionId: 'session-child' })),
    )
    expect(await w.apply('purge', [entryId])).toMatchObject([{ ok: true }])
    expect(await pathExists(other)).toBe(false)
    expect(await pathExists(kept)).toBe(true)
    expect(await pathExists(nested)).toBe(true)
  })

  it('永久删除后，外部归档里的原日志移回仍能回读共享图片、文件和别名，独占图片已清理', async () => {
    const w = await world()
    const sessionId = 'session-abc'
    const spec = { sessionId, images: [image], files: [file] }
    const original = await seedSession(w.home, spec)
    const log = join(original, 'session.v4.jsonl.zstd')
    const before = await readFile(log)
    const dest = join(w.home, workspace, sessionId)
    await mkdir(dirname(dest), { recursive: true })
    await rename(original, dest)
    const img = await seedImage(w.home, image)
    const unused = await seedImage(w.home, exclusive)
    const doc = await seedFile(attachmentPathOf(w.home, 'file', file.id), 'full text')
    const alias = join(fileAliasDirOf(w.home, file.id), file.name)
    await mkdir(dirname(alias), { recursive: true })
    await link(doc, alias)
    await seedSession(w.home, { sessionId: local, images: [image, exclusive], files: [file] })
    const entry = entryOutcomeOf(pick(await w.apply('delete', [local]), 0))
    const value = purgeOutcomeOf(pick(await w.apply('purge', [entry.id]), 0))
    expect(value.attachments).toMatchObject({ removed: 1, failed: 0 })
    expect(await pathExists(unused)).toBe(false)
    await rename(dest, original)
    expect(await readFile(log)).toEqual(before)
    expect(await readFile(img, 'utf8')).toBe('aaa')
    expect(await readFile(doc, 'utf8')).toBe('full text')
    expect(await readFile(alias, 'utf8')).toBe('full text')
  })

  it('指纹恢复目录的明文 v4 只保护文件，清空仍删掉同摘要的图片', async () => {
    const w = await world()
    const dir = join(w.home, recovery, bot)
    const lines = sessionLogLines({ sessionId: bot, files: [file] })
    const original = lines.join('\n') + '\n'
    const log = await seedFile(join(dir, 'session.v4.jsonl'), original)
    await seedFile(join(dir, 'session.lock'), '')
    const img = await seedImage(w.home, file.id)
    const doc = await seedFile(attachmentPathOf(w.home, 'file', file.id), 'full text')
    await seedSession(w.home, { sessionId: local, images: [file.id], files: [file] })
    await w.apply('delete', [local])
    const result = await w.empty()
    expect(result.attachments).toMatchObject({ removed: 1, failed: 0 })
    expect(await pathExists(img)).toBe(false)
    expect(await readFile(doc, 'utf8')).toBe('full text')
    expect(await readFile(log, 'utf8')).toBe(original)
  })

  it('孤儿检查与清理读取工作区的多帧会话，忽略冷归档、投影、索引和正文里的裸摘要', async () => {
    const w = await world()
    const root = join(w.home, archive)
    const sessionId = 'session-2'
    const lines = sessionLogLines({ sessionId, images: [image], files: [file], text: exclusive })
    // 帧边界切在下一条事件中间。首帧已含完整头，不能把事件前缀误判成日志头截断。
    const event = pick(lines, 1)
    const log = Buffer.concat([
      zstdCompressSync(Buffer.from(pick(lines, 0) + '\n' + event.slice(0, 10))),
      zstdFrame([event.slice(10)]),
    ])
    const path = await seedFile(join(root, '--C-~U4E0B--', sessionId, 'session.v4.jsonl.zstd'), log)
    const privateFile = await seedFile(join(root, '_assets', 'objects', 'ff', 'private'), 'keep')
    await seedFile(join(root, '_projcache', sessionId + '.json'), exclusive)
    await seedFile(join(root, 'archive-index.json'), JSON.stringify({ attachmentId: exclusive }))
    const img = await seedImage(w.home, image)
    const unused = await seedImage(w.home, exclusive)
    const doc = await seedFile(attachmentPathOf(w.home, 'file', file.id), 'full text')
    expect(await readExternalSessions(w.home)).toMatchObject([{ sessionIds: [sessionId], status: 'ok' }])
    expect(okValue(await w.request(ROUTES.attachmentOrphans.path))).toMatchObject({
      count: 1,
      items: [{ attachmentId: exclusive }],
    })
    expect(await clean(w)).toMatchObject({ removed: 1 })
    expect(await pathExists(unused)).toBe(false)
    expect(await readFile(img, 'utf8')).toBe('aaa')
    expect(await readFile(doc, 'utf8')).toBe('full text')
    expect(await readFile(path)).toEqual(log)
    expect(await readFile(privateFile, 'utf8')).toBe('keep')
  })

  it('首屏只探测固定根，手动检查按日志头认 ID，多处同 ID 不自动去重，损坏来源不影响其它来源', async () => {
    const w = await world()
    const sessionId = 'session-归档'
    const log = zstdFrame(sessionLogLines({ sessionId, text: 'private-text' }))
    await seedFile(join(w.home, 'backup', sessionId, 'session.v4.jsonl.zstd'), log)
    expect(await probeExternalSessions(w.home)).toEqual([])
    expect(await readExternalSessions(w.home)).toEqual([])
    await seedFile(
      join(w.home, 'dsh-bot-session-recovery', 'b'.repeat(64), 'session-def', 'session.v4.jsonl.zstd'),
      log,
    )
    await seedFile(join(w.home, recovery, bot, 'session.v4.jsonl.zstd'), zstdFrame(sessionLogLines({ sessionId: bot })))
    for (const ws of ['--private-workspace--', '_no-cwd']) {
      await seedFile(join(w.home, archive, ws, 'session-~5F52~6863', 'session.v4.jsonl.zstd'), log)
    }
    expect(await probeExternalSessions(w.home)).toEqual(['dsh-bot-recovery', 'dsh-qingzhou'])
    const rows = await readExternalSessions(w.home)
    expect(rows).toMatchObject([
      { id: 'dsh-bot-recovery', status: 'unsupported', sessionIds: [bot] },
      { id: 'dsh-qingzhou', status: 'ok', sessionIds: [sessionId, sessionId] },
    ])
    expect(JSON.stringify(rows)).not.toMatch(/private|session-def/)
    const report = okValue(await w.request(ROUTES.integrations.path))
    if (!WIRE_VALUE_GUARDS.integrations(report)) throw new Error('第三方列表回包无效')
    const members = report.sources.flatMap((s) => s.groups.flatMap((g) => g.members))
    expect(members).toContainEqual(
      expect.objectContaining({ sessionId: bot, role: 'external', location: 'external', movable: false }),
    )
    expect(members).toContainEqual(expect.objectContaining({ sessionId, location: 'conflict', movable: false }))
    expect(JSON.stringify(report)).not.toMatch(/private|session-def/)
  })

  it('离开「其他」取消刷新后，不再逐一打开剩下的会话目录', async () => {
    const w = await world()
    const count = 12
    for (let i = 0; i < count; i++) {
      const sessionId = `session-ext-${i}`
      await seedFile(
        join(w.home, workspace, sessionId, 'session.v4.jsonl.zstd'),
        zstdFrame(sessionLogLines({ sessionId })),
      )
    }
    const controller = new AbortController()
    const observed = vi.spyOn(SafeSnapshot.prototype, 'observe')
    const read = vi.spyOn(SafeSnapshot.prototype, 'read').mockImplementationOnce(async () => {
      controller.abort()
      throw new Error('首个日志读取期间离开页面')
    })
    try {
      await expect(readExternalSessions(w.home, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
      const dirs = observed.mock.calls.filter(([, , kind]) => kind === 'directory')
      expect(dirs.length).toBeLessThan(count)
    } finally {
      read.mockRestore()
      observed.mockRestore()
    }
  })

  it('仅检查身份可有界读取超限日志，附件证明不能把超限折成没有引用', async () => {
    const w = await world()
    const sessionId = 'session-abc'
    const log = await seedFile(
      join(w.home, workspace, sessionId, 'session.v4.jsonl'),
      sessionLogLines({ sessionId }).join('\n') + '\n',
    )
    await truncate(log, MAX_SESSION_LOG_BYTES + 1)
    const img = await seedImage(w.home, image)
    expect(await readExternalSessions(w.home)).toMatchObject([{ sessionIds: [sessionId], status: 'ok' }])
    expect(await clean(w)).toHaveProperty('skipped', expect.stringContaining('dsh-qingzhou'))
    expect(await pathExists(img)).toBe(true)
  })

  it('原日志改写后本轮不删任何对象，下一次按新引用重新计算', async () => {
    const fs = createFsPort()
    const sessionId = 'session-abc'
    let log: string | undefined
    const w = await world({
      ...fs,
      async exists(path) {
        if (log && path.endsWith('/sessions')) {
          await seedFile(log, zstdFrame(sessionLogLines({ sessionId, images: [image] })))
          log = undefined
        }
        return fs.exists(path)
      },
    })
    log = await seedFile(
      join(w.home, workspace, sessionId, 'session.v4.jsonl.zstd'),
      zstdFrame(sessionLogLines({ sessionId })),
    )
    const img = await seedImage(w.home, image)
    const orphan = await seedImage(w.home, exclusive)
    expect(await clean(w)).toHaveProperty('skipped', expect.stringContaining('外部会话'))
    expect(await pathExists(orphan)).toBe(true)
    expect(await clean(w)).toMatchObject({ removed: 1 })
    expect(await pathExists(orphan)).toBe(false)
    expect(await pathExists(img)).toBe(true)
  })

  it('外部日志尾部损坏时仍可列出身份，永久删除只删会话，孤儿清理同样跳过对象', async () => {
    const w = await world()
    const sessionId = 'session-abc'
    const header = pick(sessionLogLines({ sessionId }), 0)
    await seedFile(join(w.home, workspace, sessionId, 'session.v4.jsonl'), header + '\n{"private-text"')
    expect(await readExternalSessions(w.home)).toMatchObject([{ status: 'ok', sessionIds: [sessionId] }])
    const img = await seedImage(w.home, image)
    await seedSession(w.home, { sessionId: local, images: [image] })
    const entry = entryOutcomeOf(pick(await w.apply('delete', [local]), 0))
    const result = purgeOutcomeOf(pick(await w.apply('purge', [entry.id]), 0))
    expect(result.removed).toBe(1)
    expect(result.attachments?.removed).toBe(0)
    expect(result.attachments?.skipped).toContain('dsh-qingzhou')
    expect(result.attachments?.skipped).not.toContain(w.home)
    expect(result.attachments?.skipped).not.toContain('private-text')
    const resultOfClean = await clean(w)
    expect(resultOfClean).toMatchObject({ removed: 0 })
    expect(resultOfClean).toHaveProperty('skipped', expect.stringContaining('dsh-qingzhou'))
    expect(await pathExists(img)).toBe(true)
  })

  it.each(['root', 'workspace', 'session'])('拒绝 %s 层的目录联接，不读取其它 home 的会话身份', async (level) => {
    const outside = await world()
    const w = await world()
    const path = [archive, PROJECT_DIR, 'session-abc']
    const prefix = path.slice(0, level === 'root' ? 1 : level === 'workspace' ? 2 : 3)
    await seedFile(
      join(outside.home, ...path, 'session.v4.jsonl.zstd'),
      zstdFrame(sessionLogLines({ sessionId: 'session-abc' })),
    )
    const junction = join(w.home, ...prefix)
    await mkdir(dirname(junction), { recursive: true })
    await symlink(join(outside.home, ...prefix), junction, 'junction')
    const img = await seedImage(w.home, image)
    expect(await readExternalSessions(w.home)).toMatchObject([{ status: 'unsupported', sessionIds: [] }])
    const result = await clean(w)
    expect(result).toMatchObject({ removed: 0 })
    expect(result).toHaveProperty('skipped', expect.stringContaining('dsh-qingzhou'))
    expect(await pathExists(img)).toBe(true)
  })

  it('盘扫期间新建外部归档目录并移走会话，即使宿主扫描漏过也会拒绝本轮独占证明', async () => {
    const fs = createFsPort()
    const sessionId = 'session-abc'
    let move: (() => Promise<void>) | undefined
    const w = await world({
      ...fs,
      async exists(path) {
        if (move && path.endsWith('/sessions')) {
          await move()
          move = undefined
        }
        return fs.exists(path)
      },
    })
    const original = await seedSession(w.home, { sessionId, images: [image] })
    const img = await seedImage(w.home, image)
    move = async () => {
      await mkdir(join(w.home, workspace), { recursive: true })
      await rename(original, join(w.home, workspace, sessionId))
    }
    const result = await clean(w)
    expect(result).toMatchObject({ removed: 0 })
    expect(result).toHaveProperty('skipped', expect.stringContaining('外部会话'))
    expect(await pathExists(img)).toBe(true)
    expect(await clean(w)).toEqual({ removed: 0, freedBytes: 0, failed: 0 })
  })
})
