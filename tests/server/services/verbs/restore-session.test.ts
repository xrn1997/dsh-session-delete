import { describe, expect, it, vi } from 'vitest'
import { applyActions } from '../../../../src/server/services/verbs/batch.js'
import {
  attachableWorkspaceId,
  completeInterruptedRestore,
  isWorkspaceMissing,
  restoreSession,
} from '../../../../src/server/services/verbs/restore-session.js'
import { resetWriteProgress } from '../../../../src/server/services/verbs/write-progress.js'
import { makeEntryId, sessionDirOf, trashDirOf, type TrashEntry } from '../../../../src/server/services/trash/entry.js'
import { MANIFEST_BATCH_FLUSH_SIZE } from '../../../../src/server/services/trash/manifest.js'
import { groupOf, indexGroups } from '../../../../src/server/services/trash/groups.js'
import type { HostIdentityPort } from '../../../../src/server/adapters/ports/host-port.js'
import { createFakeDeps, type FakeDeps, type FakeFs, type FakeHost } from '../../../support/fake-deps.js'
import { createLogWorld, expectSteps, failureOf, holdCalls, stepProbe, trashEntry } from '../../../support/world.js'

const HOME = '/h'
const entry: TrashEntry = trashEntry('20260930T130500Z-session-abc', {
  sessionId: 'session-abc',
  projectDir: '--C-develop-GitHub-dsh-ebook--',
  wasArchived: true,
  deletedAt: Date.UTC(2026, 8, 30, 13, 5, 0),
  title: '会话标题',
  sizeBytes: 2048,
})
const trashDir = trashDirOf(entry.id, HOME)
const sessionDir = sessionDirOf(entry.projectDir, entry.sessionId, HOME)

/** 内存里那第二个 adapter（`tests/support/fake-deps.ts`）。日志只记**恢复自己会做的那几件**：
 *  `detach` 故意不记——有一条用例断言的正是"回滚里没有摘账本那一步"。
 *  `archived` 缺省 true：`wasArchived:false` 的条目按**旧清单**处理（旧删除用归档藏会话），
 *  恢复时要迁移式取消归档；新清单用例显式传 false。 */
function deps(
  over: { workspaceExists?: boolean; archived?: boolean; host?: Partial<FakeHost>; fs?: Partial<FakeFs> } = {},
) {
  const { host, fs, ...rest } = over
  const made = createLogWorld({
    seed: [entry],
    workspaceExists: over.workspaceExists ?? true,
    archived: over.archived ?? true,
    ...rest,
    logMethods: ['rename', 'attach', 'unarchive', 'archive'],
  })
  Object.assign(made.host, host)
  Object.assign(made.fs, fs)
  return { calls: made.calls, fs: made.fs, host: made.host, manifest: made.manifest, d: made.deps }
}

/** 直调路径自己按清册算组（`ledger.list()` 先对账，与批量层走同一条读面）；批量层由
 *  `batch.ts` 递下来。 */
async function restore(d: FakeDeps, entryId: string): Promise<TrashEntry> {
  return await restoreSession(d)(entryId, groupOf(indexGroups(await d.ledger.list()), entryId))
}

describe('恢复动词', () => {
  it('恢复中断补完：按 if-unassigned 挂回账本，保留当前归档；工作区已删时跳过账本', async () => {
    const first = deps({ archived: true })
    const backup = { ...entry, wasArchived: false }
    await completeInterruptedRestore(first.d.host, first.d.presence, backup)
    expect(first.calls).toEqual(['attach'])
    expect(first.host.attach).toHaveBeenCalledWith(backup.sessionId, backup.workspaceId, 'if-unassigned')

    const missing = deps({ workspaceExists: false, archived: false })
    await completeInterruptedRestore(missing.d.host, missing.d.presence, backup)
    expect(missing.calls).toEqual([])
  })

  // 旧清单（2026-10-21 之前的删除用归档藏会话）：`wasArchived:false` 但盘上仍归档 ⇒
  // 恢复时迁移式取消归档，把它放回树里；"原本已归档"的删前删后都在归档集里，恢复不该动它。
  // 新清单的删除不碰归档，见下面那条专门的用例。
  it('旧清单：rename → attach → unarchive（删前未归档、删除时被归档的）', async () => {
    const { d, calls, manifest } = deps()
    await manifest.add({ ...entry, wasArchived: false })
    await restore(d, entry.id)
    expect(calls).toEqual(['rename', 'attach', 'unarchive'])
  })

  it('新清单：删前未归档且当前未归档 ⇒ 恢复不碰归档', async () => {
    const { d, calls, host, manifest } = deps({ archived: false })
    await manifest.add({ ...entry, wasArchived: false })
    await restore(d, entry.id)
    expect(calls).toEqual(['rename', 'attach'])
    expect(host.unarchive).not.toHaveBeenCalled()
    expect(host.archive).not.toHaveBeenCalled()
  })

  // 与删除侧对称：Windows 目录被占用时 rename 回 EPERM，恢复同样按小步重试；
  // 成功落地不触发回滚，账本照挂。
  it('原本已归档的：恢复后仍处归档态，不动归档集', async () => {
    const { d, calls } = deps()
    await restore(d, entry.id)
    expect(calls).toEqual(['rename', 'attach'])
    expect(d.host.archive).not.toHaveBeenCalled()
    expect(d.host.unarchive).not.toHaveBeenCalled()
  })

  // 删除时就没有工作区账目的会话（未分组），清单里记空串 ⇒ 恢复没有账本可挂，只把文件放回。
  it('未分组会话（清单里工作区是空串）恢复时不挂账本', async () => {
    const { d, calls, manifest } = deps()
    await manifest.add({ ...entry, wasArchived: false, workspaceId: '' })
    await restore(d, entry.id)
    expect(calls).toEqual(['rename', 'unarchive'])
    expect(d.host.attach).not.toHaveBeenCalled()
  })

  // 宿主的「删除工作区」只删注册、保留目录与每一份会话日志（asar `WorkspaceRegistry.delete` 原文
  // "retaining its directory and every session log"）⇒ 回收站里那些**删在工作区之前**的条目，
  // 记下的 workspaceId 可能已经没有对应的工作区。恢复不该因此失败：文件照常回盘，会话落在「未分组」，
  // 与宿主自己处理这类会话的方式一致。
  it('原工作区已被删掉（账本里没有 ws-1）⇒ 照常恢复、不挂账本，归入未分组', async () => {
    const { d, calls, manifest } = deps({ workspaceExists: false })
    const host = d.host
    await restore(d, entry.id)
    expect(calls).toEqual(['rename'])
    expect(host.attach).not.toHaveBeenCalled()
    expect(await manifest.list()).toHaveLength(0)
  })

  // 「查过之后、挂之前」账本被删（宿主的删除工作区与这次恢复撞上）与上面是同一件事；
  // 但只认端口自己抛的那句"账本里没这个工作区"——别的失败哪怕撞上同一刻也不许静默改归属。
  it('attach 时工作区刚好被删掉 ⇒ 按未分组收，不回滚', async () => {
    const { d, calls } = deps()
    const host = d.host
    host.workspaceExists = vi
      .fn(async () => true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
    host.attach = vi.fn(async () => {
      throw new Error('workspace not found (attach): ws-1')
    })
    const rename = d.fs.rename
    await restore(d, entry.id)
    expect(calls).toEqual(['rename'])
    expect(rename.mock.calls).toEqual([[trashDir, sessionDir]])
  })

  // 兜底认的是**那一句**，不是"attach 出错了"：工作区刚好也没了 + 另一个原因的失败，仍是真故障，
  // 照旧把目录退回回收站并报 io（吞掉它就等于把一次存储故障伪装成"归入未分组"）。
  it('attach 抛的不是"账本没这个工作区" ⇒ 工作区刚好也没了也回滚报 io', async () => {
    const { d, calls } = deps()
    const host = d.host
    host.workspaceExists = vi
      .fn(async () => true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
    host.attach = vi.fn(async () => {
      throw new Error('storage table write failed')
    })
    const rename = d.fs.rename
    await expect(restore(d, entry.id)).rejects.toThrow(/挂回账本失败/)
    expect(rename.mock.calls).toEqual([
      [trashDir, sessionDir],
      [sessionDir, trashDir],
    ])
    expect(calls).toEqual(['rename', 'rename'])
  })

  // 行上那句与"到底挂不挂账本"必须是同一条判据（`isWorkspaceMissing` 由 `attachableWorkspaceId` 派生）：
  // 三种输入三个结论，尤其不许拿"删除时就没有账目"冒充"工作区没了"。
  it('挂账本的判据与清单那句同源：还在 / 没了 / 从来就没有', async () => {
    const host = (id: boolean): Pick<HostIdentityPort, 'workspaceExists'> => ({ workspaceExists: async () => id })
    expect(await attachableWorkspaceId(host(true), entry)).toBe('ws-1')
    expect(await isWorkspaceMissing(host(true), entry)).toBe(false)
    expect(await attachableWorkspaceId(host(false), entry)).toBeUndefined()
    expect(await isWorkspaceMissing(host(false), entry)).toBe(true)
    const ungrouped = { ...entry, workspaceId: '' }
    expect(await attachableWorkspaceId(host(true), ungrouped)).toBeUndefined()
    expect(await isWorkspaceMissing(host(true), ungrouped)).toBe(false)
  })

  it('清单里没有该条目时报 trash-empty', async () => {
    const { d } = deps()
    await expect(restore(d, 'nope')).rejects.toMatchObject({ code: 'sessiondelete/trash-empty' })
  })

  it('目标项目目录不存在时报 project-missing，且不静默建目录', async () => {
    const { d } = deps()
    d.fs.exists = vi.fn(async (p: string) => !p.endsWith('/sessions'))
    await expect(restore(d, entry.id)).rejects.toMatchObject({ code: 'sessiondelete/project-missing' })
  })

  // 条目 id 里记的是**宿主编码段**（删除那一刻写进去的）：恢复照它原地放回，不从 sessionId 现编。
  // 值取自宿主 `encodeSegment`（`~`/中文/空格都编成 `~XXXX`）——同一份镜像向量在 session-path.test.ts。
  it('放回位置按条目 id 里的编码段回放：session id 不安全也不影响回家', async () => {
    const encoded = '~4F1A~8BDD~0020A~007E'
    const unsafe: TrashEntry = {
      ...entry,
      id: makeEntryId(entry.deletedAt, encoded),
      sessionId: '会话 A~',
    }
    const made = createLogWorld({ seed: [unsafe], archived: true, logMethods: ['rename'] })

    await restore(made.deps, unsafe.id)

    expect(made.fs.rename.mock.calls).toEqual([
      [trashDirOf(unsafe.id, HOME), sessionDirOf(entry.projectDir, encoded, HOME)],
    ])
  })

  it('attach 失败即把会话目录放回回收站，并把原始错误带出', async () => {
    const { d, manifest } = deps()
    d.host.attach = vi.fn(async () => {
      throw new Error('ledger boom')
    })
    const rename = d.fs.rename
    const cause: unknown = expect.objectContaining({ message: 'ledger boom' })
    await expect(restore(d, entry.id)).rejects.toMatchObject({ code: 'sessiondelete/io', cause })
    expect(rename.mock.calls).toEqual([
      [trashDir, sessionDir],
      [sessionDir, trashDir],
    ])
    expect(await manifest.list()).toHaveLength(1)
  })

  it('取消归档失败即整体回退：重新归档（藏回去）+ 摘账本 + 目录回回收站，清单行仍留着', async () => {
    const { d, calls, manifest } = deps()
    await manifest.add({ ...entry, wasArchived: false })
    const host = d.host
    host.unarchive = vi.fn(async () => {
      throw new Error('unarchive boom')
    })
    const rename = d.fs.rename
    const cause: unknown = expect.objectContaining({ message: 'unarchive boom' })
    await expect(restore(d, entry.id)).rejects.toMatchObject({ code: 'sessiondelete/io', cause })
    // 末尾那个 rename 是回滚（目录放回回收站），下一行按 rename 的两对入参逐对核对
    expect(calls).toEqual(['rename', 'attach', 'archive', 'rename'])
    expect(host.detach).toHaveBeenCalledWith('session-abc', 'ws-1')
    expect(rename.mock.calls).toEqual([
      [trashDir, sessionDir],
      [sessionDir, trashDir],
    ])
    expect(await manifest.list()).toHaveLength(1)
  })

  // 摘清单行同样是最后一件写：它失败也要把前面几步退回去，否则回收站里会留一条
  // 「恢复不了也清不掉的幽灵行」（目录已经回了 `sessions/`，行却还在回收站里挂着）。
  it('摘清单行失败即整体回退：重新归档 + 摘账本 + 目录放回回收站', async () => {
    const { d, calls, manifest } = deps()
    await manifest.add({ ...entry, wasArchived: false })
    manifest.remove = vi.fn(async () => {
      throw new Error('storage boom')
    })
    const host = d.host
    const rename = d.fs.rename
    const cause: unknown = expect.objectContaining({ message: 'storage boom' })
    await expect(restore(d, entry.id)).rejects.toMatchObject({ code: 'sessiondelete/io', cause })
    // 反向：archive 藏回去 → detach 摘账本 → rename 把目录放回回收站（detach 不在 calls 里，见夹具）
    expect(calls).toEqual(['rename', 'attach', 'unarchive', 'archive', 'rename'])
    expect(host.detach).toHaveBeenCalledWith('session-abc', 'ws-1')
    expect(rename.mock.calls).toEqual([
      [trashDir, sessionDir],
      [sessionDir, trashDir],
    ])
    expect(await manifest.list()).toHaveLength(1)
  })
})

// 级联的另一半：删是按组搬进来的，恢复也必须按组搬回去。清单只列父行（孩子折在里面），
// 若恢复只回父，回收站里就留下一堆点不到的孩子行——既看不见也清不掉。
describe('恢复动词 · 整组（父回则孩子一起回）', () => {
  const NOW = Date.UTC(2026, 8, 30, 13, 5, 0)
  const parent: TrashEntry = trashEntry(makeEntryId(NOW, 'session-parent'), {
    sessionId: 'session-parent',
    wasArchived: true,
    deletedAt: NOW,
    title: '父',
    sizeBytes: 10,
  })
  const kidA: TrashEntry = {
    ...parent,
    id: makeEntryId(NOW, 'session-kidA'),
    sessionId: 'session-kidA',
    title: '甲',
    parentEntryId: parent.id,
  }
  const kidB: TrashEntry = {
    ...parent,
    id: makeEntryId(NOW, 'session-kidB'),
    sessionId: 'session-kidB',
    title: '乙',
    parentEntryId: parent.id,
  }

  function world(exists: (p: string) => boolean = () => true, seed: TrashEntry[] = [parent, kidA, kidB]) {
    return createFakeDeps({ seed, fs: { exists, size: 0 } })
  }

  it('恢复父 ⇒ 三个目录都搬回 sessions/、三行都摘掉，且**这个动词自己不发通告**', async () => {
    const { deps: d, fs, host, manifest } = world()
    await restore(d, parent.id)
    expect(fs.rename).toHaveBeenCalledTimes(3)
    const fromTrash = fs.rename.mock.calls.filter((c) => c[0].includes('session-trash'))
    expect(fromTrash).toHaveLength(3)
    expect(await manifest.list()).toEqual([])
    // 通告归批量层：一次批量只调一次 `announceRestored(ids)`。
    // 「一次调用交回整组的三个 id」那条断言搬去了 `tests/server/services/verbs/batch.test.ts`（契约还在，只是换了家）。
    expect(host.announceRestored).not.toHaveBeenCalled()
  })

  it('组里任一成员的原项目目录不在 ⇒ 整组拒绝、一个目录都不搬（不许半组在外面）', async () => {
    // kidB 的家被删过（项目目录不在）：预检必须在看任何一次 rename 之前就把整组拦下
    const stranded: TrashEntry = { ...kidB, projectDir: '--gone--' }
    const { deps: d, fs, manifest } = world((p) => !p.includes('--gone--'), [parent, kidA, stranded])
    await expect(restore(d, parent.id)).rejects.toMatchObject({ code: 'sessiondelete/project-missing' })
    expect(fs.rename).not.toHaveBeenCalled()
    expect(await manifest.list()).toHaveLength(3)
  })

  it('按孩子的 id 单独恢复 ⇒ 只回它自己，父那一行照常留着', async () => {
    const { deps: d, fs, manifest } = world()
    await restore(d, kidA.id)
    expect(fs.rename).toHaveBeenCalledTimes(1)
    const left = await manifest.list()
    expect(left.map((r) => r.sessionId).sort()).toEqual(['session-kidB', 'session-parent'])
  })

  it('组回滚的目录退回失败 ⇒ details 带 rollbackFailures，且不发"已移除"', async () => {
    const { deps: d, fs, host } = world()
    host.attach = vi.fn(async (id: string) => {
      if (id === 'session-kidB') throw new Error('attach boom')
    })
    fs.rename = vi.fn(async (from: string, to: string) => {
      if (from.includes('/sessions/') && to.includes('session-trash')) throw new Error('EACCES')
    })
    const err = await failureOf(restore(d, parent.id))
    const rollbackFailures: unknown = expect.arrayContaining([expect.stringContaining('EACCES')])
    expect(err.details).toMatchObject({ rollbackFailures })
    expect(host.announceRemoved).not.toHaveBeenCalled()
  })

  it('组回滚里已经恢复的成员：目录退回回收站后发"已移除"，按相反顺序', async () => {
    const made = createLogWorld({
      seed: [parent, kidA, kidB],
      fs: { exists: () => true, size: 0 },
      logMethods: ['evictLive', 'announceRemoved'],
      format: (method, args) => `${method}(${String(args[0])})`,
    })
    made.host.attach = vi.fn(async (id: string) => {
      if (id === 'session-kidB') throw new Error('attach boom')
    })
    const err = await failureOf(restore(made.deps, parent.id))
    expect(err.code).toBe('sessiondelete/io')
    expect(made.calls).toEqual([
      'evictLive(session-kidA)',
      'announceRemoved(session-kidA)',
      'evictLive(session-parent)',
      'announceRemoved(session-parent)',
    ])
  })
})

// 步骤级 tick（写入进度）：映射住 `src/server/services/verbs/write-progress.ts`。恢复的收尾步是**批尾通告**（动词自己不发
// 通告），所以这条走 `applyActions` 整条动作，批尾那一格也钉进序列。放行点读记录器，不加测试专用状态。
describe('恢复动词 · 步骤级 tick', () => {
  it('moving（搬回）→ ledger（挂账本）→ ledger（旧条目取消归档）→ ledger（摘清册行）→ finishing（批尾通告）', async () => {
    resetWriteProgress()
    const { d, fs, host, manifest } = deps()
    // 旧清单条目：迁移式取消归档那一步也走，序列里三种「元数据写」同码。
    await manifest.add({ ...entry, wasArchived: false })
    // 假件的 `manifest.remove` 不是 `vi.fn`，包一层原实现才挂得上放行闸。
    const remove = vi.fn(manifest.remove)
    manifest.remove = remove
    const heldRename = holdCalls(fs.rename)
    const heldAttach = holdCalls(host.attach)
    const heldUnarchive = holdCalls(host.unarchive)
    const heldRemove = holdCalls(remove)
    const heldAnnounce = holdCalls(host.announceRestored)
    const { observed, at } = stepProbe()
    const run = applyActions(d, 'restore', [entry.id])
    await at(heldRename)
    await at(heldAttach)
    await at(heldUnarchive)
    await at(heldRemove)
    await at(heldAnnounce)
    await run
    expectSteps(observed, ['moving', 'ledger', 'ledger', 'ledger', 'finishing'])
  })

  it('批量恢复批尾清册摘除失败：回滚未提交组的目录与工作区，按条返回失败且不发恢复通告', async () => {
    const NOW = Date.UTC(2026, 8, 30, 14, 0, 0)
    const first = trashEntry(makeEntryId(NOW, 'session-a'), {
      sessionId: 'session-a',
      wasArchived: true,
      deletedAt: NOW,
      title: 'A',
      sizeBytes: 10,
    })
    const second = trashEntry(makeEntryId(NOW + 1, 'session-b'), {
      sessionId: 'session-b',
      wasArchived: true,
      deletedAt: NOW + 1,
      title: 'B',
      sizeBytes: 10,
    })
    const {
      deps: d,
      fs,
      host,
      manifest,
    } = createFakeDeps({ seed: [first, second], fs: { exists: () => true, size: 0 } })
    const originalRemove = manifest.remove
    manifest.removeMany = vi.fn(async (ids: readonly string[]) => {
      // 模拟多键/多 chunk 删除中途失败：首条已被删离存储域，随后抛错。
      if (ids[0] !== undefined) await originalRemove(ids[0])
      throw new Error('batch remove boom')
    })
    const outcomes = await applyActions(d, 'restore', [first.id, second.id])
    expect(outcomes.map((o) => ({ id: o.id, ok: o.ok }))).toEqual([
      { id: first.id, ok: false },
      { id: second.id, ok: false },
    ])
    // 两条都先搬进 sessions/，批尾落盘失败后均逆序退回 session-trash/，且中途已删的清册行被幂等写回保留元数据。
    expect(fs.rename).toHaveBeenCalledTimes(4)
    expect(host.detach).toHaveBeenCalledWith('session-a', first.workspaceId)
    expect(host.detach).toHaveBeenCalledWith('session-b', second.workspaceId)
    expect(host.announceRestored).not.toHaveBeenCalled()
    expect(
      (await manifest.list()).map((row) => ({ id: row.id, title: row.title })).sort((a, b) => a.id.localeCompare(b.id)),
    ).toEqual(
      [
        { id: first.id, title: 'A' },
        { id: second.id, title: 'B' },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    )
  })

  it('批量恢复同组父子同时传入且批尾摘除失败：carried 子条目一并翻成失败，整组目录与清册回滚', async () => {
    const NOW = Date.UTC(2026, 8, 30, 14, 1, 0)
    const parent = trashEntry(makeEntryId(NOW, 'session-p'), {
      sessionId: 'session-p',
      wasArchived: true,
      deletedAt: NOW,
      title: 'P',
      sizeBytes: 10,
    })
    const child = trashEntry(makeEntryId(NOW + 1, 'session-c'), {
      sessionId: 'session-c',
      parentEntryId: parent.id,
      wasArchived: true,
      deletedAt: NOW + 1,
      title: 'C',
      sizeBytes: 5,
    })
    const { deps: d, host, manifest } = createFakeDeps({ seed: [parent, child], fs: { exists: () => true, size: 0 } })
    manifest.removeMany = vi.fn(async () => {
      throw new Error('flush failed')
    })
    const outcomes = await applyActions(d, 'restore', [parent.id, child.id])
    expect(outcomes.map((o) => ({ id: o.id, ok: o.ok }))).toEqual([
      { id: parent.id, ok: false },
      { id: child.id, ok: false },
    ])
    expect(host.announceRestored).not.toHaveBeenCalled()
    expect((await manifest.list()).map((row) => row.id).sort()).toEqual([parent.id, child.id].sort())
  })

  it('超水位批量恢复：首段摘除成功、次段失败时仅回滚次段并只为首段发恢复通告', async () => {
    const NOW = Date.UTC(2026, 8, 30, 14, 2, 0)
    const total = MANIFEST_BATCH_FLUSH_SIZE + 2
    const rows = Array.from({ length: total }, (_, i) =>
      trashEntry(makeEntryId(NOW + i, `session-w-${i}`), {
        sessionId: `session-w-${i}`,
        wasArchived: true,
        deletedAt: NOW + i,
        title: `W-${i}`,
        sizeBytes: 10,
      }),
    )
    const { deps: d, host, manifest } = createFakeDeps({ seed: rows, fs: { exists: () => true, size: 0 } })
    const originalRemoveMany = manifest.removeMany
    let flushCalls = 0
    manifest.removeMany = vi.fn(async (ids: readonly string[]) => {
      flushCalls += 1
      if (flushCalls === 1) {
        await originalRemoveMany(ids)
        return
      }
      throw new Error('second chunk failed')
    })
    const outcomes = await applyActions(
      d,
      'restore',
      rows.map((r) => r.id),
    )
    const okCount = outcomes.filter((o) => o.ok).length
    const failedCount = outcomes.filter((o) => !o.ok).length
    expect(okCount).toBe(MANIFEST_BATCH_FLUSH_SIZE)
    expect(failedCount).toBe(2)
    expect(host.announceRestored).toHaveBeenCalledTimes(1)
    const announced = host.announceRestored.mock.calls[0]?.[0] ?? []
    expect(announced).toHaveLength(MANIFEST_BATCH_FLUSH_SIZE)
    expect(await manifest.list()).toHaveLength(2)
  })
})
