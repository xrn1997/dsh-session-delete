import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createFsPort } from '../../../../src/server/adapters/ports/fs-port.js'
import { createTrashLedger } from '../../../../src/server/services/trash/ledger.js'
import { ROUTES } from '../../../../src/shared/routes.js'
import { pick } from '../../../support/fixture.js'
import { createWorld, okValue } from '../support/api.js'
import {
  seedFile,
  zstdFrame,
  pathExists,
  seedSession,
  PROJECT_DIR,
  seedTrashDir,
  trashRootOfHome,
} from '../support/world.js'

it.for(['父条目', '回收站根'])('摘工作区时%s离线，保留盘上后代且不重建空站', async (target, { onTestFinished }) => {
  const child = { sessionId: 'session-kid', projectDir: PROJECT_DIR }
  const w = await createWorld({ host: { corpus: [], members: { parent: [child] }, workspaceOf: () => 'ws' } })
  onTestFinished(() => w.cleanup())
  const root = await seedTrashDir(w.home, { sessionId: 'parent' }, 1000)
  const kid = await seedSession(w.home, child)
  const path = target === '父条目' ? root.dir : trashRootOfHome(w.home)
  w.host.detach.mockImplementationOnce(() => rename(path, join(w.home, 'offline')))
  expect(await w.apply('purge', [root.entryId])).toMatchObject([{ ok: false }])
  expect(await pathExists(path)).toBe(false)
  expect(await pathExists(kid)).toBe(true)
  expect(w.host.attach).toHaveBeenCalledWith(child.sessionId, 'ws', 'if-unassigned')
  if (target === '回收站根') expect(await w.list()).toMatchObject([{ id: root.entryId }])
})

it('退归档时组根移出，保留同组在册孩子', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { corpus: [] } })
  onTestFinished(() => w.cleanup())
  const root = await seedTrashDir(w.home, { sessionId: 'session-parent' }, 1000)
  const kid = await seedTrashDir(w.home, { sessionId: 'session-kid' }, 2000)
  for (const entry of await w.ledger.list())
    if (entry.id === kid.entryId) await w.ledger.add({ ...entry, parentEntryId: root.entryId })
  w.host.unarchive.mockImplementationOnce(() => rename(root.dir, join(w.home, 'restored')))
  expect(await w.apply('purge', [root.entryId])).toMatchObject([{ ok: false }])
  expect(await pathExists(kid.dir)).toBe(true)
  expect(w.host.announceDeleted).not.toHaveBeenCalled()
})

it('同名清册副本的目录段与日志头不一致时，删除另一条保留归档、置顶与投影', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { corpus: [] } })
  onTestFinished(() => w.cleanup())
  const session = { sessionId: 'session-same' }
  const old = await seedTrashDir(w.home, session, 1000)
  const other = await seedTrashDir(w.home, session, 2000)
  const manual = other.dir.replace(/session-same$/, 'manual')
  await rename(other.dir, manual)
  expect((await w.list()).map((row) => row.sessionId)).toEqual([session.sessionId, session.sessionId])
  expect(await w.apply('purge', [old.entryId])).toMatchObject([{ ok: true }])
  expect(await pathExists(manual)).toBe(true)
  expect(w.host.unarchive).not.toHaveBeenCalled()
  expect(w.host.unpin).not.toHaveBeenCalled()
  expect(w.host.dropProjectionCache).not.toHaveBeenCalled()
  expect(w.host.announceDeleted).not.toHaveBeenCalled()
})

it('清单与单组预览都排除有另一条在册记录的宿主分支', async ({ onTestFinished }) => {
  const child = { sessionId: 'session-kid', projectDir: PROJECT_DIR }
  const grand = { sessionId: 'session-grand', projectDir: PROJECT_DIR }
  const w = await createWorld({ host: { corpus: [], members: { parent: [child, grand], [child.sessionId]: [grand] } } })
  onTestFinished(() => w.cleanup())
  const root = await seedTrashDir(w.home, { sessionId: 'parent' }, 2000)
  const old = await seedTrashDir(w.home, child, 1000)
  const kid = await seedSession(w.home, child)
  const leaf = await seedSession(w.home, grand)
  const row = pick(await w.list(), 0)
  const preview = await w.request(ROUTES.releasePreview.path, { method: 'POST', body: { ids: [root.entryId] } })
  expect(okValue(preview)).toMatchObject({ groups: [{ id: row.id, purgeRevision: row.purgeRevision }] })
  expect(await w.apply('purge', [root.entryId])).toMatchObject([{ ok: true, value: { removed: 1 } }])
  for (const path of [kid, leaf, old.dir]) expect(await pathExists(path)).toBe(true)
})

it('项目目录读错时保留回收站行和恢复能力，无法判定后代的组禁止彻底删除', async ({ onTestFinished }) => {
  const fs = createFsPort()
  const child = { sessionId: 'session-kid', projectDir: PROJECT_DIR }
  const w = await createWorld({
    host: { corpus: [], members: { parent: [child] } },
    fs: {
      ...fs,
      async listDirs(dir) {
        if (dir.endsWith('/sessions/denied')) throw Object.assign(new Error('denied'), { code: 'EACCES' })
        return fs.listDirs(dir)
      },
    },
  })
  onTestFinished(() => w.cleanup())
  await mkdir(join(w.home, 'sessions', 'denied'), { recursive: true })
  const root = await seedTrashDir(w.home, { sessionId: 'parent' }, 2000)
  const single = await seedTrashDir(w.home, { sessionId: 'single' }, 1000)
  const { rows, revision } = await w.listing()
  expect(revision).toBeNull()
  expect(rows).toMatchObject([{ id: root.entryId, purgeRevision: null }, { id: single.entryId }])
  expect(pick(rows, 1).purgeRevision).toBeTypeOf('string')
  await mkdir(join(w.home, 'sessions', pick(rows, 0).projectDir), { recursive: true })
  expect(await w.apply('restore', [root.entryId])).toMatchObject([{ ok: true }])
})

it('改名后清理失败不报释放，重启对账只重试原件，保留冒名目录', async ({ onTestFinished }) => {
  let residue = ''
  const fs = createFsPort(async (dir) => {
    residue = dir
    throw new Error('EBUSY')
  })
  const w = await createWorld({ fs, host: { corpus: [] } })
  onTestFinished(() => w.cleanup())
  const row = await seedTrashDir(w.home, { sessionId: 'session-test' }, 1000)
  expect(await w.apply('purge', [row.entryId])).toMatchObject([
    { ok: false, error: { details: { removed: 1, freedBytes: 0, failedSessionId: 'session-test' } } },
  ])
  expect(await pathExists(row.dir)).toBe(false)
  expect(await pathExists(residue)).toBe(true)
  expect(w.host.unpin).toHaveBeenCalledWith('session-test')
  const root = trashRootOfHome(w.home)
  const parked = join(w.home, 'parked')
  await rename(residue, parked)
  await mkdir(residue)
  const fake = join(root, '.dsd-purge-v1-foreign')
  await mkdir(fake)
  const ledger = createTrashLedger(w.manifest, createFsPort(), w.home)
  expect(await ledger.list()).toEqual([])
  expect(await pathExists(residue)).toBe(true)
  await rm(residue, { recursive: true })
  await rename(parked, residue)
  expect(await ledger.list()).toEqual([])
  expect(await readdir(root)).toEqual(['.dsd-purge-v1-foreign'])
})

it('一名盘上成员拿不到官方写锁时放回先前的锁，整组零写，重试后释放全部锁', async ({ onTestFinished }) => {
  const root = { sessionId: 'session-root', projectDir: PROJECT_DIR }
  const members = ['session-first', 'session-busy'].map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR }))
  const w = await createWorld({ host: { members: { [root.sessionId]: members }, corpus: [] } })
  onTestFinished(() => w.cleanup())
  const item = await seedTrashDir(w.home, root, 1000)
  for (const member of members) await seedSession(w.home, member)
  const held = new Set<string>()
  let busy = true
  w.host.reserveDeletion = vi.fn(async (id: string) => {
    if (held.has(id) || (busy && id === 'session-busy')) throw new Error('SessionAlreadyOwnedError')
    held.add(id)
    return {
      release: async () => {
        held.delete(id)
      },
    }
  })
  expect(await w.apply('purge', [item.entryId])).toMatchObject([{ ok: false }])
  expect(held.size).toBe(0)
  expect(w.host.unarchive).not.toHaveBeenCalled()
  expect(w.host.detach).not.toHaveBeenCalled()
  expect(await pathExists(item.dir)).toBe(true)
  busy = false
  expect(await w.apply('purge', [item.entryId])).toMatchObject([{ ok: true, value: { removed: 3 } }])
  expect(held.size).toBe(0)
  expect(w.host.reserveDeletion.mock.calls.map(([id]) => id)).toEqual(members.concat(members).map((m) => m.sessionId))
})

it('只给确实消失的成员发送永久删除事件，仍有同名条目或刚重建的宿主目录保留状态', async ({ onTestFinished }) => {
  const fs = createFsPort()
  const w = await createWorld({
    host: { corpus: [] },
    fs: {
      ...fs,
      async removeDir(dir, scope) {
        await fs.removeDir(dir, scope)
        if (dir.endsWith('session-return'))
          await seedSession(scope.home, { sessionId: 'session-return', projectDir: 'new-project' })
      },
    },
  })
  onTestFinished(() => w.cleanup())
  const old = await seedTrashDir(w.home, { sessionId: 'session-dup' }, 1000)
  const keep = await seedTrashDir(w.home, { sessionId: 'session-dup' }, 2000)
  const fresh = await seedTrashDir(w.home, { sessionId: 'session-return' }, 3000)
  const gone = await seedTrashDir(w.home, { sessionId: 'session-gone' }, 4000)
  const rows = await w.apply('purge', [old.entryId, fresh.entryId, gone.entryId])
  expect(rows.every((row) => row.ok)).toBe(true)
  expect(await pathExists(keep.dir)).toBe(true)
  expect(w.host.unarchive).not.toHaveBeenCalledWith('session-dup')
  expect(w.host.evictLive.mock.calls).toEqual([['session-gone']])
  expect(w.host.unpin.mock.calls).toEqual([['session-gone']])
  expect(w.host.dropProjectionCache.mock.calls.flat(2)).toEqual(['session-gone', 'gone'])
  expect(w.host.announceDeleted.mock.calls.flat(2)).toEqual(['session-gone'])
})

it('清册将多代子会话都挂在组根时仍先删孙辈，孙辈失败时两级父目录均可重试', async ({ onTestFinished }) => {
  const fs = createFsPort()
  let busy = true
  const w = await createWorld({
    host: { corpus: [] },
    fs: {
      ...fs,
      async removeDir(path, scope) {
        if (busy && path.endsWith('session-grand')) throw Error('EBUSY')
        await fs.removeDir(path, scope)
      },
    },
  })
  onTestFinished(() => w.cleanup())
  const root = await seedTrashDir(w.home, { sessionId: 'session-root' }, 1000)
  const kid = await seedTrashDir(w.home, { sessionId: 'session-kid' }, 2000)
  const grand = await seedTrashDir(w.home, { sessionId: 'session-grand' }, 3000)
  await seedFile(
    join(grand.dir, 'session.v4.jsonl.zstd'),
    zstdFrame([JSON.stringify({ type: 'session', id: 'session-grand', parentSession: 'session-kid', origin: 'side' })]),
  )
  for (const entry of await w.ledger.list())
    if (entry.id !== root.entryId) await w.ledger.add({ ...entry, parentEntryId: root.entryId })
  expect(await w.apply('purge', [root.entryId])).toMatchObject([{ ok: false }])
  expect(await pathExists(root.dir)).toBe(true)
  expect(await pathExists(kid.dir)).toBe(true)
  expect(w.host.announceDeleted).not.toHaveBeenCalled()
  busy = false
  expect(await w.apply('purge', [root.entryId])).toMatchObject([{ ok: true, value: { removed: 3 } }])
  expect(w.host.announceDeleted.mock.calls.flat(2)).toEqual(['session-grand', 'session-kid', 'session-root'])
})

it('删组根时已删孩子在别的项目重建，最终只为组根清理关联资源', async ({ onTestFinished }) => {
  const fs = createFsPort()
  const kid = { sessionId: 'session-kid', projectDir: PROJECT_DIR }
  const w = await createWorld({
    host: { members: { 'session-p': [kid] }, corpus: [] },
    fs: {
      ...fs,
      async removeDir(dir, scope) {
        await fs.removeDir(dir, scope)
        if (dir.endsWith('session-p')) await seedSession(scope.home, { ...kid, projectDir: 'another-project' })
      },
    },
  })
  onTestFinished(() => w.cleanup())
  const root = await seedTrashDir(w.home, { sessionId: 'session-p' }, 1000)
  await seedSession(w.home, kid)
  expect(await w.apply('purge', [root.entryId])).toMatchObject([{ ok: true, value: { removed: 2 } }])
  expect(w.host.unpin.mock.calls).toEqual([['session-p']])
  expect(w.host.dropProjectionCache.mock.calls.flat(2)).toEqual(['session-p', 'p'])
  expect(w.host.announceDeleted.mock.calls.flat(2)).toEqual(['session-p'])
})

it('移出回收站后进程中断，重启对账不把原路径新建的同 ID 会话当成中断恢复', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { projectDirOf: PROJECT_DIR, corpus: [] } })
  onTestFinished(() => w.cleanup())
  const session = { sessionId: 'session-reused', projectDir: PROJECT_DIR }
  await seedSession(w.home, session)
  expect(await w.apply('delete', [session.sessionId])).toMatchObject([{ ok: true }])
  const row = pick(await w.list(), 0)
  await rename(join(trashRootOfHome(w.home), row.id), join(w.home, 'removed'))
  const replacement = await seedSession(w.home, session)
  const recover = vi.fn(async () => {})
  const ledger = createTrashLedger(w.manifest, createFsPort(), w.home, { recover })
  expect(await ledger.list()).toEqual([])
  expect(recover).not.toHaveBeenCalled()
  expect(await pathExists(replacement)).toBe(true)
})

it('活动会话带子会话且回收站有同名旧条目时，单删与清空均保留活动分支且不被误拒', async ({ onTestFinished }) => {
  const active = { sessionId: 'session-active', projectDir: PROJECT_DIR }
  const activeKid = { sessionId: 'session-active-kid', projectDir: PROJECT_DIR }
  const dead = { sessionId: 'session-dead', projectDir: PROJECT_DIR }
  const deadKid = { sessionId: 'session-dead-kid', projectDir: PROJECT_DIR }
  const w = await createWorld({
    host: {
      corpus: [],
      members: { [active.sessionId]: [activeKid], [dead.sessionId]: [deadKid] },
    },
  })
  onTestFinished(() => w.cleanup())
  const oldActive = await seedTrashDir(w.home, active, 1000)
  const activeDir = await seedSession(w.home, active)
  const activeKidDir = await seedSession(w.home, activeKid)
  await seedTrashDir(w.home, dead, 2000)
  const deadKidDir = await seedSession(w.home, deadKid)
  const reserve = vi.fn(async () => ({ release: async () => {} }))
  w.host.reserveDeletion = reserve

  // 单删旧条目：不把活动父会话的子会话纳入删除计划，也不锁它。
  expect(await w.apply('purge', [oldActive.entryId])).toMatchObject([{ ok: true, value: { removed: 1 } }])
  expect(await pathExists(oldActive.dir)).toBe(false)
  expect(await pathExists(activeDir)).toBe(true)
  expect(await pathExists(activeKidDir)).toBe(true)
  expect(reserve).not.toHaveBeenCalled()

  // 再放回一条同名旧条目并执行清空：同批另一组含盘上后代时，清空不应跨组误报 purge-changed。
  const oldActiveAgain = await seedTrashDir(w.home, active, 3000)
  const emptied = await w.empty()
  expect(emptied).toMatchObject({ removed: 3 })
  expect(await pathExists(oldActiveAgain.dir)).toBe(false)
  expect(await pathExists(deadKidDir)).toBe(false)
  expect(await pathExists(activeDir)).toBe(true)
  expect(await pathExists(activeKidDir)).toBe(true)
  expect(w.host.announceDeleted.mock.calls.flat(2)).toEqual(['session-dead-kid', 'session-dead'])
})

it('sessions 下存在点目录与宿主删除残留目录时，永久删除与收尾不受干扰', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { corpus: [] } })
  onTestFinished(() => w.cleanup())
  await mkdir(join(w.home, 'sessions', '.dsh-go-lifecycle', 'session-gone'), { recursive: true })
  await mkdir(join(w.home, 'sessions', PROJECT_DIR, 'session-gone~deleting-0123456789ab'), { recursive: true })
  const row = await seedTrashDir(w.home, { sessionId: 'session-gone' }, 1000)
  expect(await w.apply('purge', [row.entryId])).toMatchObject([{ ok: true, value: { removed: 1 } }])
  expect(w.host.announceDeleted.mock.calls.flat(2)).toEqual(['session-gone'])
})

it('损坏的子会话日志头出现自环或互环时，仍先删全部孩子再删组根，不锁死彻底删除', async ({ onTestFinished }) => {
  const w = await createWorld({ host: { corpus: [] } })
  onTestFinished(() => w.cleanup())
  const root = await seedTrashDir(w.home, { sessionId: 'session-root' }, 1000)
  const kidA = await seedTrashDir(w.home, { sessionId: 'session-a' }, 2000)
  const kidB = await seedTrashDir(w.home, { sessionId: 'session-b' }, 3000)
  await seedFile(
    join(kidA.dir, 'session.v4.jsonl.zstd'),
    zstdFrame([JSON.stringify({ type: 'session', id: 'session-a', parentSession: 'session-b', origin: 'side' })]),
  )
  await seedFile(
    join(kidB.dir, 'session.v4.jsonl.zstd'),
    zstdFrame([JSON.stringify({ type: 'session', id: 'session-b', parentSession: 'session-a', origin: 'side' })]),
  )
  for (const entry of await w.ledger.list())
    if (entry.id !== root.entryId) await w.ledger.add({ ...entry, parentEntryId: root.entryId })
  expect(await w.apply('purge', [root.entryId])).toMatchObject([{ ok: true, value: { removed: 3 } }])
  expect(w.host.announceDeleted.mock.calls.flat(2).at(-1)).toBe('session-root')
})

it('目录已删除且清册已提交后，收尾复核副本失败只记告警，不把已完成的永久删除翻成失败', async ({ onTestFinished }) => {
  const fs = createFsPort()
  let removed = false
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const w = await createWorld({
    host: { corpus: [] },
    fs: {
      ...fs,
      async removeDir(dir, scope) {
        await fs.removeDir(dir, scope)
        removed = true
      },
      async listDirs(dir) {
        if (removed && dir.endsWith('session-trash')) throw new Error('EIO: trash scan failed')
        return fs.listDirs(dir)
      },
    },
  })
  onTestFinished(async () => {
    warn.mockRestore()
    await w.cleanup()
  })
  const row = await seedTrashDir(w.home, { sessionId: 'session-done' }, 1000)
  expect(await w.apply('purge', [row.entryId])).toMatchObject([{ ok: true, value: { removed: 1 } }])
  expect(await pathExists(row.dir)).toBe(false)
  expect(w.host.announceDeleted).not.toHaveBeenCalled()
  expect(warn).toHaveBeenCalled()
})

it('内存活体父会话尚未落盘目录时，计划与写前复核一致保留其子会话，不陷入 purge-changed 循环', async ({
  onTestFinished,
}) => {
  const parent = { sessionId: 'session-live-parent', projectDir: PROJECT_DIR }
  const kid = { sessionId: 'session-live-kid', projectDir: PROJECT_DIR }
  const w = await createWorld({
    host: {
      corpus: [],
      members: { [parent.sessionId]: [kid] },
    },
  })
  onTestFinished(() => w.cleanup())
  w.host.hasLiveCopy.mockImplementation((id: string) => id === parent.sessionId)
  const old = await seedTrashDir(w.home, parent, 1000)
  const kidDir = await seedSession(w.home, kid)

  expect(await w.apply('purge', [old.entryId])).toMatchObject([{ ok: true, value: { removed: 1 } }])
  expect(await pathExists(old.dir)).toBe(false)
  expect(await pathExists(kidDir)).toBe(true)
})

it('对账检查中断恢复时，原路径已存在普通文件不拖垮清册对账，且原目录放回原位时正常触发恢复', async ({
  onTestFinished,
}) => {
  const w = await createWorld({ host: { projectDirOf: PROJECT_DIR, corpus: [] } })
  onTestFinished(() => w.cleanup())
  const fileCase = { sessionId: 'session-file', projectDir: PROJECT_DIR }
  const resumeCase = { sessionId: 'session-resume', projectDir: PROJECT_DIR }
  const fileDir = await seedSession(w.home, fileCase)
  const resumeDir = await seedSession(w.home, resumeCase)
  expect(await w.apply('delete', [fileCase.sessionId, resumeCase.sessionId])).toMatchObject([
    { ok: true },
    { ok: true },
  ])
  const rows = await w.list()
  const fileRow = rows.find((item) => item.sessionId === fileCase.sessionId)
  const resumeRow = rows.find((item) => item.sessionId === resumeCase.sessionId)
  if (!fileRow || !resumeRow) throw new Error('预期两条清册行')
  await rm(join(trashRootOfHome(w.home), fileRow.id), { recursive: true, force: true })
  await seedFile(fileDir, Buffer.from('not-a-dir'))
  await rename(join(trashRootOfHome(w.home), resumeRow.id), resumeDir)

  const recovered: string[] = []
  const ledger = createTrashLedger(w.manifest, createFsPort(), w.home, {
    recover: async (entry) => {
      recovered.push(entry.sessionId)
    },
  })
  expect(await ledger.list()).toEqual([])
  expect(recovered).toEqual([resumeCase.sessionId])
})
