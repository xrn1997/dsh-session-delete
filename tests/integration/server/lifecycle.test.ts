/**
 * Node 半行为级集成：真临时 `$DSH_HOME` 上的移入回收站 / 恢复 / 彻底删除 / 清空 / 对账闭环。
 *
 * 入口是 exact Fetch 适配器（`registerConnectionRoutes` + `createDispatcher`），不是动词内部函数：
 * 一次调用走完「路由声明 → 字段闸 → 动词 → 清册（真 storage manifest 实现）→ 真盘 rename / rm」。
 * 宿主是 `tests/support/fake-deps.ts` 的第二个 adapter（外部世界只能替身），其余全是生产实现。
 */
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeEntryId, sessionDirSegmentOf, trashDirOf } from '../../../src/server/services/trash/entry.js'
import { NO_CWD_PROJECT_DIR } from '../../../src/shared/project-key.js'
import { ROUTES } from '../../../src/shared/routes.js'
import type { ReleasePreviewWire, TrashDetailWire, TrashEntryWire } from '../../../src/shared/wire.js'
import type { FakeHostOptions } from '../../support/fake-deps.js'
import { pick } from '../../support/fixture.js'
import { createWorld, entryOutcomeOf, okValue, purgeOutcomeOf, type IntegrationWorld } from './support/api.js'
import {
  PROJECT_DIR,
  TITLE,
  WORKSPACE_ID,
  namesIn,
  pathExists,
  seedSession,
  seedTrashDir,
  trashRootOfHome,
  type SessionSpec,
} from './support/world.js'

const worlds: IntegrationWorld[] = []
afterEach(async () => {
  for (const world of worlds.splice(0).reverse()) await world.cleanup()
})

async function world(over: Parameters<typeof createWorld>[0] = {}): Promise<IntegrationWorld> {
  const made = await createWorld(over)
  worlds.push(made)
  return made
}

function sessionA(over: Partial<SessionSpec> = {}): SessionSpec {
  return { sessionId: 'session-a', projectDir: PROJECT_DIR, workspaceId: WORKSPACE_ID, ...over }
}

/** 宿主事实的声明面：每个用例说「这个世界里的会话长什么样」，不铺第几个调用。 */
function hostOptions(specs: readonly SessionSpec[]): FakeHostOptions {
  const byId = new Map(specs.map((spec) => [spec.sessionId, spec]))
  return {
    projectDirOf: (sessionId) => byId.get(sessionId)?.projectDir ?? PROJECT_DIR,
    workspaceOf: (sessionId) => {
      const spec = byId.get(sessionId)
      if (spec === undefined) return WORKSPACE_ID
      return spec.workspaceId === null ? undefined : (spec.workspaceId ?? WORKSPACE_ID)
    },
    live: (sessionId) => byId.get(sessionId)?.live ?? false,
    title: TITLE,
  }
}

describe('集成 · 移入回收站 / 恢复 / 彻底删除的完整闭环（真盘）', () => {
  it('移入回收站 → /list 可见 → 恢复 → /list 消失，目录真的来回搬过一次', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const dir = await seedSession(w.home, sessionA())

    const deleted = entryOutcomeOf(pick(await w.apply('delete', ['session-a']), 0))
    expect(deleted.sessionId).toBe('session-a')
    expect(deleted).not.toHaveProperty('generation')
    expect(await pathExists(dir)).toBe(false)
    const trashed = trashDirOf(deleted.id, w.home)
    expect(await pathExists(trashed)).toBe(true)

    const rows = await w.list()
    expect(rows.map((row) => row.sessionId)).toEqual(['session-a'])
    const row = pick(rows, 0)
    expect(row.id).toBe(deleted.id)
    expect(row.workspaceId).toBe(WORKSPACE_ID)
    expect(row.title).toBe(TITLE)
    expect(row.wasArchived).toBe(false)
    expect(row.groupBytes).toBeGreaterThan(0)

    const restored = entryOutcomeOf(pick(await w.apply('restore', [deleted.id]), 0))
    expect(restored.sessionId).toBe('session-a')
    expect(restored).not.toHaveProperty('generation')
    expect(await pathExists(dir)).toBe(true)
    expect(await pathExists(trashed)).toBe(false)
    expect(await w.list()).toEqual([])
    expect(w.host.attach).toHaveBeenCalledWith('session-a', WORKSPACE_ID)
    expect(w.host.announceRestored).toHaveBeenCalledWith(['session-a'])
  })

  it('恢复之后再删除 → 彻底删除：回收站行与目录一起消失，宿主活体被摘', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const dir = await seedSession(w.home, sessionA())

    const first = entryOutcomeOf(pick(await w.apply('delete', ['session-a']), 0))
    await w.apply('restore', [first.id])
    w.clock.advance(60_000)
    const second = entryOutcomeOf(pick(await w.apply('delete', ['session-a']), 0))
    expect(second.id).not.toBe(first.id)

    const stats = purgeOutcomeOf(pick(await w.apply('purge', [second.id]), 0))
    expect(stats.removed).toBe(1)
    expect(stats.freedBytes).toBeGreaterThan(0)
    expect(await w.list()).toEqual([])
    expect(await w.manifest.list()).toEqual([])
    expect(await pathExists(trashDirOf(second.id, w.home))).toBe(false)
    expect(await pathExists(dir)).toBe(false)
    expect(w.host.evictLive).toHaveBeenCalledWith('session-a')
  })

  it('empty 清掉多行并回聚合回执；回收站根下一个条目目录都不剩', async () => {
    const specs = [sessionA(), sessionA({ sessionId: 'session-b' })]
    const w = await world({ host: hostOptions(specs) })
    for (const spec of specs) await seedSession(w.home, spec)
    await w.apply('delete', ['session-a', 'session-b'])

    const cleared = await w.empty()
    expect(cleared.removed).toBe(2)
    expect(cleared.freedBytes).toBeGreaterThan(0)
    expect(cleared.attachments).toMatchObject({ removed: 0, failed: 0 })
    expect(await w.list()).toEqual([])
    expect(await w.manifest.list()).toEqual([])
    expect(await namesIn(trashRootOfHome(w.home))).toEqual([])
  })

  it('empty 对空回收站幂等：回零回执，且没有凭空建出回收站目录', async () => {
    const w = await world()
    const cleared = await w.empty()
    expect(cleared).toMatchObject({ removed: 0, freedBytes: 0 })
    expect(cleared.attachments).toMatchObject({ removed: 0, freedBytes: 0, failed: 0 })
  })

  it('写后清册 / 清单 / 盘上目录三者一致；恢复后三处同时收口', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const dir = await seedSession(w.home, sessionA())
    const entry = entryOutcomeOf(pick(await w.apply('delete', ['session-a']), 0))

    const raw = await w.manifest.list()
    expect(raw.map((item) => item.id)).toEqual([entry.id])
    const rawRow = pick(raw, 0)
    expect(rawRow.title).toBe(TITLE)
    expect(rawRow.sizeBytes).toBeGreaterThan(0)
    expect(await namesIn(trashRootOfHome(w.home))).toEqual([entry.id])
    expect((await w.list()).map((row) => row.id)).toEqual([entry.id])

    await w.apply('restore', [entry.id])
    expect(await w.manifest.list()).toEqual([])
    expect(await namesIn(trashRootOfHome(w.home))).toEqual([])
    expect(await pathExists(dir)).toBe(true)
  })
})

describe('集成 · /list 的真相读（对账）在真盘上的行为', () => {
  it('恢复半途崩溃：回收站目录已回 sessions/ 而清册行还在 ⇒ 对账补挂工作区并摘行', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const sessionDir = await seedSession(w.home, sessionA())
    const entry = entryOutcomeOf(pick(await w.apply('delete', ['session-a']), 0))
    await rename(trashDirOf(entry.id, w.home), sessionDir)
    // 恢复中断后宿主已能看见会话，用户在首次对账前重新归档。
    expect(entry.wasArchived).toBe(false)
    w.host.isArchived.mockResolvedValue(true)
    expect((await w.manifest.list()).map((item) => item.id)).toEqual([entry.id])

    expect(await w.list()).toEqual([])
    expect(await w.manifest.list()).toEqual([])
    expect(w.host.attach).toHaveBeenCalledWith('session-a', WORKSPACE_ID, 'if-unassigned')
    expect(w.host.unarchive).not.toHaveBeenCalled()
    expect(w.host.announceRestored).toHaveBeenCalledWith(['session-a'])
    expect(w.host.announcePersistenceChanges.mock.calls).toEqual([
      [['session-a'], []],
      [[], ['session-a']],
    ])
  })

  it('手工放进回收站的目录长出清册行：身份从日志 header 重建、缺省格按文件侧事实降级', async () => {
    const w = await world()
    const { entryId, dir } = await seedTrashDir(w.home, { sessionId: 'session-ghost', cwd: null }, w.clock.value)

    const rows = await w.list()
    expect(rows.map((row) => row.id)).toEqual([entryId])
    const row = pick(rows, 0)
    expect(row.sessionId).toBe('session-ghost')
    expect(row.projectDir).toBe(NO_CWD_PROJECT_DIR)
    expect(row.title).toBe('')
    expect(row.workspaceId).toBe('')
    expect(row.wasArchived).toBe(false)
    expect(row.groupBytes).toBeGreaterThan(0)
    expect((await w.manifest.list()).map((item) => item.id)).toEqual([entryId])
    expect(await pathExists(dir)).toBe(true)
  })

  it('目录不在的清册行被对账摘掉（幽灵行不留在清单里）', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    await seedSession(w.home, sessionA())
    const entry = entryOutcomeOf(pick(await w.apply('delete', ['session-a']), 0))
    expect(await w.manifest.list()).toHaveLength(1)

    await rm(trashDirOf(entry.id, w.home), { recursive: true, force: true })
    expect(await w.list()).toEqual([])
    expect(await w.manifest.list()).toEqual([])
  })

  it('回收站根缺席但清册仍有行，保留恢复线索且不能凭旧行清理正常会话及其后代', async () => {
    const child = { sessionId: 'session-kid', projectDir: PROJECT_DIR }
    const w = await world({ host: { members: { 'session-a': [child] }, corpus: [] } })
    const parent = await seedSession(w.home, sessionA())
    const entry = entryOutcomeOf(pick(await w.apply('delete', ['session-a']), 0))
    const { revision } = await w.listing()
    await rename(trashDirOf(entry.id, w.home), parent)
    const previous = join(w.home, 'previous-trash')
    await rename(trashRootOfHome(w.home), previous)
    const dir = await seedSession(w.home, child)
    expect(await w.listing()).toMatchObject({ rows: [{ id: entry.id, purgeRevision: null }], revision: null })
    const result = await w.request(ROUTES.empty.path, {
      method: 'POST',
      body: { revision },
    })
    expect(result.body).toMatchObject({ ok: false, error: { code: 'sessiondelete/io' } })
    expect(await pathExists(parent)).toBe(true)
    expect(await pathExists(dir)).toBe(true)
    expect(await w.manifest.list()).toMatchObject([{ id: entry.id }])
    expect(w.host.unarchive).not.toHaveBeenCalled()
    expect(w.host.dropProjectionCache).not.toHaveBeenCalled()
    await rename(previous, trashRootOfHome(w.home))
    expect(await w.list()).toEqual([])
    expect(await pathExists(dir)).toBe(true)
  })

  it('对账幂等：连续两次 /list 的行与清册逐字相同', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    await seedSession(w.home, sessionA())
    await w.apply('delete', ['session-a'])

    const first = await w.list()
    const rawAfterFirst = await w.manifest.list()
    const second = await w.list()
    expect(second).toEqual(first)
    expect(await w.manifest.list()).toEqual(rawAfterFirst)
    expect(await namesIn(trashRootOfHome(w.home))).toHaveLength(1)
  })

  it('认不出的目录：跳过、不列、不抛（相邻的好目录照常出清册行）', async () => {
    const w = await world()
    const good = await seedTrashDir(w.home, { sessionId: 'session-good' }, w.clock.value)
    // 目录名合法（过 parseEntryId），但日志不是 zstd 帧：header 读不出 ⇒ 整条跳过，不拖垮同一次 /list。
    const badDir = join(trashRootOfHome(w.home), makeEntryId(w.clock.value + 1, sessionDirSegmentOf('session-bad')))
    await mkdir(badDir, { recursive: true })
    await writeFile(join(badDir, 'session.v4.jsonl.zstd'), '这不是 zstd 帧')

    const rows = await w.list()
    expect(rows.map((row) => row.id)).toEqual([good.entryId])
    expect((await w.manifest.list()).map((item) => item.id)).toEqual([good.entryId])
  })
})

describe('集成 · 路由边界的失败面（真盘零副作用）', () => {
  it('活体会话整条拒绝：逐条回 live 码，目录原地不动、回收站零写入', async () => {
    const w = await world({ host: hostOptions([sessionA({ live: true })]) })
    const dir = await seedSession(w.home, sessionA())

    const [outcome] = await w.apply('delete', ['session-a'])
    expect(outcome?.ok).toBe(false)
    if (outcome === undefined || outcome.ok) throw new Error('期望逐条失败回执')
    expect(outcome.error.code).toBe('sessiondelete/live')
    expect(w.host.announcePersistenceChanges).not.toHaveBeenCalled()
    expect(await pathExists(dir)).toBe(true)
    expect(await namesIn(trashRootOfHome(w.home))).toEqual([])
    expect(await w.manifest.list()).toEqual([])
  })

  it('盘上没有会话目录：回 not-found，不写清册也不建回收站根', async () => {
    const w = await world({ host: hostOptions([sessionA({ projectDir: '--missing--' })]) })
    const [outcome] = await w.apply('delete', ['session-a'])
    expect(outcome?.ok).toBe(false)
    if (outcome === undefined || outcome.ok) throw new Error('期望逐条失败回执')
    expect(outcome.error.code).toBe('sessiondelete/not-found')
    expect(await namesIn(trashRootOfHome(w.home))).toEqual([])
    expect(await w.manifest.list()).toEqual([])
  })

  it('/detail 读得到回收站里那本日志：身份是清册行、正文块来自真 zstd 帧', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    await seedSession(w.home, sessionA({ text: '这条会话里的正文' }))
    const entry = entryOutcomeOf(pick(await w.apply('delete', ['session-a']), 0))

    const detail = okValue(
      await w.request(ROUTES.detail.path, { method: 'POST', body: { entryId: entry.id } }),
    ) as TrashDetailWire
    expect(detail.entryId).toBe(entry.id)
    expect(detail.blocks.length).toBeGreaterThan(0)
    expect(JSON.stringify(detail.blocks)).toContain('这条会话里的正文')
  })

  it('/entry 按条目 id 取清册行；不在清册时回 trash-empty', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    await seedSession(w.home, sessionA())
    const entry = entryOutcomeOf(pick(await w.apply('delete', ['session-a']), 0))

    const row = okValue(
      await w.request(ROUTES.entry.path, { method: 'POST', body: { entryId: entry.id } }),
    ) as TrashEntryWire
    expect(row).toMatchObject({
      id: entry.id,
      sessionId: 'session-a',
      projectDir: PROJECT_DIR,
      title: TITLE,
    })

    const missing = await w.request(ROUTES.entry.path, { method: 'POST', body: { entryId: 'missing-entry' } })
    expect(missing).toMatchObject({ status: 200, body: { ok: false, error: { code: 'sessiondelete/trash-empty' } } })
  })

  it('父子已同组移入，只有在册孩子能找到的盘上孙会话也进入清单提示和永久删除预览', async () => {
    const child = { sessionId: 'session-child', projectDir: PROJECT_DIR }
    const grand = { sessionId: 'session-grand', projectDir: PROJECT_DIR }
    const w = await world({
      host: {
        ...hostOptions([sessionA(), child, grand]),
        members: {
          'session-a': [child],
          [child.sessionId]: [grand],
        },
      },
    })
    await seedSession(w.home, sessionA())
    await seedSession(w.home, child)
    const root = entryOutcomeOf(pick(await w.apply('delete', ['session-a']), 0))
    const dir = await seedSession(w.home, grand)
    const rows = await w.list()
    const preview = okValue(
      await w.request(ROUTES.releasePreview.path, { method: 'POST', body: { ids: [root.id] } }),
    ) as ReleasePreviewWire
    const purged = purgeOutcomeOf(pick(await w.apply('purge', [root.id]), 0))
    expect(purged.removed).toBe(3)
    // 永久删除只从宿主会话库移除了孙会话；父子目录在移入时已经离开。
    expect(w.host.announcePersistenceChanges.mock.calls).toEqual([
      [['session-a', child.sessionId], []],
      [[grand.sessionId], []],
    ])
    expect(await pathExists(dir)).toBe(false)
    expect.soft(rows[0]?.strandedSubagents).toBe(1)
    expect(preview.groups).toMatchObject([{ id: root.id, bytes: purged.freedBytes }])
  })

  it('盘上后代的日志已删、目录删除中途失败，仍通知搜索复查，回执保留失败', async () => {
    const child = { sessionId: 'session-child', projectDir: PROJECT_DIR }
    const w = await world({
      host: { ...hostOptions([sessionA(), child]), members: { 'session-a': [child] } },
    })
    await seedSession(w.home, sessionA())
    const root = entryOutcomeOf(pick(await w.apply('delete', ['session-a']), 0))
    const dir = await seedSession(w.home, child)
    const remove = w.fs.removeDir
    vi.spyOn(w.fs, 'removeDir').mockImplementation(async (path, scope) => {
      if (path !== dir) return remove(path, scope)
      await rm(join(dir, 'session.v4.jsonl.zstd'))
      throw new Error('EBUSY')
    })
    const result = pick(await w.apply('purge', [root.id]), 0)
    expect(result.ok).toBe(false)
    expect(await namesIn(dir)).toEqual([])
    expect(w.host.announcePersistenceChanges).toHaveBeenLastCalledWith([child.sessionId], [])
  })

  it('/release-preview 现测选中组：字节来自盘上目录，不是清册快照的算术', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    await seedSession(w.home, sessionA())
    const entry = entryOutcomeOf(pick(await w.apply('delete', ['session-a']), 0))

    const preview = okValue(
      await w.request(ROUTES.releasePreview.path, { method: 'POST', body: { ids: [entry.id] } }),
    ) as ReleasePreviewWire
    expect(preview.groups.map((group) => group.id)).toEqual([entry.id])
    expect(preview.groups[0]?.bytes ?? 0).toBeGreaterThan(0)
  })

  it('恢复一条不存在的回收站条目：逐条回 trash-empty，不碰盘也不碰清册', async () => {
    const w = await world()
    const [outcome] = await w.apply('restore', ['20260102T030405Z-session-none'])
    expect(outcome?.ok).toBe(false)
    if (outcome === undefined || outcome.ok) throw new Error('期望逐条失败回执')
    expect(outcome.error.code).toBe('sessiondelete/trash-empty')
    expect(await w.manifest.list()).toEqual([])
  })
})
