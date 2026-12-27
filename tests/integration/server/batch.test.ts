/**
 * Node 半行为级集成：多 id 批量写从 exact Fetch 路由入口发起，落地面是生产分发器 + 真盘目录与清册。
 *
 * 覆盖「一次请求带多条 id」的 delete / restore / purge 往返，而不是直接调动词函数；单条与批量共用
 * `apply` 一条执行路径，失败逐条回执不连坐的语义仍归 batch 单测。
 */
import { join } from 'node:path'
import { rename } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { trashDirOf } from '../../../src/server/services/trash/entry.js'
import { MANIFEST_BATCH_FLUSH_SIZE, MANIFEST_CHUNK_KEY_PREFIX } from '../../../src/server/services/trash/manifest.js'
import { createFsPort } from '../../../src/server/adapters/ports/fs-port.js'
import { ROUTES } from '../../../src/shared/routes.js'
import type { ApplyOutcome } from '../../../src/shared/wire.js'
import { createWorld, entryOutcomeOf, okValue, purgeOutcomeOf, type IntegrationWorld } from './support/api.js'
import {
  PROJECT_DIR,
  TITLE,
  WORKSPACE_ID,
  imageIdOf,
  namesIn,
  pathExists,
  seedImage,
  seedSession,
  trashRootOfHome,
  type SessionSpec,
} from './support/world.js'

const worlds: IntegrationWorld[] = []
afterEach(async () => {
  for (const world of worlds.splice(0).reverse()) await world.cleanup()
})

async function world(specs: readonly SessionSpec[]): Promise<IntegrationWorld> {
  const byId = new Map(specs.map((spec) => [spec.sessionId, spec]))
  const made = await createWorld({
    host: {
      projectDirOf: (sessionId) => byId.get(sessionId)?.projectDir ?? PROJECT_DIR,
      workspaceOf: () => WORKSPACE_ID,
      archived: (id) => byId.get(id)?.archived ?? false,
      title: TITLE,
    },
  })
  worlds.push(made)
  return made
}

function sessionOf(sessionId: string): SessionSpec {
  return { sessionId, projectDir: PROJECT_DIR, workspaceId: WORKSPACE_ID }
}

describe('集成 · 批量写从路由入口走完真盘闭环', () => {
  it('按条件移入：只命中未分组的父，确认范围仍包含工作区内的盘上孩子，排除已消失的后代', async () => {
    const parent = sessionOf('session-parent')
    const kid = { sessionId: 'session-kid', projectDir: PROJECT_DIR }
    const w = await createWorld({
      host: {
        projectDirOf: PROJECT_DIR,
        workspaceOf: (id) => (id === kid.sessionId ? WORKSPACE_ID : undefined),
        ownedIds: [kid.sessionId],
        cachedRows: {
          status: 'ready',
          rows: [
            { sessionId: parent.sessionId, projectDir: PROJECT_DIR, title: '父', subagent: false },
            { ...kid, title: '子', subagent: true },
          ],
        },
        members: { [parent.sessionId]: [kid, { ...kid, sessionId: 'session-missing' }] },
      },
    })
    worlds.push(w)
    for (const spec of [parent, kid]) await seedSession(w.home, spec)
    const preview = okValue(await w.request(ROUTES.filterPreview.path, { method: 'POST', body: { unownedOnly: true } }))
    expect(preview).toMatchObject({
      available: true,
      sessionIds: [parent.sessionId],
      moveScope: { kind: 'selection', followers: [{ sessionId: kid.sessionId, owned: true, via: [parent.sessionId] }] },
    })
    const apply = (extraIds: string[], ownedIds: string[]) =>
      w.request(ROUTES.apply.path, {
        method: 'POST',
        body: { action: 'delete', ids: [parent.sessionId], filterGuard: { extraIds, ownedIds } },
      })
    // 旧预览中子会话尚未出现，或当时尚无归属，都不能据此扩大范围。
    for (const extra of [[], [kid.sessionId]]) {
      expect(okValue(await apply(extra, []))).toMatchObject([
        { ok: false, error: { details: { text: { code: 'filter-changed' } } } },
      ])
      expect(await w.manifest.list()).toEqual([])
      expect(w.host.evictLive).not.toHaveBeenCalled()
      expect(w.host.detach).not.toHaveBeenCalled()
    }
    expect(okValue(await apply([kid.sessionId], [kid.sessionId]))).toMatchObject([
      { ok: true, value: { movedCount: 2 } },
    ])
    expect((await w.manifest.list()).map((row) => row.sessionId).sort()).toEqual([kid.sessionId, parent.sessionId])
    expect(w.host.detach.mock.calls).toEqual([[kid.sessionId, WORKSPACE_ID]])
  })

  it('维护预览折叠后只有归属语料可读，不能降级为单独移入父会话', async () => {
    const parent = { sessionId: 'session-parent', projectDir: PROJECT_DIR, subagent: false, title: '父' }
    const side = { ...parent, sessionId: 'session-side', parentSessionId: parent.sessionId, side: true, title: '旁路' }
    const rows = [side, parent]
    const w = await createWorld({
      host: {
        workspaceOf: () => undefined,
        projectDirOf: PROJECT_DIR,
        live: (id) => id === side.sessionId,
        cachedRows: { status: 'ready', rows },
        corpus: rows,
        members: { [parent.sessionId]: [side] },
      },
    })
    worlds.push(w)
    const parentDir = await seedSession(w.home, parent)
    const sideDir = await seedSession(w.home, side)
    const preview = okValue(await w.request(ROUTES.filterPreview.path, { method: 'POST', body: { unownedOnly: true } }))
    expect(preview).toMatchObject({
      moveScope: { kind: 'selection', followers: [{ sessionId: side.sessionId, via: [parent.sessionId] }] },
    })
    w.host.batchSessionSnapshot.mockResolvedValue({ status: 'cache-missing' })
    w.host.subagentMembersOf.mockResolvedValue({ available: false })
    const result = okValue(
      await w.request(ROUTES.apply.path, {
        method: 'POST',
        body: { action: 'delete', ids: [parent.sessionId], filterGuard: { extraIds: [side.sessionId], ownedIds: [] } },
      }),
    )
    expect(result).toMatchObject([{ ok: false, error: { details: { text: { code: 'filter-changed' } } } }])
    expect(await pathExists(parentDir)).toBe(true)
    expect(await pathExists(sideDir)).toBe(true)
    expect(await w.manifest.list()).toEqual([])
    expect(w.host.evictLive).not.toHaveBeenCalled()
  })

  it('预览确认后测量目录期间用户将会话归入工作区，执行前仍拒绝移入', async () => {
    const fs = createFsPort()
    let owner: string | undefined
    let measured = false
    const session = sessionOf('session-changed')
    const w = await createWorld({
      fs: {
        ...fs,
        sizeOfDir: async (path) => {
          measured = true
          owner = WORKSPACE_ID
          return fs.sizeOfDir(path)
        },
      },
      host: {
        projectDirOf: PROJECT_DIR,
        workspaceOf: () => owner,
        corpus: [{ sessionId: session.sessionId, projectDir: PROJECT_DIR, subagent: false }],
      },
    })
    worlds.push(w)
    const dir = await seedSession(w.home, session)
    const outcome = okValue(
      await w.request(ROUTES.apply.path, {
        method: 'POST',
        body: { action: 'delete', ids: [session.sessionId], filterGuard: { extraIds: [], ownedIds: [] } },
      }),
    )
    expect(measured).toBe(true)
    expect(outcome).toMatchObject([{ ok: false, error: { details: { text: { code: 'filter-changed' } } } }])
    expect(await pathExists(dir)).toBe(true)
    expect(w.host.evictLive).not.toHaveBeenCalled()
    expect(w.host.detach).not.toHaveBeenCalled()
  })

  it('按条件移入：确认前父归入工作区后旧确认拒绝依赖子会话（含前缀混用），普通 fork 仍可移入', async () => {
    let ownedIds: string[] = []
    const parent = sessionOf('session-parent')
    const side = sessionOf('session-side')
    const sub = sessionOf('session-sub')
    const fork = sessionOf('session-fork')
    const rows = [
      { sessionId: parent.sessionId, projectDir: PROJECT_DIR, title: '父', subagent: false },
      {
        sessionId: side.sessionId,
        projectDir: PROJECT_DIR,
        title: '旁路',
        subagent: false,
        side: true,
        parentSessionId: 'parent',
      },
      {
        sessionId: sub.sessionId,
        projectDir: PROJECT_DIR,
        title: '子代理',
        subagent: true,
        parentSessionId: parent.sessionId,
      },
      {
        sessionId: fork.sessionId,
        projectDir: PROJECT_DIR,
        title: '普通分支',
        subagent: false,
        parentSessionId: parent.sessionId,
      },
    ]
    const w = await createWorld({
      host: {
        projectDirOf: PROJECT_DIR,
        workspaceOf: (id) => (ownedIds.includes(id) ? WORKSPACE_ID : undefined),
        cachedRows: { status: 'ready', rows },
      },
    })
    worlds.push(w)
    w.host.workspaceSessionIds.mockImplementation(async () => ownedIds)
    const dirs = new Map<string, string>()
    for (const spec of [parent, side, sub, fork]) dirs.set(spec.sessionId, await seedSession(w.home, spec))

    const initial = okValue(await w.request(ROUTES.filterPreview.path, { method: 'POST', body: { unownedOnly: true } }))
    expect(initial).toMatchObject({
      available: true,
      sessionIds: [parent.sessionId, side.sessionId, sub.sessionId, fork.sessionId],
    })

    // 确认前父归入工作区（混用去前缀写法）
    ownedIds = ['parent']
    const repreview = okValue(
      await w.request(ROUTES.filterPreview.path, { method: 'POST', body: { unownedOnly: true } }),
    )
    expect(repreview).toMatchObject({ available: true, sessionIds: [fork.sessionId] })

    // 沿旧确认单条或批量提交依赖子会话均被拒绝，目录原位、清册无新增
    for (const ids of [[side.sessionId], [sub.sessionId], [side.sessionId, sub.sessionId]]) {
      const outcome = okValue(
        await w.request(ROUTES.apply.path, {
          method: 'POST',
          body: { action: 'delete', ids, filterGuard: { extraIds: [], ownedIds: [] } },
        }),
      )
      expect(outcome).toMatchObject(
        ids.map(() => ({ ok: false, error: { details: { text: { code: 'filter-changed' } } } })),
      )
    }
    expect(await w.manifest.list()).toEqual([])
    expect(await pathExists(dirs.get(side.sessionId) as string)).toBe(true)
    expect(await pathExists(dirs.get(sub.sessionId) as string)).toBe(true)

    // 普通 fork 不继承父的工作区归属，仍可按旧确认移入
    const forkOutcome = okValue(
      await w.request(ROUTES.apply.path, {
        method: 'POST',
        body: { action: 'delete', ids: [fork.sessionId], filterGuard: { extraIds: [], ownedIds: [] } },
      }),
    )
    expect(forkOutcome).toMatchObject([{ ok: true, id: fork.sessionId }])
    expect(await pathExists(dirs.get(fork.sessionId) as string)).toBe(false)
  })

  it('按条件移入：独立根批量复核只汇总一次全量工作区账本', async () => {
    const ids = ['session-a', 'session-b', 'session-c']
    const rows = ids.map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, title: sessionId, subagent: false }))
    const w = await createWorld({
      host: { workspaceOf: () => undefined, cachedRows: { status: 'ready', rows }, ownedIds: ['session-other'] },
    })
    worlds.push(w)
    for (const row of rows) await seedSession(w.home, row)
    const outcome = okValue(
      await w.request(ROUTES.apply.path, {
        method: 'POST',
        body: { action: 'delete', ids, filterGuard: { extraIds: [], ownedIds: [] } },
      }),
    )
    expect(outcome).toMatchObject(ids.map((id) => ({ id, ok: true })))
    expect(w.host.workspaceSessionIds).toHaveBeenCalledTimes(1)
  })

  it('按条件移入：测量依赖子会话期间父归入工作区，首笔写前复核仍拒绝移入', async () => {
    const fs = createFsPort()
    const ownedIds: string[] = []
    let measured = false
    const parent = sessionOf('session-parent')
    const side = sessionOf('session-side')
    const w = await createWorld({
      fs: {
        ...fs,
        sizeOfDir: async (path) => {
          measured = true
          ownedIds.push('parent')
          return fs.sizeOfDir(path)
        },
      },
      host: {
        projectDirOf: PROJECT_DIR,
        workspaceOf: () => undefined,
        ownedIds,
        cachedRows: {
          status: 'ready',
          rows: [
            { sessionId: parent.sessionId, projectDir: PROJECT_DIR, title: '父', subagent: false },
            {
              sessionId: side.sessionId,
              projectDir: PROJECT_DIR,
              title: '旁路',
              subagent: false,
              side: true,
              parentSessionId: parent.sessionId,
            },
          ],
        },
      },
    })
    worlds.push(w)
    const sideDir = await seedSession(w.home, side)
    const outcome = okValue(
      await w.request(ROUTES.apply.path, {
        method: 'POST',
        body: { action: 'delete', ids: [side.sessionId], filterGuard: { extraIds: [], ownedIds: [] } },
      }),
    )
    expect(measured).toBe(true)
    expect(outcome).toMatchObject([{ ok: false, error: { details: { text: { code: 'filter-changed' } } } }])
    expect(await pathExists(sideDir)).toBe(true)
    expect(await w.manifest.list()).toEqual([])
  })

  it('维护筛选折叠后：子在父前移入仍成单组，恢复父一并带回 side 子会话；父活跃时孩子留原位', async () => {
    const parent = sessionOf('session-parent')
    const side = sessionOf('session-side')
    const fork = sessionOf('session-fork')
    let parentLive = true
    const w = await createWorld({
      host: {
        projectDirOf: PROJECT_DIR,
        workspaceOf: () => undefined,
        live: (id) => parentLive && id === parent.sessionId,
        cachedRows: {
          status: 'ready',
          rows: [
            {
              sessionId: side.sessionId,
              projectDir: PROJECT_DIR,
              title: '旁路',
              subagent: false,
              side: true,
              parentSessionId: parent.sessionId,
            },
            {
              sessionId: fork.sessionId,
              projectDir: PROJECT_DIR,
              title: '分支',
              subagent: false,
              parentSessionId: parent.sessionId,
            },
            { sessionId: parent.sessionId, projectDir: PROJECT_DIR, title: '父', subagent: false },
          ],
        },
        members: {
          [parent.sessionId]: [{ sessionId: side.sessionId, projectDir: PROJECT_DIR }],
        },
      },
    })
    worlds.push(w)
    const parentDir = await seedSession(w.home, parent)
    const sideDir = await seedSession(w.home, side)
    const forkDir = await seedSession(w.home, fork)

    // 折叠后提交父与独立 fork，side 归入 extraIds
    const blocked = okValue(
      await w.request(ROUTES.apply.path, {
        method: 'POST',
        body: {
          action: 'delete',
          ids: [fork.sessionId, parent.sessionId],
          filterGuard: { extraIds: [side.sessionId], ownedIds: [] },
        },
      }),
    ) as ApplyOutcome[]
    expect(blocked).toMatchObject([
      { ok: true, id: fork.sessionId },
      { ok: false, id: parent.sessionId, error: { code: 'sessiondelete/live' } },
    ])
    // 父活跃时 side 留在原位，fork 作为独立会话已移入
    expect(await pathExists(parentDir)).toBe(true)
    expect(await pathExists(sideDir)).toBe(true)
    expect(await pathExists(forkDir)).toBe(false)
    expect(w.host.announcePersistenceChanges.mock.calls).toEqual([[[fork.sessionId], []]])

    // 父停止后移入父：形成单一可见组根，恢复父把 side 一起带回
    parentLive = false
    const moved = okValue(
      await w.request(ROUTES.apply.path, {
        method: 'POST',
        body: {
          action: 'delete',
          ids: [parent.sessionId],
          filterGuard: { extraIds: [side.sessionId], ownedIds: [] },
        },
      }),
    ) as ApplyOutcome[]
    expect(moved).toMatchObject([{ ok: true, id: parent.sessionId, value: { movedCount: 2 } }])
    const listed = await w.list()
    expect(listed.map((row) => row.sessionId).sort()).toEqual([fork.sessionId, parent.sessionId])
    const parentEntry = listed.find((row) => row.sessionId === parent.sessionId)
    expect(parentEntry).toBeDefined()
    await w.apply('restore', [parentEntry?.id ?? ''])
    expect(await pathExists(parentDir)).toBe(true)
    expect(await pathExists(sideDir)).toBe(true)
    expect((await w.list()).map((row) => row.sessionId)).toEqual([fork.sessionId])
    // 宿主索引按实际搬过的目录复查，包含侧栏隐藏的 side；列表请求不重复通知。
    expect(w.host.announcePersistenceChanges.mock.calls).toEqual([
      [[fork.sessionId], []],
      [[parent.sessionId, side.sessionId], []],
      [[], [parent.sessionId, side.sessionId]],
    ])
  })

  it.each([2, MANIFEST_BATCH_FLUSH_SIZE])(
    '%i 条一次写清册失败，整段逐条失败并还原目录和工作区',
    async (count) => {
      const specs = Array.from({ length: count }, (_, i) => ({ ...sessionOf(`session-batch-${i}`), archived: i === 0 }))
      const w = await world(specs)
      const dirs = await Promise.all(specs.map((spec) => seedSession(w.home, spec)))
      vi.spyOn(w.manifest, 'addMany').mockRejectedValueOnce(new Error('清册写入中断'))
      const result = await w.apply(
        'delete',
        specs.map((spec) => spec.sessionId),
      )
      expect(result.filter((row) => row.ok)).toHaveLength(0)
      expect(result).toHaveLength(count)
      for (const row of result) {
        expect(row).toMatchObject({ ok: false, error: { code: 'sessiondelete/io' } })
        if (!row.ok) expect(row.error.message).toContain('清册写入中断')
      }
      expect(await w.manifest.list()).toEqual([])
      expect(await namesIn(trashRootOfHome(w.home))).toEqual([])
      expect((await Promise.all(dirs.map(pathExists))).every(Boolean)).toBe(true)
      expect(w.host.attach).toHaveBeenCalledTimes(count)
      expect(w.host.announceRestored).toHaveBeenCalledTimes(1)
      expect(new Set(w.host.announceRestored.mock.calls[0]?.[0])).toEqual(new Set(specs.map((s) => s.sessionId)))
      expect(w.host.attach).toHaveBeenCalledWith('session-batch-0', WORKSPACE_ID, 'if-unassigned')
      expect(w.host.announceRemoved).not.toHaveBeenCalled()

      const retried = await w.apply('delete', ['session-batch-0', 'session-batch-1'])
      const entries = retried.map(entryOutcomeOf)
      expect(entries[0]).toMatchObject({ workspaceId: WORKSPACE_ID, wasArchived: true })
      expect(w.host.announceRemoved).toHaveBeenCalledTimes(2)
      expect(new Set(w.host.announceRemoved.mock.calls.flat())).toEqual(new Set(['session-batch-0', 'session-batch-1']))
      w.host.attach.mockClear()
      expect(
        (
          await w.apply(
            'restore',
            entries.map((entry) => entry.id),
          )
        ).every((row) => row.ok),
      ).toBe(true)
      expect(w.host.attach).toHaveBeenCalledWith('session-batch-0', WORKSPACE_ID)
      expect(w.host.unarchive).not.toHaveBeenCalled()
    },
    30_000,
  )

  it('父子组写入失败时，同批带走的孩子也不能报成功', async () => {
    const w = await createWorld({
      host: {
        projectDirOf: PROJECT_DIR,
        members: { 'session-p': [{ sessionId: 'session-c', projectDir: PROJECT_DIR }] },
      },
    })
    worlds.push(w)
    const ids = ['session-p', 'session-c', 'session-other']
    const dirs = await Promise.all(ids.map((id) => seedSession(w.home, sessionOf(id))))
    vi.spyOn(w.manifest, 'addMany').mockRejectedValueOnce(new Error('写入中断'))
    const result = await w.apply('delete', ids)
    expect(result.map((row) => row.ok)).toEqual([false, false, false])
    expect(await Promise.all(dirs.map(pathExists))).toEqual([true, true, true])
    expect(w.host.announceRemoved).not.toHaveBeenCalled()
  })

  it('清册提交和目录搬回均失败时，为仍在回收站的成员补记原归属，按真实目录发通告', async () => {
    const fs = createFsPort()
    const w = await createWorld({
      fs: {
        ...fs,
        rename: async (from, to) => {
          if (from.includes('session-trash') && to.endsWith('session-stuck')) throw new Error('目录被占用')
          await fs.rename(from, to)
        },
      },
      host: { projectDirOf: PROJECT_DIR, archived: true, evicted: 'evicted' },
    })
    worlds.push(w)
    const ids = ['session-stuck', 'session-returns']
    for (const id of ids) await seedSession(w.home, sessionOf(id))
    vi.spyOn(w.manifest, 'addMany').mockRejectedValueOnce(new Error('分块失败'))
    const result = await w.apply('delete', ids)
    expect(result[0]).toMatchObject({
      ok: false,
      error: { details: { rollbackFailures: [expect.stringContaining('目录被占用')] } },
    })
    expect(result[1]?.ok).toBe(false)
    expect(await w.manifest.list()).toMatchObject([{ sessionId: ids[0], workspaceId: WORKSPACE_ID, wasArchived: true }])
    expect(w.host.announceRemoved.mock.calls).toEqual([[ids[0]]])
    expect(w.host.attach.mock.calls).toEqual([[ids[1], WORKSPACE_ID, 'if-unassigned']])
    expect(w.host.announceRestored.mock.calls).toEqual([[[ids[1]]]])
    // 批内发生过搬移的两个目录都要在回滚落定后复查，不能从成功回执推导。
    expect(w.host.announcePersistenceChanges).toHaveBeenCalledTimes(1)
    expect(w.host.announcePersistenceChanges).toHaveBeenCalledWith([ids[0]], [ids[1]])
  })

  it('清册写失败回滚时，保留用户在等待落盘期间改挂的工作区', async () => {
    const sessions = [sessionOf('session-moved'), sessionOf('session-return')]
    const w = await world(sessions)
    const owners = new Map<string, string>(sessions.map(({ sessionId }) => [sessionId, WORKSPACE_ID]))
    w.host.detach.mockImplementation(async (id) => {
      owners.delete(id)
    })
    w.host.attach.mockImplementation(async (id, workspace, when) => {
      if (when !== 'if-unassigned' || !owners.has(id)) owners.set(id, workspace)
    })
    for (const spec of sessions) await seedSession(w.home, spec)
    vi.spyOn(w.manifest, 'addMany').mockImplementationOnce(async () => {
      owners.set('session-moved', 'ws-new')
      throw new Error('批写中断')
    })
    const result = await w.apply(
      'delete',
      sessions.map((s) => s.sessionId),
    )
    expect(result.map((row) => row.ok)).toEqual([false, false])
    expect(owners.get('session-moved')).toBe('ws-new')
    expect(owners.get('session-return')).toBe(WORKSPACE_ID)
  })

  it('单条写失败且目录搬不回时，清理仍存活的会话并按实际位置通告', async () => {
    const fs = createFsPort()
    const w = await createWorld({
      fs: {
        ...fs,
        rename: async (from, to) => {
          if (from.includes('session-trash')) throw new Error('目录被占用')
          await fs.rename(from, to)
        },
      },
      host: { projectDirOf: PROJECT_DIR, evicted: 'evicted', archived: true },
    })
    worlds.push(w)
    await seedSession(w.home, sessionOf('session-single'))
    vi.spyOn(w.manifest, 'add').mockRejectedValueOnce(new Error('写入中断'))
    const [row] = await w.apply('delete', ['session-single'])
    expect(row).toMatchObject({
      ok: false,
      error: { details: { rollbackFailures: [expect.stringContaining('目录被占用')] } },
    })
    expect(await w.manifest.list()).toMatchObject([{ sessionId: 'session-single', wasArchived: true }])
    expect(w.host.attach).not.toHaveBeenCalled()
    expect(w.host.evictLive.mock.calls).toEqual([['session-single']])
    expect(w.host.announceRemoved.mock.calls).toEqual([['session-single']])
  })

  it('孩子搬移失败且父目录搬不回，批尾写失败不能抹掉父已补记的归属与归档', async () => {
    const fs = createFsPort()
    const parent = sessionOf('session-parent')
    const child = { sessionId: 'session-child', projectDir: PROJECT_DIR }
    let busy = true
    const w = await createWorld({
      fs: {
        ...fs,
        rename: async (from, to) => {
          if (
            busy &&
            (from.endsWith(child.sessionId) || (to.endsWith(parent.sessionId) && from.includes('session-trash')))
          ) {
            throw new Error('目录被占用')
          }
          await fs.rename(from, to)
        },
      },
      host: { projectDirOf: PROJECT_DIR, archived: true, members: { [parent.sessionId]: [child] } },
    })
    worlds.push(w)
    const specs = [parent, child, sessionOf('session-independent')]
    for (const spec of specs) await seedSession(w.home, spec)
    const put = w.domain.put.bind(w.domain)
    vi.spyOn(w.domain, 'put').mockImplementation(async (key, value) => {
      if (busy && key.startsWith(MANIFEST_CHUNK_KEY_PREFIX)) throw new Error('分块写入失败')
      await put(key, value)
    })
    const result = await w.apply('delete', [parent.sessionId, 'session-independent'])
    expect(result.map((row) => row.ok)).toEqual([false, false])
    busy = false
    await w.list()
    const rows = await w.manifest.list()
    expect(rows).toMatchObject([{ sessionId: parent.sessionId, workspaceId: WORKSPACE_ID, wasArchived: true }])
    expect(
      (
        await w.apply(
          'restore',
          rows.map((r) => r.id),
        )
      )[0]?.ok,
    ).toBe(true)
    expect(w.host.unarchive).not.toHaveBeenCalled()
    expect(w.host.attach).toHaveBeenCalledWith(parent.sessionId, WORKSPACE_ID)
  })

  it('目录搬回和清册补记都失败时，存储恢复后按原记录对账，再恢复仍保留归档和工作区', async () => {
    const fs = createFsPort()
    let busy = true
    const w = await createWorld({
      fs: {
        ...fs,
        rename: async (from, to) => {
          if (busy && from.includes('session-trash') && to.endsWith('session-held')) throw new Error('占用中')
          await fs.rename(from, to)
        },
      },
      host: { projectDirOf: PROJECT_DIR, archived: true, title: TITLE },
    })
    worlds.push(w)
    const ids = ['session-held', 'session-restored']
    const shared = imageIdOf('pending')
    const image = await seedImage(w.home, shared)
    await seedSession(w.home, { ...sessionOf('session-held'), images: [shared] })
    await seedSession(w.home, sessionOf('session-restored'))
    vi.spyOn(w.manifest, 'addMany')
      .mockRejectedValueOnce(new Error('分块写入失败'))
      .mockRejectedValueOnce(new Error('首次对账仍不可写'))
    vi.spyOn(w.manifest, 'add').mockRejectedValueOnce(new Error('单条补记失败'))
    const [held] = await w.apply('delete', ids)
    expect(held).toMatchObject({
      ok: false,
      error: {
        details: { rollbackFailures: [expect.stringContaining('占用中'), expect.stringContaining('单条补记失败')] },
      },
    })
    expect(await w.manifest.list()).toEqual([])
    expect((await w.request(ROUTES.list.path)).body.ok).toBe(false)
    expect(await w.manifest.list()).toEqual([])
    // 仅剩内存补记也足以证明离线的回收站不为空。
    const root = trashRootOfHome(w.home)
    const offline = join(w.home, 'offline')
    await rename(root, offline)
    await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} })
    expect(await pathExists(image)).toBe(true)
    expect(await w.apply('delete', ['session-restored'])).toMatchObject([{ ok: false }])
    expect(await pathExists(root)).toBe(false)
    await rename(offline, root)
    busy = false
    await w.list()
    const rows = await w.manifest.list()
    expect(rows).toMatchObject([
      { sessionId: 'session-held', title: TITLE, workspaceId: WORKSPACE_ID, wasArchived: true },
    ])
    expect(
      (
        await w.apply(
          'restore',
          rows.map((row) => row.id),
        )
      )[0]?.ok,
    ).toBe(true)
    expect(w.host.attach).toHaveBeenCalledWith('session-held', WORKSPACE_ID)
    expect(w.host.unarchive).not.toHaveBeenCalled()
    expect(await w.list()).toEqual([])
  })

  it('一次 apply 移入两条 → 一次恢复两条：目录与清单同步来回', async () => {
    const specs = [sessionOf('session-a'), sessionOf('session-b')]
    const w = await world(specs)
    const dirs = new Map<string, string>()
    for (const spec of specs) dirs.set(spec.sessionId, await seedSession(w.home, spec))

    const deleted = okValue(
      await w.request(ROUTES.apply.path, {
        method: 'POST',
        body: { action: 'delete', ids: ['session-a', 'session-b'] },
      }),
    ) as ApplyOutcome[]
    expect(deleted.map((outcome) => outcome.id)).toEqual(['session-a', 'session-b'])
    const entries = deleted.map((outcome) => entryOutcomeOf(outcome))
    expect((await w.list()).map((row) => row.sessionId).sort()).toEqual(['session-a', 'session-b'])
    for (const sessionId of dirs.keys()) expect(await pathExists(dirs.get(sessionId) as string)).toBe(false)

    const restored = okValue(
      await w.request(ROUTES.apply.path, {
        method: 'POST',
        body: { action: 'restore', ids: entries.map((entry) => entry.id) },
      }),
    ) as ApplyOutcome[]
    expect(restored.map((outcome) => outcome.id)).toEqual(entries.map((entry) => entry.id))
    expect(await w.list()).toEqual([])
    for (const dir of dirs.values()) expect(await pathExists(dir)).toBe(true)
  })

  it('一次 apply 彻底删除两条：清册与目录一起收口', async () => {
    const specs = [sessionOf('session-a'), sessionOf('session-b')]
    const w = await world(specs)
    for (const spec of specs) await seedSession(w.home, spec)
    const deleted = okValue(
      await w.request(ROUTES.apply.path, {
        method: 'POST',
        body: { action: 'delete', ids: ['session-a', 'session-b'] },
      }),
    ) as ApplyOutcome[]
    const ids = deleted.map((outcome) => entryOutcomeOf(outcome).id)

    const purged = await w.apply('purge', ids)
    expect(purged).toHaveLength(2)
    const stats = purged.map((outcome) => purgeOutcomeOf(outcome))
    expect(stats.reduce((sum, row) => sum + row.removed, 0)).toBe(2)
    expect(await w.list()).toEqual([])
    expect(await w.manifest.list()).toEqual([])
    for (const id of ids) expect(await pathExists(trashDirOf(id, w.home))).toBe(false)
    expect(await pathExists(join(w.home, 'sessions'))).toBe(true)
    expect(await namesIn(trashRootOfHome(w.home))).toEqual([])
  })
})
