/**
 * Node 半行为级集成：归档与回收站两套状态的隔离，以及「显式动作」边界在真盘上的落地。
 *
 * 语料与归档集是宿主事实（fake host 的可变集合），会话本体、回收站目录、清册和路由都走生产实现。
 * 钉住的三件事：移入回收站**不改归档**、`unarchive` 只出现在用户显式动作里、恢复按 `wasArchived`
 * 决定要不要走旧条目迁移（而不是替用户改归档态）。
 */
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionIdentity } from '../../../src/server/adapters/ports/host-port.js'
import { trashDirOf } from '../../../src/server/services/trash/entry.js'
import { ROUTES } from '../../../src/shared/routes.js'
import type { ArchiveListWire } from '../../../src/shared/wire.js'
import type { FakeHostOptions } from '../../support/fake-deps.js'
import { pick } from '../../support/fixture.js'
import { createWorld, entryOutcomeOf, okValue, type IntegrationWorld } from './support/api.js'
import { PROJECT_DIR, TITLE, WORKSPACE_ID, pathExists, seedSession, type SessionSpec } from './support/world.js'

const worlds: IntegrationWorld[] = []
afterEach(async () => {
  for (const world of worlds.splice(0).reverse()) await world.cleanup()
})

/** 用例可变的宿主事实：归档集、活体集、语料。 */
interface ArchiveFacts {
  readonly archived: Set<string>
  readonly live: Set<string>
  readonly corpus: SessionIdentity[]
}

function factsOf(specs: readonly SessionSpec[]): ArchiveFacts {
  return {
    archived: new Set(specs.filter((spec) => spec.archived === true).map((spec) => spec.sessionId)),
    live: new Set(specs.filter((spec) => spec.live === true).map((spec) => spec.sessionId)),
    corpus: specs.map((spec) => ({
      sessionId: spec.sessionId,
      projectDir: spec.projectDir ?? PROJECT_DIR,
      subagent: false,
      createdAt: spec.createdAt ?? 1,
    })),
  }
}

function sessionA(over: Partial<SessionSpec> = {}): SessionSpec {
  return { sessionId: 'session-a', projectDir: PROJECT_DIR, workspaceId: WORKSPACE_ID, ...over }
}

/**
 * 归档档的世界：宿主事实按集合动态作答（用例在删除与恢复之间可以改归档集，模拟宿主的真实变化）。
 * `archivedIds` / `listSessions` 在 fake 里是静态读数，这里用 mockImplementation 接到可变集合上。
 */
async function archiveWorld(facts: ArchiveFacts): Promise<IntegrationWorld> {
  const projectDirs = new Map(facts.corpus.map((row) => [row.sessionId, row.projectDir]))
  const host: FakeHostOptions = {
    projectDirOf: (sessionId) => projectDirs.get(sessionId),
    workspaceOf: () => WORKSPACE_ID,
    live: (sessionId) => facts.live.has(sessionId),
    archived: (sessionId) => facts.archived.has(sessionId),
    title: TITLE,
  }
  const w = await createWorld({ host })
  worlds.push(w)
  w.host.archivedSessionIds.mockImplementation(async () => [...facts.archived])
  w.host.listSessions.mockImplementation(async () => ({ available: true, value: facts.corpus }))
  w.host.unarchive.mockImplementation(async (sessionId: string) => {
    facts.archived.delete(sessionId)
  })
  w.host.archive.mockImplementation(async (sessionId: string) => {
    facts.archived.add(sessionId)
  })
  return w
}

async function archiveRows(w: IntegrationWorld): Promise<readonly { sessionId: string }[]> {
  const archive = okValue(await w.request(ROUTES.archiveList.path)) as ArchiveListWire
  if (!archive.available) throw new Error('期望归档清单可用')
  return archive.rows
}

describe('集成 · 归档与回收站两套状态隔离（真盘）', () => {
  it('归档会话不在回收站清单里；回收站条目不在归档清单里', async () => {
    const specs = [sessionA({ sessionId: 'session-s', archived: true }), sessionA({ sessionId: 'session-t' })]
    const w = await archiveWorld(factsOf(specs))
    for (const spec of specs) await seedSession(w.home, spec)

    await w.apply('delete', ['session-t'])
    expect((await w.list()).map((row) => row.sessionId)).toEqual(['session-t'])
    expect((await archiveRows(w)).map((row) => row.sessionId)).toEqual(['session-s'])
  })

  it('移入回收站不碰归档：wasArchived 记事实，unarchive 一次都不调', async () => {
    const facts = factsOf([sessionA({ sessionId: 'session-s', archived: true })])
    const w = await archiveWorld(facts)
    await seedSession(w.home, sessionA({ sessionId: 'session-s', archived: true }))

    const entry = entryOutcomeOf(pick(await w.apply('delete', ['session-s']), 0))
    expect(entry.wasArchived).toBe(true)
    expect(w.host.unarchive).not.toHaveBeenCalled()
    expect(facts.archived.has('session-s')).toBe(true)
    expect(pick(await w.list(), 0).wasArchived).toBe(true)
    expect((await archiveRows(w)).map((row) => row.sessionId)).toEqual(['session-s'])
  })

  it('unarchive 是显式动作：只碰归档集，不动清册与目录', async () => {
    const facts = factsOf([sessionA({ sessionId: 'session-s', archived: true })])
    const w = await archiveWorld(facts)
    const dir = await seedSession(w.home, sessionA({ sessionId: 'session-s', archived: true }))

    const outcomes = await w.apply('unarchive', ['session-s'])
    expect(outcomes).toEqual([{ id: 'session-s', action: 'unarchive', ok: true, value: 1 }])
    expect(w.host.unarchive).toHaveBeenCalledWith('session-s')
    expect(facts.archived.has('session-s')).toBe(false)
    expect(await archiveRows(w)).toEqual([])
    expect(await w.manifest.list()).toEqual([])
    expect(await pathExists(dir)).toBe(true)
  })

  it('回收站里的归档条目再解除归档：显式动作照常生效，清册行与目录原样', async () => {
    const facts = factsOf([sessionA({ sessionId: 'session-s', archived: true })])
    const w = await archiveWorld(facts)
    await seedSession(w.home, sessionA({ sessionId: 'session-s', archived: true }))
    const entry = entryOutcomeOf(pick(await w.apply('delete', ['session-s']), 0))

    await w.apply('unarchive', ['session-s'])
    expect(w.host.unarchive).toHaveBeenCalledWith('session-s')
    expect((await w.manifest.list()).map((row) => row.id)).toEqual([entry.id])
    expect(await pathExists(trashDirOf(entry.id, w.home))).toBe(true)
    expect((await w.list()).map((row) => row.id)).toEqual([entry.id])
  })

  it('归档清单在语料缺席时显式回 {available:false}，不是空清单', async () => {
    const w = await archiveWorld(factsOf([]))
    w.host.listSessions.mockImplementation(async () => ({ available: false as const }))
    const archive = okValue(await w.request(ROUTES.archiveList.path)) as ArchiveListWire
    expect(archive).toEqual({ available: false })
  })
})

describe('集成 · 在场与恢复的归档语义（真盘）', () => {
  it('移入回收站摘活体：可见会话补 removed 通告，归档会话不发（它不在客户端侧栏）', async () => {
    const specs = [sessionA({ sessionId: 'session-s', archived: true }), sessionA({ sessionId: 'session-t' })]
    const w = await archiveWorld(factsOf(specs))
    for (const spec of specs) await seedSession(w.home, spec)

    await w.apply('delete', ['session-s', 'session-t'])
    expect(w.host.evictLive).toHaveBeenCalledWith('session-s')
    expect(w.host.evictLive).toHaveBeenCalledWith('session-t')
    expect(w.host.announceRemoved).not.toHaveBeenCalledWith('session-s')
    expect(w.host.announceRemoved).toHaveBeenCalledWith('session-t')
  })

  it('恢复 wasArchived:true 的条目：目录回原处、挂回账本，但不替用户取消归档', async () => {
    const facts = factsOf([sessionA({ sessionId: 'session-s', archived: true })])
    const w = await archiveWorld(facts)
    const dir = await seedSession(w.home, sessionA({ sessionId: 'session-s', archived: true }))
    const entry = entryOutcomeOf(pick(await w.apply('delete', ['session-s']), 0))
    w.host.unarchive.mockClear()

    await w.apply('restore', [entry.id])
    expect(w.host.unarchive).not.toHaveBeenCalled()
    expect(facts.archived.has('session-s')).toBe(true)
    expect(await pathExists(dir)).toBe(true)
    expect(w.host.attach).toHaveBeenCalledWith('session-s', WORKSPACE_ID)
    expect(w.host.announceRestored).toHaveBeenCalledWith(['session-s'])
    expect((await archiveRows(w)).map((row) => row.sessionId)).toEqual(['session-s'])
  })

  it('旧条目迁移：wasArchived:false 而当前已归档 ⇒ 恢复时取消归档（其余情况不动归档）', async () => {
    const facts = factsOf([sessionA({ sessionId: 'session-s' })])
    const w = await archiveWorld(facts)
    const dir = await seedSession(w.home, sessionA({ sessionId: 'session-s' }))

    const entry = entryOutcomeOf(pick(await w.apply('delete', ['session-s']), 0))
    expect(entry.wasArchived).toBe(false)
    // 删除之后宿主那一侧把它归档了：这正是「旧条目」的迁移窗口。
    facts.archived.add('session-s')
    w.host.unarchive.mockClear()

    await w.apply('restore', [entry.id])
    expect(w.host.unarchive).toHaveBeenCalledTimes(1)
    expect(w.host.unarchive).toHaveBeenCalledWith('session-s')
    expect(facts.archived.has('session-s')).toBe(false)
    expect(await pathExists(dir)).toBe(true)
  })

  it('恢复预检失败：原项目目录不在 ⇒ project-missing，回收站条目与清册原样', async () => {
    const facts = factsOf([sessionA({ sessionId: 'session-s' })])
    const w = await archiveWorld(facts)
    await seedSession(w.home, sessionA({ sessionId: 'session-s' }))
    const entry = entryOutcomeOf(pick(await w.apply('delete', ['session-s']), 0))
    // 真删项目目录：恢复预检必须响亮失败，不许把会话搬到别处。
    await rm(join(w.home, 'sessions', PROJECT_DIR), { recursive: true, force: true })

    const [outcome] = await w.apply('restore', [entry.id])
    expect(outcome?.ok).toBe(false)
    if (outcome === undefined || outcome.ok) throw new Error('期望逐条失败回执')
    expect(outcome.error.code).toBe('sessiondelete/project-missing')
    expect(await pathExists(trashDirOf(entry.id, w.home))).toBe(true)
    expect((await w.manifest.list()).map((row) => row.id)).toEqual([entry.id])
  })

  it('归档清单行口径：项目目录来自语料、标题来自日志、子会话标记原样', async () => {
    const w = await archiveWorld(factsOf([sessionA({ sessionId: 'session-s', archived: true })]))
    await seedSession(w.home, sessionA({ sessionId: 'session-s', archived: true }))

    const archive = okValue(await w.request(ROUTES.archiveList.path)) as ArchiveListWire
    if (!archive.available) throw new Error('期望归档清单可用')
    const row = pick(archive.rows, 0)
    expect(row.sessionId).toBe('session-s')
    expect(row.projectDir).toBe(PROJECT_DIR)
    expect(row.title).toBe(TITLE)
    expect(row.subagent).toBe(false)
    expect(row.sizeBytes).toBeUndefined()
  })
})
