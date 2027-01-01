import { expect, it } from 'vitest'
import { join } from 'node:path'
import { rename } from 'node:fs/promises'
import { trashDirOf } from '../../../../src/server/services/trash/entry.js'
import { createFsPort } from '../../../../src/server/adapters/ports/fs-port.js'
import type { SessionIdentity } from '../../../../src/server/adapters/ports/host-port.js'
import { ROUTES } from '../../../../src/shared/routes.js'
import type { ReleasePreviewWire } from '../../../../src/shared/wire.js'
import { createWorld, okValue, purgeBody, purgeOutcomeOf, type IntegrationWorld } from '../support/api.js'
import { pick } from '../../../support/fixture.js'
import { PROJECT_DIR, pathExists, seedSession, seedTrashDir } from '../support/world.js'

const parent = { sessionId: 'session-parent', projectDir: PROJECT_DIR }
const child = { sessionId: 'session-kid', projectDir: PROJECT_DIR }

it('盘上孩子被占用时保留整组入口，独立组成功，解除占用后能按新清单重试', async ({ onTestFinished }) => {
  const fs = createFsPort()
  let blocked = ''
  const w = await createWorld({
    host: { members: { [parent.sessionId]: [child] }, corpus: [], workspaceOf: () => undefined },
    fs: {
      ...fs,
      async removeDir(dir, scope) {
        if (dir === blocked) throw new Error('EBUSY')
        return fs.removeDir(dir, scope)
      },
    },
  })
  onTestFinished(() => w.cleanup())
  const root = await seedTrashDir(w.home, parent, 2000)
  const other = await seedTrashDir(w.home, { ...parent, sessionId: 'session-other' }, 1000)
  blocked = await seedSession(w.home, child)
  expect(await w.apply('purge', [root.entryId, other.entryId])).toMatchObject([{ ok: false }, { ok: true }])
  expect(await w.list()).toMatchObject([{ id: root.entryId }])
  expect(await pathExists(blocked)).toBe(true)
  blocked = ''
  expect(await w.apply('purge', [root.entryId])).toMatchObject([{ ok: true, value: { removed: 2 } }])
  expect(await w.list()).toEqual([])
})

it('同一毫秒撤销再移入，旧撤销和旧删除确认均不能作用于同名、同大小的新条目', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { projectDirOf: PROJECT_DIR, corpus: [] } })
  onTestFinished(() => w.cleanup())
  await seedSession(w.home, parent)
  const moved = pick(await w.apply('delete', [parent.sessionId]), 0)
  if (!moved.ok || moved.action !== 'delete' || !moved.value) throw new Error('预期移入成功')
  const row = pick(await w.list(), 0)
  const undo = { action: 'restore', ids: [row.id], undoRevisions: [moved.value.undoRevision] }
  const restore = async () => okValue(await w.request(ROUTES.apply.path, { method: 'POST', body: undo }))
  expect(await restore()).toMatchObject([{ ok: true }])
  await w.apply('delete', [parent.sessionId])
  const current = pick(await w.list(), 0)
  expect(await restore()).toMatchObject([{ ok: false }])
  const preview = okValue(await w.request(ROUTES.releasePreview.path, { method: 'POST', body: { ids: [row.id] } }))
  expect(preview).toMatchObject({ groups: [{ id: current.id, purgeRevision: current.purgeRevision }] })
  const response = await w.request(ROUTES.apply.path, {
    method: 'POST',
    body: { action: 'purge', ids: [row.id], purgeRevisions: [row.purgeRevision] },
  })
  expect(okValue(response)).toMatchObject([{ ok: false }])
  expect(current.purgeRevision).not.toBe(row.purgeRevision)
  expect(await pathExists(trashDirOf(current.id, w.home))).toBe(true)
  expect(await w.apply('purge', [current.id])).toMatchObject([{ ok: true }])
})

it('单组目录身份读取失败只阻断该组的永久删除，不影响正常组', async ({ onTestFinished }) => {
  const fs = createFsPort()
  let unreadable = ''
  const w = await createWorld({
    host: { corpus: [] },
    fs: {
      ...fs,
      async dirIdentity(dir) {
        if (dir === unreadable) throw Object.assign(new Error('unavailable'), { code: 'EIO' })
        return fs.dirIdentity(dir)
      },
    },
  })
  onTestFinished(() => w.cleanup())
  const bad = await seedTrashDir(w.home, parent, 2000)
  const good = await seedTrashDir(w.home, { sessionId: 'session-other' }, 1000)
  const before = await w.list()
  unreadable = bad.dir
  const { rows, revision } = await w.listing()
  expect(revision).toBeNull()
  expect(rows).toMatchObject([{ id: bad.entryId, purgeRevision: null }, pick(before, 1)])
  expect(await w.apply('purge', [good.entryId])).toMatchObject([{ ok: true }])
  expect(await pathExists(bad.dir)).toBe(true)
  unreadable = ''
  expect(pick(await w.list(), 0).purgeRevision).toBe(pick(before, 0).purgeRevision)
})

it('确认后出现新的盘上后代，只阻止变化的组，独立组照常删除', async ({ onTestFinished }) => {
  const members: Record<string, (typeof child)[]> = { [parent.sessionId]: [] }
  const w = await createWorld({ host: { members, corpus: [] } })
  onTestFinished(() => w.cleanup())
  const kept = await seedTrashDir(w.home, parent, 2000)
  const other = await seedTrashDir(w.home, { sessionId: 'session-other' }, 1000)
  const rows = await w.list()
  const ids = rows.map((row) => row.id)
  const purgeRevisions = rows.map((row) => row.purgeRevision)
  w.clock.advance(60_000)
  const kid = await seedSession(w.home, child)
  members[parent.sessionId] = [child]
  const response = await w.request(ROUTES.apply.path, {
    method: 'POST',
    body: { action: 'purge', ids, purgeRevisions },
  })
  expect(okValue(response)).toMatchObject([
    { id: kept.entryId, ok: false },
    { id: other.entryId, ok: true },
  ])
  expect(await pathExists(kept.dir)).toBe(true)
  expect(await pathExists(kid)).toBe(true)
  expect(await pathExists(other.dir)).toBe(false)
  expect(w.host.unarchive).not.toHaveBeenCalledWith(parent.sessionId)
})

it.for(['purge', 'empty'] as const)(
  '扫描附件期间，原本要跟删的后代脱离父会话，%s 不触碰这组',
  async (action, { onTestFinished }) => {
    const members = { [parent.sessionId]: [child] }
    const fs = createFsPort()
    let moved = false
    const w = await createWorld({
      host: { members, corpus: [], workspaceOf: () => undefined },
      fs: {
        ...fs,
        async readFile(file) {
          if (file.includes(child.sessionId)) {
            moved = true
            members[parent.sessionId] = []
          }
          return fs.readFile(file)
        },
      },
    })
    onTestFinished(() => w.cleanup())
    const root = await seedTrashDir(w.home, parent, 1000)
    const kept = await seedSession(w.home, child)
    const { rows, revision } = await w.listing()
    const body = action === 'purge' ? purgeBody(rows, [root.entryId]) : { revision }
    const response = await w.request(action === 'purge' ? ROUTES.apply.path : ROUTES.empty.path, {
      method: 'POST',
      body,
    })
    expect(moved).toBe(true)
    expect(await pathExists(kept)).toBe(true)
    expect(await pathExists(root.dir)).toBe(true)
    expect(w.host.unarchive).not.toHaveBeenCalled()
    if (action === 'purge') expect(okValue(response)).toMatchObject([{ ok: false }])
    else expect(response.body.ok).toBe(false)
  },
)

it('多组复核合并宿主查询，摘账时失去后代的组单独停止', async ({ onTestFinished }) => {
  const parents = Array.from({ length: 32 }, (_, i) => ({ ...parent, sessionId: `session-p-${i}` }))
  const members = Object.fromEntries(
    parents.map(({ sessionId }, i) => [sessionId, [{ ...child, sessionId: `session-c-${i}` }]]),
  )
  const w = await createWorld({ host: { members, corpus: [], workspaceOf: () => 'ws' } })
  onTestFinished(() => w.cleanup())
  const groups = await Promise.all(
    parents.map(async (root) => ({
      parent: await seedTrashDir(w.home, root, 1000),
      kid: await seedSession(w.home, pick(members[root.sessionId] ?? [], 0)),
    })),
  )
  w.host.detach.mockImplementation(async (id) => {
    if (id === 'session-c-0') members['session-p-0'] = []
  })
  const results = await w.apply(
    'purge',
    groups.map((group) => group.parent.entryId),
  )
  expect(pick(results, 0).ok).toBe(false)
  const kept = pick(groups, 0)
  expect(await pathExists(kept.parent.dir)).toBe(true)
  expect(await pathExists(kept.kid)).toBe(true)
  expect(results.slice(1).every((row) => row.ok && purgeOutcomeOf(row).removed === 2)).toBe(true)
  const reads = w.host.subagentMembersOf.mock.calls.length + w.host.batchSessionSnapshot.mock.calls.length
  expect(reads).toBeLessThan(groups.length)
})

it('对账发现父条目已移出，旧请求不能借父 id 删除留在回收站的孩子', async ({ onTestFinished }) => {
  const w = await createWorld({
    host: { projectDirOf: PROJECT_DIR, members: { [parent.sessionId]: [child] }, corpus: [] },
  })
  onTestFinished(() => w.cleanup())
  const dir = await seedSession(w.home, parent)
  await seedSession(w.home, child)
  await w.apply('delete', [parent.sessionId])
  const row = pick(await w.list(), 0)
  expect(row.subagentCount).toBe(1)
  await rename(trashDirOf(row.id, w.home), dir)
  const result = await w.request(ROUTES.apply.path, {
    method: 'POST',
    body: { action: 'purge', ids: [row.id], purgeRevisions: [row.purgeRevision] },
  })
  expect(okValue(result)).toMatchObject([{ ok: false, error: { code: 'sessiondelete/trash-empty' } }])
  expect(await w.list()).toMatchObject([{ sessionId: child.sessionId }])
})

it.for(['trash', 'descendant'])(
  '确认后的同名目录被另一份替换，必须重新确认（%s）',
  async (target, { onTestFinished }) => {
    const w = await createWorld({ host: { members: { [parent.sessionId]: [child] }, corpus: [] } })
    onTestFinished(() => w.cleanup())
    const root = await seedTrashDir(w.home, parent, 1000)
    const kid = await seedSession(w.home, child)
    const rows = await w.list()
    await rename(target === 'trash' ? root.dir : kid, join(w.home, 'previous'))
    if (target === 'trash') await seedTrashDir(w.home, parent, 1000)
    else await seedSession(w.home, child)
    const response = await w.request(ROUTES.apply.path, { method: 'POST', body: purgeBody(rows, [root.entryId]) })
    expect(okValue(response)).toMatchObject([{ ok: false, error: { code: 'sessiondelete/not-found' } }])
    expect(await pathExists(root.dir)).toBe(true)
    expect(await pathExists(kid)).toBe(true)
    expect(w.host.unarchive).not.toHaveBeenCalled()
    expect(await w.empty()).toMatchObject({ removed: 2 })
  },
)

it('清空扫描附件期间父目录被移走，仍在原处的子会话不能被删', async ({ onTestFinished }) => {
  const fs = createFsPort()
  let relocating: string | undefined
  const w: IntegrationWorld = await createWorld({
    host: { members: { [parent.sessionId]: [child] }, corpus: [] },
    fs: {
      ...fs,
      async readFile(path) {
        const data = await fs.readFile(path)
        if (relocating && path.startsWith(relocating)) {
          await rename(relocating, join(w.home, 'restored'))
          relocating = undefined
        }
        return data
      },
    },
  })
  onTestFinished(() => w.cleanup())
  const root = await seedTrashDir(w.home, parent, 1000)
  const kid = await seedSession(w.home, child)
  const { revision } = await w.listing()
  relocating = root.dir
  const response = await w.request(ROUTES.empty.path, { method: 'POST', body: { revision } })
  expect(relocating).toBeUndefined()
  expect(response.body.ok).toBe(false)
  expect(w.host.unarchive).not.toHaveBeenCalled()
  expect(w.host.detach).not.toHaveBeenCalled()
  expect(await pathExists(kid)).toBe(true)
})

it('清空按确认时的全表执行，后加的条目或后代均需重新确认', async ({ onTestFinished }) => {
  const members: Record<string, (typeof child)[]> = { [parent.sessionId]: [] }
  const w = await createWorld({ host: { members, corpus: [] } })
  onTestFinished(() => w.cleanup())
  const kept = await seedTrashDir(w.home, parent, 1000)
  const empty = (revision: string | null) => w.request(ROUTES.empty.path, { method: 'POST', body: { revision } })
  const original = (await w.listing()).revision
  const other = await seedTrashDir(w.home, { sessionId: 'session-new' }, 2000)
  expect((await empty(original)).body.ok).toBe(false)
  const next = (await w.listing()).revision
  const kid = await seedSession(w.home, child)
  members[parent.sessionId] = [child]
  expect((await empty(next)).body.ok).toBe(false)
  for (const dir of [kept.dir, other.dir, kid]) expect(await pathExists(dir)).toBe(true)
  expect(w.host.unarchive).not.toHaveBeenCalled()
  expect(okValue(await empty((await w.listing()).revision))).toMatchObject({ removed: 3 })
})

it('清空已删除一项时，后续同名重建的目录不受旧确认或归档回滚影响', async ({ onTestFinished }) => {
  const fs = createFsPort()
  const w: IntegrationWorld = await createWorld({
    host: { corpus: [] },
    fs: {
      ...fs,
      async removeDir(dir, scope) {
        await fs.removeDir(dir, scope)
        if (kept) return
        const next = entries.find((entry) => entry.dir !== dir)
        if (!next) throw new Error('缺少后续条目')
        kept = next.dir
        await rename(next.dir, join(w.home, 'previous'))
        await seedTrashDir(w.home, next.session, next.time)
      },
    },
  })
  onTestFinished(() => w.cleanup())
  w.host.isArchived.mockResolvedValue(true)
  let kept: string | undefined
  const entries = await Promise.all(
    [parent, child].map(async (session, index) => {
      const time = (index + 1) * 1000
      const { dir } = await seedTrashDir(w.home, session, time)
      return { session, time, dir }
    }),
  )
  const { rows, revision } = await w.listing()
  const response = await w.request(ROUTES.empty.path, { method: 'POST', body: { revision } })
  expect(response.body).toMatchObject({
    ok: false,
    error: { code: 'sessiondelete/not-found', details: { removed: 1, freedBytes: pick(rows, 0).sizeBytes } },
  })
  expect(kept && (await pathExists(kept))).toBe(true)
  expect(await w.list()).toHaveLength(1)
  expect(w.host.archive).not.toHaveBeenCalled()
})

it('确认条件缺失、不齐、冲突或与动作不符时在写前拒绝', async ({ onTestFinished }) => {
  const w = await createWorld()
  onTestFinished(() => w.cleanup())
  const item = await seedTrashDir(w.home, parent, 1000)
  const version = pick(await w.list(), 0).purgeRevision
  const ids = [item.entryId, item.entryId]
  for (const body of [
    { action: 'purge', ids: [item.entryId] },
    { action: 'purge', ids, purgeRevisions: [version] },
    { action: 'purge', ids, purgeRevisions: ['x'.repeat(43), version] },
    { action: 'restore', ids: [item.entryId], filterGuard: { extraIds: [], ownedIds: [] } },
  ])
    expect((await w.request(ROUTES.apply.path, { method: 'POST', body })).status).toBe(400)
  expect((await w.request(ROUTES.empty.path, { method: 'POST', body: {} })).status).toBe(400)
  expect(await pathExists(item.dir)).toBe(true)
})

it.for([false, true])(
  '同一会话两份条目共用一个后代，只删和计量一次，首组在后代成功后失败仍保留部分读数（失败 %s）',
  async (failFirst, { onTestFinished }) => {
    const fs = createFsPort()
    let blocked: string | undefined
    const w = await createWorld({
      host: { members: { [parent.sessionId]: [child] }, corpus: [], workspaceOf: () => undefined },
      fs: {
        ...fs,
        async removeDir(dir, scope) {
          if (dir === blocked) throw new Error('busy')
          return fs.removeDir(dir, scope)
        },
      },
    })
    onTestFinished(() => w.cleanup())
    const first = await seedTrashDir(w.home, parent, 2000)
    const second = await seedTrashDir(w.home, parent, 1000)
    const kid = await seedSession(w.home, child)
    const ids = (await w.list()).map((row) => row.id)
    const preview = okValue(
      await w.request(ROUTES.releasePreview.path, { method: 'POST', body: { ids } }),
    ) as ReleasePreviewWire
    if (failFirst) blocked = first.dir
    const rows = await w.apply('purge', ids)
    expect(rows).toMatchObject([{ ok: !failFirst }, { ok: true }])
    const stats = rows.map((row) => {
      if (row.ok) return purgeOutcomeOf(row)
      const { removed, freedBytes } = row.error.details ?? {}
      if (typeof removed !== 'number' || typeof freedBytes !== 'number') throw new Error('缺少部分读数')
      return { removed, freedBytes }
    })
    expect(stats.reduce((n, row) => n + row.removed, 0)).toBe(failFirst ? 2 : 3)
    const keptBytes = failFirst ? await fs.sizeOfDir(first.dir) : 0
    expect(stats.reduce((n, row) => n + row.freedBytes, keptBytes)).toBe(
      preview.groups.reduce((n, g) => n + g.bytes, 0),
    )
    expect(await pathExists(first.dir)).toBe(failFirst)
    expect(await pathExists(second.dir)).toBe(false)
    expect(await pathExists(kid)).toBe(false)
    expect(w.host.evictLive.mock.calls.filter(([id]) => id === child.sessionId)).toHaveLength(1)
  },
)

it.for(['新增后代', '移入回收站', '父关联改变', '原位换目录'])(
  '检查后%s，旧孤儿报告不能删除变化的组',
  async (change, { onTestFinished }) => {
    const root = { ...child, subagent: true, parentSessionId: parent.sessionId }
    const corpus: SessionIdentity[] = [root]
    const w = await createWorld({ host: { corpus, workspaceOf: () => undefined } })
    onTestFinished(() => w.cleanup())
    const kept = await seedSession(w.home, root)
    const report = await w.orphans()
    expect(report.totalSessions).toBe(1)
    if (change === '新增后代') {
      const nested = { ...root, sessionId: 'session-added', parentSessionId: root.sessionId }
      await seedSession(w.home, nested)
      corpus.push(nested)
    } else if (change === '移入回收站') await seedTrashDir(w.home, root, 1000)
    else if (change === '父关联改变') corpus[0] = { ...root, parentSessionId: 'session-other' }
    else {
      await rename(kept, join(w.home, 'previous'))
      await seedSession(w.home, root)
    }
    expect(await w.cleanOrphans(report)).toMatchObject([{ ok: false, error: { code: 'sessiondelete/not-found' } }])
    expect(await pathExists(kept)).toBe(true)
    expect(w.host.unarchive).not.toHaveBeenCalled()
    const current = await w.orphans()
    if (change === '移入回收站') expect(current.totalSessions).toBe(0)
    else
      expect(await w.cleanOrphans(current)).toMatchObject([
        { ok: true, value: { removed: change === '新增后代' ? 2 : 1 } },
      ])
  },
)

it.for(['父会话回归', '恢复活动', '同名目录被替换'])(
  '孤儿摘账本时%s，保留目录并且只给原会话恢复工作区和归档',
  async (change, { onTestFinished }) => {
    const corpus: SessionIdentity[] = [{ ...child, subagent: true, parentSessionId: parent.sessionId }]
    const w = await createWorld({ host: { corpus, workspaceOf: () => 'ws-a' } })
    onTestFinished(() => w.cleanup())
    const kept = await seedSession(w.home, child)
    w.host.isArchived.mockResolvedValue(true)
    w.host.detach.mockImplementation(async () => {
      if (change === '父会话回归') {
        await seedSession(w.home, parent)
        corpus.push({ ...parent, subagent: false })
      } else if (change === '恢复活动') w.host.isLive.mockResolvedValue(true)
      else {
        await rename(kept, join(w.home, 'previous'))
        await seedSession(w.home, child)
      }
    })
    const code = change === '恢复活动' ? 'sessiondelete/live' : 'sessiondelete/not-found'
    expect(await w.cleanOrphans(await w.orphans())).toMatchObject([{ ok: false, error: { code } }])
    expect(await pathExists(kept)).toBe(true)
    if (change === '同名目录被替换') {
      expect(w.host.attach).not.toHaveBeenCalled()
      expect(w.host.archive).not.toHaveBeenCalled()
    } else {
      expect(w.host.attach).toHaveBeenCalledWith(child.sessionId, 'ws-a', 'if-unassigned')
      expect(w.host.archive).toHaveBeenCalledWith(child.sessionId)
    }
  },
)

it.for(['根改挂', '原目录重建'])('孤儿孩子已删除，%s时保留根并只结算已删目录', async (change, { onTestFinished }) => {
  const root = { ...child, subagent: true, parentSessionId: 'session-missing' }
  const nested = { ...root, sessionId: 'session-nested', parentSessionId: root.sessionId }
  const corpus: SessionIdentity[] = [root, nested, { ...parent, subagent: false }]
  const fs = createFsPort()
  const w = await createWorld({
    host: { corpus },
    fs: {
      ...fs,
      async removeDir(dir, scope) {
        await fs.removeDir(dir, scope)
        if (!dir.endsWith(nested.sessionId)) return
        if (change === '根改挂') corpus.splice(0, 2, { ...root, parentSessionId: parent.sessionId })
        else await seedSession(w.home, nested)
      },
    },
  })
  onTestFinished(() => w.cleanup())
  await seedSession(w.home, parent)
  const original = await seedSession(w.home, root)
  const kept = await seedSession(w.home, nested)
  expect(await w.cleanOrphans(await w.orphans())).toMatchObject([
    { ok: false, error: { code: 'sessiondelete/not-found', details: { removed: 1 } } },
  ])
  expect(await pathExists(original)).toBe(true)
  expect(await pathExists(kept)).toBe(change === '原目录重建')
})

it('等待清理时父会话已回归，后续组不复用先行组的孤儿判定', async ({ onTestFinished }) => {
  const other = { ...child, sessionId: 'session-first' }
  const corpus: SessionIdentity[] = [
    { ...other, subagent: true, parentSessionId: 'session-gone' },
    { ...child, subagent: true, parentSessionId: parent.sessionId },
  ]
  const fs = createFsPort()
  let release: () => void
  const firstRemoved = new Promise<void>((resolve) => {
    release = resolve
  })
  const w = await createWorld({
    host: { corpus, workspaceOf: () => undefined },
    fs: {
      ...fs,
      async removeDir(dir, scope) {
        await fs.removeDir(dir, scope)
        if (dir.includes(other.sessionId)) {
          corpus.push({ ...parent, subagent: false })
          release()
        }
      },
    },
  })
  onTestFinished(() => w.cleanup())
  w.host.isArchived.mockImplementation(async (id) => {
    if (id === child.sessionId) await firstRemoved
    return false
  })
  await seedSession(w.home, other)
  const kept = await seedSession(w.home, child)
  expect(await w.cleanOrphans(await w.orphans())).toMatchObject([{ ok: true }, { ok: false }])
  expect(await pathExists(kept)).toBe(true)
  expect(w.host.unarchive).not.toHaveBeenCalledWith(child.sessionId)
})

it('扫候选附件时父会话回来，跳过这组孤儿且不动归档，其余组仍能清理', async ({ onTestFinished }) => {
  const other = { sessionId: 'session-other', projectDir: PROJECT_DIR }
  const corpus: SessionIdentity[] = [
    { ...child, subagent: true, parentSessionId: parent.sessionId },
    { ...other, subagent: true, parentSessionId: 'session-gone' },
  ]
  const fs = createFsPort()
  let returned = false
  const w: IntegrationWorld = await createWorld({
    host: { corpus, workspaceOf: () => undefined },
    fs: {
      ...fs,
      async readFile(path) {
        if (!returned && path.includes(child.sessionId)) {
          returned = true
          await seedSession(w.home, parent)
          corpus.push({ ...parent, subagent: false })
        }
        return fs.readFile(path)
      },
    },
  })
  onTestFinished(() => w.cleanup())
  const kept = await seedSession(w.home, child)
  const removed = await seedSession(w.home, other)
  const report = await w.orphans()
  expect(report.totalSessions).toBe(2)
  expect(await w.cleanOrphans(report)).toMatchObject([
    { ok: false, error: { code: 'sessiondelete/not-found' } },
    { ok: true, value: { removed: 1 } },
  ])
  expect(returned).toBe(true)
  expect(await pathExists(kept)).toBe(true)
  expect(await pathExists(removed)).toBe(false)
  expect(w.host.unarchive).not.toHaveBeenCalledWith(child.sessionId)
})
