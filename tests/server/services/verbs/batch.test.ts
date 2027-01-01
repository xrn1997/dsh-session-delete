/** 批量写入的去重保序、幂等、逐条回执、批尾通告与进度。 */
import zlib from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { applyActions, runPurgeBatch } from '../../../../src/server/services/verbs/batch.js'
import { executeRemoval, groupRevisions } from '../../../../src/server/services/verbs/permanent-removal.js'
import { createShrinkingView } from '../../../../src/server/services/trash/groups.js'
import { readWriteProgress } from '../../../../src/server/services/verbs/write-progress.js'
import { ATTACHMENT_CLEANUP_SCHEMA } from '../../../../src/shared/apply-values.js'
import { FAILURE_DETAILS_ATTACHMENTS_KEY } from '../../../../src/shared/wire.js'
import { attachmentPathOf } from '../../../../src/server/services/trash/attachments.js'
import type { DeleteDeps } from '../../../../src/server/deps.js'
import type { SessionIdentity, SubagentMember } from '../../../../src/server/adapters/ports/host-port.js'
import type { TrashLedger } from '../../../../src/server/services/trash/ledger.js'
import { MANIFEST_BATCH_FLUSH_SIZE } from '../../../../src/server/services/trash/manifest.js'
import {
  makeEntryId,
  sessionDirForId,
  trashDirOf,
  type TrashEntry,
} from '../../../../src/server/services/trash/entry.js'
import { createFakeDeps } from '../../../support/fake-deps.js'
import { trashEntry } from '../../../support/world.js'
import { confirmedRevisions, cleanOrphans } from '../../../support/purge.js'
import { failBatchRemove } from '../../../support/memory-manifest.js'

async function purge(deps: DeleteDeps, ids: readonly string[]) {
  return applyActions(deps, 'purge', ids, { purgeRevisions: await confirmedRevisions(deps, ids) })
}

const NOW = Date.UTC(2026, 8, 30, 13, 5, 0)

const parent: TrashEntry = trashEntry(makeEntryId(NOW, 'session-parent'), {
  sessionId: 'session-parent',
  deletedAt: NOW,
  title: '父',
  sizeBytes: 10,
})
const kid: TrashEntry = {
  ...parent,
  id: makeEntryId(NOW, 'session-kid'),
  sessionId: 'session-kid',
  title: '孩',
  parentEntryId: parent.id,
}

/** 清册读/写的次数要能被数：包一层计数，其余照旧委给内存清单。`raw()` 不算「一次真相读」，不计数。 */
function counting(manifest: TrashLedger): TrashLedger & {
  reads(): number
  writes(): { readonly adds: number; readonly batchAdds: number; readonly flushes: number }
} {
  let reads = 0
  let adds = 0
  let batchAdds = 0
  let flushes = 0
  return {
    ...manifest,
    reads: () => reads,
    writes: () => ({ adds, batchAdds, flushes }),
    list: async () => {
      reads += 1
      return await manifest.raw()
    },
    add: (entry) => {
      adds += 1
      return manifest.add(entry)
    },
    beginBatch: (options) => {
      const batch = manifest.beginBatch(options)
      return {
        add: (entry, onFailure) => {
          batchAdds += 1
          return batch.add(entry, onFailure)
        },
        remove: (id, onFailure) => batch.remove(id, onFailure),
        cancelRemove: (id) => batch.cancelRemove(id),
        discard: (id, mode) => batch.discard(id, mode),
        discardMany: (ids) => batch.discardMany(ids),
        flush: () => {
          flushes += 1
          return batch.flush()
        },
        takeCommittedRemoves: () => batch.takeCommittedRemoves(),
      }
    },
  }
}

function world(
  seed: TrashEntry[],
  over: {
    corpus?: readonly SessionIdentity[]
    members?: Record<string, readonly SubagentMember[] | undefined> | undefined
    membersAvailable?: boolean
    workspaceOf?: ((sessionId: string) => string | undefined) | undefined
  } = {},
) {
  const made = createFakeDeps({
    seed,
    now: NOW,
    fs: { size: 0 },
    corpus: over.corpus,
    members: over.members,
    membersAvailable: over.membersAvailable,
    workspaceOf: over.workspaceOf,
  })
  const ledger = counting(made.ledger)
  const deps: DeleteDeps = { ...made.deps, ledger }
  return { deps, host: made.host, fs: made.fs, manifest: ledger }
}

describe('批量层 · 一条 id 一条结果', () => {
  it('内部入口也拒绝缺少版本的永久删除，不摘归档或清册', async () => {
    const { deps, fs, host, manifest } = world([parent])
    await expect(applyActions(deps, 'purge', [parent.id])).rejects.toMatchObject({ code: 'sessiondelete/not-found' })
    expect(host.unarchive).not.toHaveBeenCalled()
    expect(fs.removeDir).not.toHaveBeenCalled()
    expect(await manifest.raw()).toEqual([parent])
  })

  it('输入去重且保持顺序：重复 id 只出现一次', async () => {
    const { deps } = world([parent])
    const outcomes = await purge(deps, [parent.id, parent.id])
    expect(outcomes.map((item) => item.id)).toEqual([parent.id])
    expect(outcomes).toHaveLength(1)
  })

  it('一条失败不传染下一条：成功的照回值，失败的带原文码', async () => {
    const { deps } = world([parent])
    const outcomes = await purge(deps, [parent.id, 'ghost'])
    expect(outcomes).toHaveLength(2)
    expect(outcomes[0]).toMatchObject({ id: parent.id, ok: true })
    expect(outcomes[1]).toMatchObject({ id: 'ghost', ok: false, error: { code: 'sessiondelete/trash-empty' } })
  })

  it('count 是**整批一次**宿主调用，不是每条一次', async () => {
    const { deps, host } = world([parent])
    host.subagentMembersOf.mockImplementation(async (ids: readonly string[]) => ({
      available: true as const,
      value: Object.fromEntries(
        ids.map((id) => [
          id,
          [
            { sessionId: `${id}-1`, projectDir: '--p--' },
            { sessionId: `${id}-2`, projectDir: '--p--' },
          ],
        ]),
      ),
    }))
    const outcomes = await applyActions(deps, 'count', ['a', 'b', 'c'])
    expect(outcomes.map((item) => (item.ok ? item.value : null))).toEqual([2, 2, 2])
    expect(host.subagentMembersOf).toHaveBeenCalledTimes(1)
  })

  it('count 在语料看不见（available:false）时整批回 0，不失败', async () => {
    const { deps, host } = world([parent])
    host.subagentMembersOf.mockResolvedValue({ available: false })
    const outcomes = await applyActions(deps, 'count', ['a', 'b'])
    expect(outcomes.map((item) => (item.ok ? item.value : null))).toEqual([0, 0])
    expect(host.subagentMembersOf).toHaveBeenCalledTimes(1)
  })
})

describe('批量层 · 已被同批前一条带走 = 幂等成功', () => {
  it('restore：先恢复组根，再点它的孩子 ⇒ 孩子那条是 no-op（值 null），不算失败', async () => {
    const { deps } = world([parent, kid])
    const outcomes = await applyActions(deps, 'restore', [parent.id, kid.id])
    expect(outcomes.map((item) => item.ok)).toEqual([true, true])
    expect(outcomes[1]).toMatchObject({ ok: true, value: null })
  })

  it('restore：一批只会**发一次**通告，且带的是整组的会话 id', async () => {
    const { deps, host } = world([parent, kid])
    await applyActions(deps, 'restore', [parent.id, kid.id])
    expect(host.announceRestored).toHaveBeenCalledTimes(1)
    expect(host.announceRestored.mock.calls[0]?.[0]).toEqual(['session-parent', 'session-kid'])
  })

  it('restore：坏清册 id 只失败自己这一组，不在调度期中断整批', async () => {
    const badKid = { ...kid, id: 'not-an-entry-id' }
    const solo = { ...parent, id: makeEntryId(NOW, 'solo'), sessionId: 'solo', title: '独条' }
    const { deps } = world([parent, badKid, solo])
    const outcomes = await applyActions(deps, 'restore', [parent.id, solo.id])
    expect(outcomes[0]).toMatchObject({ ok: false, error: { code: 'sessiondelete/io' } })
    expect(outcomes[1]).toMatchObject({ ok: true, value: solo })
  })

  it('delete：同批第二个孩子是幂等 no-op（值 null）——同批已带走集从动词结果长出', async () => {
    const { deps, host, manifest } = world([])
    host.subagentMembersOf.mockImplementation(async (ids: readonly string[]) => ({
      available: true as const,
      value: Object.fromEntries(
        ids.map((id) => [id, id === 'session-parent' ? [{ sessionId: 'session-kid', projectDir: '--p--' }] : []]),
      ),
    }))
    const outcomes = await applyActions(deps, 'delete', ['session-parent', 'session-kid'])
    expect(outcomes.map((item) => item.ok)).toEqual([true, true])
    expect(outcomes[1]).toMatchObject({ ok: true, value: null })
    expect(manifest.reads()).toBe(0)
  })

  it('delete：批量搬移的清册写走批内缓冲——N 条只 flush 一次，不逐条写清册', async () => {
    const { deps, manifest } = world([])
    const ids = Array.from({ length: 10 }, (_, index) => `session-batch-${index}`)
    const outcomes = await applyActions(deps, 'delete', ids)
    expect(outcomes.every((item) => item.ok)).toBe(true)
    expect(manifest.writes()).toEqual({ adds: 0, batchAdds: 10, flushes: 1 })
  })

  it('delete：可见会话的批量离场通告攒到批尾一次发；单条仍立即通告', async () => {
    // 根条目可能出现在工作区、未分组或归档视图；批尾合并发 removed，单条立即发。
    const batchWorld = world([], { workspaceOf: () => 'ws-1' })
    const announceMany = vi.spyOn(batchWorld.deps.presence, 'announceRemovedMany')
    const ids = Array.from({ length: 5 }, (_, index) => `session-gone-${index}`)
    await applyActions(batchWorld.deps, 'delete', ids)
    expect(announceMany).toHaveBeenCalledTimes(1)
    expect([...(announceMany.mock.calls[0]?.[0] ?? [])].sort()).toEqual([...ids].sort())
    expect(batchWorld.host.announceRemoved).toHaveBeenCalledTimes(5)

    const singleWorld = world([], { workspaceOf: () => 'ws-1' })
    const singleAnnounceMany = vi.spyOn(singleWorld.deps.presence, 'announceRemovedMany')
    await applyActions(singleWorld.deps, 'delete', ['session-one'])
    expect(singleAnnounceMany).not.toHaveBeenCalled()
    expect(singleWorld.host.announceRemoved).toHaveBeenCalledTimes(1)
  })

  it('delete：批量移入的根条目未归属或已归档也要发 removed；随父子会话不单独发', async () => {
    const { deps, host } = world([], { workspaceOf: () => undefined })
    host.isArchived.mockImplementation(async (id) => id === 'session-archived')
    host.subagentMembersOf.mockImplementation(async (ids: readonly string[]) => ({
      available: true as const,
      value: Object.fromEntries(
        ids.map((id) => [id, id === 'session-parent' ? [{ sessionId: 'session-kid', projectDir: '--p--' }] : []]),
      ),
    }))
    const outcomes = await applyActions(deps, 'delete', ['session-unowned', 'session-archived', 'session-parent'])
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true)
    expect(host.announceRemoved.mock.calls.map(([id]) => id).sort()).toEqual([
      'session-archived',
      'session-parent',
      'session-unowned',
    ])
  })

  it('delete：批尾写失败不回退先前成功的独立段，回执、清册和离场通告相符', async () => {
    const { deps, manifest, host } = createFakeDeps({ now: NOW, fs: { size: 0 }, workspaceOf: 'ws-1' })
    const addMany = manifest.addMany
    vi.spyOn(manifest, 'addMany').mockImplementation(async (entries) => {
      if (entries.length < MANIFEST_BATCH_FLUSH_SIZE) throw new Error('尾段失败')
      await addMany(entries)
    })
    const ids = Array.from({ length: MANIFEST_BATCH_FLUSH_SIZE + 2 }, (_, i) => `session-x-${i}`)
    const result = await applyActions(deps, 'delete', ids)
    const committed = result
      .filter((row) => row.ok)
      .map((row) => row.id)
      .sort()
    expect(committed).toHaveLength(MANIFEST_BATCH_FLUSH_SIZE)
    expect((await manifest.list()).map((row) => row.sessionId).sort()).toEqual(committed)
    expect(host.announceRemoved.mock.calls.map(([id]) => id).sort()).toEqual(committed)
  })

  it('delete：父子跨越分块，尾块写后报错时连同已提交的前块撤回，明确选中的孩子也回失败', async () => {
    const kids = Array.from({ length: MANIFEST_BATCH_FLUSH_SIZE }, (_, i) => ({
      sessionId: `session-child-${i}`,
      projectDir: '--p--',
    }))
    const { deps, manifest, host, fs } = createFakeDeps({
      now: NOW,
      projectDirOf: '--p--',
      workspaceOf: 'ws-1',
      members: { 'session-parent': kids },
    })
    const addMany = manifest.addMany
    vi.spyOn(manifest, 'addMany').mockImplementation(async (entries) => {
      await addMany(entries)
      if (entries.length === 1) throw new Error('写入后确认失败')
    })
    const drop = vi.spyOn(manifest, 'removeMany')
    const single = vi.spyOn(manifest, 'remove')
    const result = await applyActions(deps, 'delete', ['session-parent', 'session-child-0'])
    expect(result.map((row) => row.ok)).toEqual([false, false])
    expect(await manifest.list()).toEqual([])
    expect(drop).toHaveBeenCalledTimes(1)
    expect(single).not.toHaveBeenCalled()
    expect(host.announceRemoved).not.toHaveBeenCalled()
    expect(host.attach).toHaveBeenCalledTimes(kids.length + 1)
    for (const id of ['session-parent', ...kids.map((kid) => kid.sessionId)]) {
      expect(await fs.exists(sessionDirForId('--p--', id, deps.home))).toBe(true)
    }
  })

  it('delete：批尾补偿摘行也失败时，保留原始失败和补偿失败两层原因', async () => {
    const { deps, manifest } = createFakeDeps({ now: NOW, workspaceOf: 'ws-1' })
    vi.spyOn(manifest, 'addMany').mockRejectedValueOnce(new Error('登记中断'))
    vi.spyOn(manifest, 'removeMany').mockRejectedValueOnce(new Error('摘行中断'))
    const result = await applyActions(deps, 'delete', ['session-a', 'session-b'])
    for (const row of result) {
      if (row.ok) throw new Error('提交失败不能报成功')
      expect(row.error.message).toContain('登记中断')
      expect(row.error.details).toMatchObject({ rollbackFailures: [expect.stringContaining('摘行中断')] })
    }
  })

  it('幽灵 id 不是"被带走"：原始快照里本来就认不出 ⇒ 照样响亮失败', async () => {
    const { deps } = world([parent])
    const outcomes = await purge(deps, ['ghost'])
    expect(outcomes[0]).toMatchObject({ ok: false, error: { code: 'sessiondelete/trash-empty' } })
  })
})

describe('批量层 · 清册只读一次', () => {
  it('restore 一批 N 条：批量层读一次，动词用的是那份**只读**快照', async () => {
    // solo 是根行：清册那一行的「没有父」就是**不建这个键**（键的缺席承载语义，见 `src/server/services/trash/entry.ts`
    // 的 parentEntryId 条），所以这里不往那一格写 undefined。
    const solo: TrashEntry = { ...parent, id: makeEntryId(NOW, 'solo'), sessionId: 'solo' }
    const { deps, manifest } = world([parent, kid, solo])
    const spy = vi.spyOn(manifest, 'list')
    await applyActions(deps, 'restore', [parent.id, makeEntryId(NOW, 'solo')])
    // 一次来自批量层（原始快照），动词不再自己各读一遍
    expect(spy).toHaveBeenCalledTimes(1)
    expect(manifest.reads()).toBe(1)
  })

  it('purge 一批 N 条：批量层读一次，清册作用域用的是那份**只读**快照', async () => {
    const { deps, manifest } = world([parent, kid])
    const spy = vi.spyOn(manifest, 'list')
    await purge(deps, [parent.id, kid.id])
    // 一次来自批量层（原始快照），scope 的选组与收缩都在这份快照上，不再读第二遍
    expect(spy).toHaveBeenCalledTimes(1)
    expect(manifest.reads()).toBe(1)
  })
})

describe('批量层 · unarchive（归档档的解除归档）', () => {
  it('unarchive：幂等——未归档的 id 也是成功 1（宿主 unarchiveSession 是 no-op）', async () => {
    const { deps, host } = world([parent])
    host.unarchive.mockResolvedValue(undefined)
    const outcomes = await applyActions(deps, 'unarchive', ['never-archived'])
    expect(outcomes).toEqual([{ id: 'never-archived', action: 'unarchive', ok: true, value: 1 }])
  })
})

// carried 预裁决 + 第二波补跑 + 批内有界并发：预判只管调度（fresh 进波次 1 有界并发、carried 挂第二波），
// 实况为准（载体真带走了回幂等支，没带走就补跑）；信封按输入序落位，值不因乱序完成而串位。
describe('批量层 · carried 预裁决 + 第二波补跑 + 批内有界并发', () => {
  const kidMember = { sessionId: 'session-kid', projectDir: '--p--' }

  it('① 父+子同批删除 ⇒ 子回 null（幂等）且孩子的目录只搬一次', async () => {
    const { deps, fs } = world([], { members: { 'session-parent': [kidMember] } })
    const outcomes = await applyActions(deps, 'delete', ['session-parent', 'session-kid'])
    expect(outcomes.map((item) => item.ok)).toEqual([true, true])
    // 载体成功 ⇒ 幂等 null（不是报错、不是自己的信封）
    expect(outcomes[1]).toMatchObject({ ok: true, value: null })
    const kidMoves = fs.rename.mock.calls.filter((call) => call.some((p) => p.includes('session-kid')))
    expect(kidMoves).toHaveLength(1)
  })

  it('② delete：载体（父）执行失败 ⇒ 子在第二波被搬走、回自己的成功信封（不是幂等 null）', async () => {
    const { deps, host, fs } = world([], { members: { 'session-parent': [kidMember] } })
    host.detach = vi.fn(async (id: string) => {
      if (id === 'session-parent') throw new Error('摘账本失败')
    })
    const outcomes = await applyActions(deps, 'delete', ['session-parent', 'session-kid'])
    expect(outcomes[0]).toMatchObject({ ok: false })
    // 载体没带走 ⇒ 转 fresh 补跑：回它自己的成功信封
    expect(outcomes[1]).toMatchObject({ ok: true, value: { sessionId: 'session-kid' } })
    const kidMoves = fs.rename.mock.calls.filter((call) => call.some((p) => p.includes('session-kid')))
    expect(kidMoves).toHaveLength(1)
  })

  it('父目录删除失败时，已删孩子只在父回执中计量，第二波不再删', async () => {
    const { deps, fs, manifest } = world([parent, kid])
    let progress
    const remove = fs.removeDir.getMockImplementation()
    if (!remove) throw new Error('缺少虚拟目录实现')
    fs.removeDir.mockImplementation(async (dir, scope) => {
      if (dir === trashDirOf(parent.id, deps.home)) throw new Error('父目录正被占用')
      progress = readWriteProgress()
      await remove(dir, scope)
    })
    const outcomes = await purge(deps, [parent.id, kid.id])
    expect(outcomes[0]).toMatchObject({ ok: false, error: { code: 'sessiondelete/io', details: { removed: 1 } } })
    expect(progress).toMatchObject({ status: 'running', done: 0, total: 2 })
    expect(outcomes[1]).toMatchObject({ ok: true, value: { removed: 0 } })
    expect(await manifest.list()).toEqual([parent])
    expect(await fs.exists(trashDirOf(kid.id, deps.home))).toBe(false)
  })

  it('restore 的父目录改名失败，第二波只恢复并通告子会话', async () => {
    const { deps, host, fs } = world([parent, kid])
    // 多条恢复走批内清册缓冲；成员级失败仍按成员发生在更早的 journal 步上（目录搬回失败）。
    fs.rename.mockImplementation(async (from: string) => {
      if (from.includes(parent.id)) throw new Error('boom')
    })
    const outcomes = await applyActions(deps, 'restore', [parent.id, kid.id])
    expect(outcomes[0]).toMatchObject({ ok: false, error: { code: 'sessiondelete/io' } })
    // 载体失败没 take ⇒ 第二波按**当前视图**重裁成 fresh、带组补跑：回孩子自己的成功信封（不是幂等 null）
    expect(outcomes[1]).toMatchObject({ ok: true, value: { sessionId: 'session-kid' } })
    const kidMoves = fs.rename.mock.calls.filter((call) => call.some((p) => p.includes('session-kid')))
    expect(kidMoves).toHaveLength(1)
    // 批尾通告是跨波次汇的名单：失败载体那组的会话 id 不进名单（不能骗宿主说它回来了），
    // 第二波补跑回来的孩子必须进——否则它在宿主里隐身到重连
    expect(host.announceRestored).toHaveBeenCalledTimes(1)
    expect(host.announceRestored.mock.calls[0]?.[0]).toEqual(['session-kid'])
  })
})
// per-id 附件读数合成（批级尾 → 逐条信封）：`byGroup` 按**组归属**拆回各条——ok 支挂自己的成功回执，
// 失败支挂自己 `error.details` 的同一格（对象读数不冒领别的条的回执），carried 幂等支不带 `attachments`
// （缺席与 0 是两件事）。批内各 id 的读数（成功回执 + 失败 details）相加 = 尾 run 的合计（对象单归属），
// 客户端「按批相加」的归并不动。
describe('批量层 · per-id 附件读数合成（批级尾拆回）', () => {
  const HOME = '/h'
  const LOG = 'session.v4.jsonl.zstd'
  const IMAGE_A = `sha256:${'a'.repeat(64)}`
  const IMAGE_B = `sha256:${'b'.repeat(64)}`
  const IMAGE_C = `sha256:${'c'.repeat(64)}`
  const imagePath = (id: string) => attachmentPathOf(HOME, 'image', id)
  const logWith = (sessionId: string, id: string) =>
    zlib.zstdCompressSync(
      Buffer.from(
        `${JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1, cwd: 'C:/p' })}\n` +
          `${JSON.stringify({
            type: 'user/message',
            time: 2,
            data: {
              source: { kind: 'user' },
              content: [
                {
                  type: 'image',
                  attachment: { attachmentId: id, mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
                },
              ],
            },
          })}\n`,
        'utf8',
      ),
    )
  const rowOf = (name: string): TrashEntry =>
    trashEntry(makeEntryId(NOW, `session-${name}`), { sessionId: `session-${name}`, deletedAt: NOW })

  /** 「每条回收站目录各引用一张独占图」的盘上世界：目录真删（写口落墓碑）引用才消失。
   *  `images` 按回收站目录给图 id，`objectSizes` 按对象路径给字节；`over.members` 喂盘上残离子会话。 */
  function imageWorld(
    seed: readonly TrashEntry[],
    images: Readonly<Record<string, string>>,
    objectSizes: Readonly<Record<string, number>>,
    over: { members?: Record<string, readonly SubagentMember[] | undefined> } = {},
  ) {
    const made = world([...seed], over)
    made.fs.listDirs.mockImplementation(async (p: string) => {
      if (p !== `${HOME}/session-trash`) return []
      const out: string[] = []
      for (const dir of Object.keys(images)) {
        if (await made.fs.exists(dir)) out.push(dir.slice(dir.lastIndexOf('/') + 1))
      }
      return out
    })
    made.fs.listFiles.mockImplementation(async (p: string) => (images[p] === undefined ? [] : [LOG]))
    made.fs.readFile.mockImplementation(async (p: string) => {
      const dir = p.slice(0, p.lastIndexOf('/'))
      const id = images[dir]
      if (id === undefined) throw new Error(`no fixture for ${p}`)
      const row = seed.find((entry) => trashDirOf(entry.id, HOME) === dir)
      return logWith(row?.sessionId ?? dir.slice(dir.lastIndexOf('/') + 1), id)
    })
    made.fs.statFile.mockImplementation(async (p: string) => ({ size: objectSizes[p] ?? 0 }))
    return made
  }

  it('两组各自独占的图片拆回各自的 attachments（byGroup 拆回）', async () => {
    const rowA = rowOf('a')
    const rowB = rowOf('b')
    const dirA = trashDirOf(rowA.id, HOME)
    const dirB = trashDirOf(rowB.id, HOME)
    const made = imageWorld(
      [rowA, rowB],
      { [dirA]: IMAGE_A, [dirB]: IMAGE_B },
      { [imagePath(IMAGE_A)]: 7, [imagePath(IMAGE_B)]: 8 },
    )
    const outcomes = await purge(made.deps, [rowA.id, rowB.id])
    expect(outcomes.map((item) => (item.ok ? item.value : null))).toEqual([
      { removed: 1, freedBytes: 0, attachments: { removed: 1, freedBytes: 7, failed: 0 } },
      { removed: 1, freedBytes: 0, attachments: { removed: 1, freedBytes: 8, failed: 0 } },
    ])
  })

  it('失败组的对象读数挂回自己失败条的 details，不冒领成功行回执（附件只随永久删除清，失败路径不泄漏）', async () => {
    const rowA = rowOf('a')
    const rowB = rowOf('b')
    const dirA = trashDirOf(rowA.id, HOME)
    const dirB = trashDirOf(rowB.id, HOME)
    const made = imageWorld(
      [rowA, rowB],
      { [dirA]: IMAGE_A, [dirB]: IMAGE_B },
      { [imagePath(IMAGE_A)]: 7, [imagePath(IMAGE_B)]: 8 },
    )
    // 组 A 删完目录、摘清册行才失败 ⇒ 目录已删、组失败：它的独占图仍随尾清掉，读数挂回 A 自己的失败 details。
    made.manifest.remove = vi.fn(async (id: string) => {
      if (id === rowA.id) throw new Error('boom')
    })
    const outcomes = await purge(made.deps, [rowA.id, rowB.id])
    expect(outcomes[0]).toMatchObject({
      ok: false,
      error: {
        code: 'sessiondelete/io',
        details: { removed: 1, failedSessionId: rowA.sessionId, attachments: { removed: 1, freedBytes: 7, failed: 0 } },
      },
    })
    // B 的回执只念自己那组的读数（1 件 / 8 字节），不替失败的 A 记账。
    expect(outcomes[1]).toMatchObject({ ok: true, value: { attachments: { removed: 1, freedBytes: 8, failed: 0 } } })
  })

  it('成功回执 + 失败 details 的读数相加 = 尾 run 的合计（客户端「按批相加」对得上）', async () => {
    const rowA = rowOf('a')
    const rowB = rowOf('b')
    const dirA = trashDirOf(rowA.id, HOME)
    const dirB = trashDirOf(rowB.id, HOME)
    const made = imageWorld(
      [rowA, rowB],
      { [dirA]: IMAGE_A, [dirB]: IMAGE_B },
      { [imagePath(IMAGE_A)]: 7, [imagePath(IMAGE_B)]: 8 },
    )
    // 两组行目录都真删掉、图随尾清掉；A 在摘自己的清册行时失败 ⇒ 读数按组归属一成功一失败。
    made.manifest.remove = vi.fn(async (id: string) => {
      if (id === rowA.id) throw new Error('boom')
    })
    const outcomes = await purge(made.deps, [rowA.id, rowB.id])
    expect(outcomes.map((item) => item.ok)).toEqual([false, true])
    // 两半都从信封现读：成功支 `value.attachments`、失败支 `details.attachments`（同一格名、同 schema）。
    const totals = { removed: 0, freedBytes: 0, failed: 0 }
    for (const outcome of outcomes) {
      const raw = !outcome.ok
        ? outcome.error.details?.[FAILURE_DETAILS_ATTACHMENTS_KEY]
        : outcome.action === 'purge'
          ? outcome.value.attachments
          : undefined
      if (!ATTACHMENT_CLEANUP_SCHEMA.safeParse(raw).success) throw new Error('信封缺附件读数')
      totals.removed += ATTACHMENT_CLEANUP_SCHEMA.parse(raw).removed
      totals.freedBytes += ATTACHMENT_CLEANUP_SCHEMA.parse(raw).freedBytes
      totals.failed += ATTACHMENT_CLEANUP_SCHEMA.parse(raw).failed
    }
    // 尾 run 的合计 = 两张独占图（7 + 8 字节）；客户端按批相加拿到的是同一份总量。
    expect(totals).toEqual({ removed: 2, freedBytes: 15, failed: 0 })
  })

  it('carried 幂等支不带 attachments：缺席与 0 是两件事', async () => {
    const { deps } = world([parent, kid])
    const outcomes = await purge(deps, [parent.id, kid.id])
    expect(outcomes[1]).toEqual({ id: kid.id, action: 'purge', ok: true, value: { removed: 0, freedBytes: 0 } })
  })

  it('父子目录均已删除但清册写失败时，独占附件计入失败回执，补跑不得重复计数', async () => {
    const dirP = trashDirOf(parent.id, HOME)
    const dirK = trashDirOf(kid.id, HOME)
    const made = imageWorld(
      [parent, kid],
      { [dirP]: IMAGE_A, [dirK]: IMAGE_B },
      {
        [imagePath(IMAGE_A)]: 7,
        [imagePath(IMAGE_B)]: 8,
      },
    )
    failBatchRemove(made.manifest, (id) => id === parent.id)
    const outcomes = await purge(made.deps, [parent.id, kid.id])
    expect(outcomes[0]).toMatchObject({
      ok: false,
      error: { details: { removed: 2, attachments: { removed: 2, freedBytes: 15, failed: 0 } } },
    })
    expect(outcomes[1]).toMatchObject({ ok: true, value: { removed: 0, freedBytes: 0 } })
    expect(made.fs.removeDir).toHaveBeenCalledTimes(2)
    expect(made.fs.removeFile).toHaveBeenCalledTimes(2)
  })

  it('载体计划期被闸拒 ⇒ 残离子会话目录也进过批级扫描：第二波补跑删掉的目录不泄漏独占图', async () => {
    const dirP = trashDirOf(parent.id, HOME)
    const dirK = trashDirOf(kid.id, HOME)
    const stranded = { sessionId: 'session-stranded', projectDir: '--p--' }
    const dirS = sessionDirForId('--p--', 'session-stranded', HOME)
    const made = imageWorld(
      [parent, kid],
      { [dirP]: IMAGE_A, [dirK]: IMAGE_B, [dirS]: IMAGE_C },
      { [imagePath(IMAGE_A)]: 7, [imagePath(IMAGE_B)]: 8, [imagePath(IMAGE_C)]: 9 },
      { members: { 'session-kid': [stranded] } },
    )
    // 计划期活体准入只拒一次（父在跑）：载体计划失败；第二波重试时闸已放行，补跑（孩子那一组）会删孩子的目录
    // 与它盘上残留的子会话目录——后者不是清册行目录，只有挂起条目的补扫面能把它带进批级扫描。
    let firstLive = true
    made.host.isLive = vi.fn(async (id: string) => {
      if (id !== 'session-parent' || !firstLive) return false
      firstLive = false
      return true
    })
    const outcomes = await purge(made.deps, [parent.id, kid.id])
    expect(outcomes[0]).toMatchObject({ ok: false, error: { code: 'sessiondelete/live' } })
    expect(outcomes[1]).toMatchObject({ ok: true })
    // 孩子的目录图 B 与残离子会话目录图 C 都随尾清掉；父目录还在、图 A 不许动（没删掉的目录不泄漏也不误删）。
    expect(made.fs.removeFile).toHaveBeenCalledTimes(2)
    expect(made.fs.removeFile).toHaveBeenCalledWith(imagePath(IMAGE_C))
    expect(made.fs.removeFile).not.toHaveBeenCalledWith(imagePath(IMAGE_A))
    expect(outcomes[1]).toMatchObject({ ok: true, value: { attachments: { removed: 2, freedBytes: 17, failed: 0 } } })
  })

  it('扫描期读不出挂起条目的盘上后代 ⇒ 该组第二波补跑判失败（宁可不删，也不留孤儿附件）', async () => {
    const dirK = trashDirOf(kid.id, HOME)
    const stranded = { sessionId: 'session-stranded', projectDir: '--p--' }
    const dirS = sessionDirForId('--p--', 'session-stranded', HOME)
    const made = imageWorld(
      [parent, kid],
      { [dirK]: IMAGE_B, [dirS]: IMAGE_C },
      { [imagePath(IMAGE_B)]: 8, [imagePath(IMAGE_C)]: 9 },
      { members: { 'session-kid': [stranded] } },
    )
    // 计划期活体只拒一次（父在跑）；批级扫描读挂起条目的盘上后代时抛（第 2 次读）——第二波即便能重试成功也不许删。
    made.host.isLive.mockImplementation(async (id) => id === parent.sessionId)
    const members = made.host.subagentMembersOf.getMockImplementation()
    if (!members) throw new Error('缺少语料实现')
    made.host.subagentMembersOf.mockImplementation(async (ids) => {
      if (!ids.includes(parent.sessionId) && ids.includes(kid.sessionId)) throw new Error('子会话语料读不出')
      return members(ids)
    })
    const outcomes = await purge(made.deps, [parent.id, kid.id])
    expect(outcomes[0]).toMatchObject({ ok: false, error: { code: 'sessiondelete/live' } })
    // 扫描面不完整 ⇒ 补跑失败、目录一个都不动：留给人重试，不能制造孤儿附件。
    expect(outcomes[1]).toMatchObject({ ok: false, error: { code: 'sessiondelete/io' } })
    expect(made.fs.removeFile).not.toHaveBeenCalled()
  })

  it('第二波重规划长出扫描后新目录 ⇒ 补跑失败，不能删掉没进过附件候选面的目录', async () => {
    const dirP = trashDirOf(parent.id, HOME)
    const dirK = trashDirOf(kid.id, HOME)
    const stranded = { sessionId: 'session-stranded', projectDir: '--p--' }
    const dirS = sessionDirForId('--p--', 'session-stranded', HOME)
    const made = imageWorld(
      [parent, kid],
      { [dirP]: IMAGE_A, [dirK]: IMAGE_B, [dirS]: IMAGE_C },
      { [imagePath(IMAGE_A)]: 7, [imagePath(IMAGE_B)]: 8, [imagePath(IMAGE_C)]: 9 },
    )
    made.host.unarchive.mockImplementation(async (id) => {
      if (id !== parent.sessionId) return
      made.host.subagentMembersOf.mockResolvedValue({ available: true, value: { [kid.sessionId]: [stranded] } })
      throw new Error('父会话取消归档失败')
    })
    const outcomes = await purge(made.deps, [parent.id, kid.id])
    expect(outcomes[0]).toMatchObject({ ok: false, error: { code: 'sessiondelete/io' } })
    expect(outcomes[1]).toMatchObject({ ok: false, error: { code: 'sessiondelete/not-found' } })
    expect(made.fs.removeDir).not.toHaveBeenCalled()
    expect(made.fs.removeFile).not.toHaveBeenCalledWith(imagePath(IMAGE_C))
  })

  it('确认后子目录丢失时，父组与单独补跑都保留剩余记录和附件', async () => {
    const dirP = trashDirOf(parent.id, HOME)
    const dirK = trashDirOf(kid.id, HOME)
    const made = imageWorld(
      [parent, kid],
      { [dirP]: IMAGE_A, [dirK]: IMAGE_B },
      { [imagePath(IMAGE_A)]: 7, [imagePath(IMAGE_B)]: 8 },
    )
    const ids = [parent.id, kid.id]
    const purgeRevisions = await confirmedRevisions(made.deps, ids)
    await made.fs.removeDir(dirK, { home: HOME, identity: dirK })
    made.fs.removeDir.mockClear()
    const outcomes = await applyActions(made.deps, 'purge', ids, { purgeRevisions })
    expect(outcomes).toMatchObject(ids.map((id) => ({ id, ok: false, error: { code: 'sessiondelete/not-found' } })))
    expect(made.fs.removeDir).not.toHaveBeenCalled()
    expect(made.host.unarchive).not.toHaveBeenCalled()
    expect(made.fs.removeFile).not.toHaveBeenCalled()
  })

  it('孤儿清理：扫描时缺席的成员目录在补跑前出现 ⇒ 第二波失败，不删未扫描目录', async () => {
    const rootA = { sessionId: 'session-orphan-a', projectDir: '--p--', title: '甲', updatedAt: 1, bytes: 0 }
    const rootR = { sessionId: 'session-orphan-r', projectDir: '--p--', title: '乙', updatedAt: 1, bytes: 0 }
    const dirA = sessionDirForId('--p--', rootA.sessionId, HOME)
    const dirR = sessionDirForId('--p--', rootR.sessionId, HOME)
    const made = imageWorld(
      [],
      { [dirA]: IMAGE_A, [dirR]: IMAGE_B },
      {
        [imagePath(IMAGE_A)]: 7,
        [imagePath(IMAGE_B)]: 8,
      },
    )
    const originalExists = made.fs.exists.getMockImplementation()
    const read = made.fs.readFile.getMockImplementation()
    if (!originalExists || !read) throw new Error('假件缺少目录读实现')
    let rootPresent = false
    made.host.listSessions.mockResolvedValue({
      available: true,
      value: [
        { ...rootA, subagent: true, parentSessionId: 'session-dead-a' },
        { ...rootR, subagent: true, parentSessionId: 'session-dead-r' },
      ],
    })
    made.fs.exists.mockImplementation(async (p: string) => (p === dirR ? rootPresent : await originalExists(p)))
    made.fs.readFile.mockImplementation(async (path) => {
      const bytes = await read(path)
      if (path.startsWith(dirA)) rootPresent = true
      return bytes
    })
    let liveChecks = 0
    made.host.isLive = vi.fn(async (id: string) => id === rootR.sessionId && liveChecks++ === 0)
    const outcomes = await cleanOrphans(made.deps, ['orphan-r', rootR.sessionId, 'orphan-a'])
    expect(outcomes[0]).toMatchObject({ ok: false, error: { code: 'sessiondelete/live' } })
    expect(outcomes[1]).toMatchObject({ ok: false, error: { code: 'sessiondelete/not-found' } })
    expect(outcomes[2]).toMatchObject({ ok: true })
    expect(made.fs.removeDir.mock.calls.some(([dir]) => dir === dirR)).toBe(false)
    expect(made.fs.removeFile).not.toHaveBeenCalledWith(imagePath(IMAGE_B))
  })

  it('孤儿清理：首条的计划被闸拒掉时，同根挂起条目的补跑目录也进批级扫描（独占图随尾清掉，不留孤儿）', async () => {
    const root = { sessionId: 'session-orphan', projectDir: '--p--', title: '无主', updatedAt: 1, bytes: 0 }
    const dirR = sessionDirForId('--p--', 'session-orphan', HOME)
    const made = imageWorld([], { [dirR]: IMAGE_A }, { [imagePath(IMAGE_A)]: 7 })
    made.host.listSessions.mockImplementation(async () => ({
      available: true,
      value: (await made.fs.exists(dirR)) ? [{ ...root, subagent: true, parentSessionId: 'session-dead' }] : [],
    }))
    // 计划期活体只拒一次：首条（`orphan`）的计划被闸拒掉 ⇒ 这一组的目录没进任何计划；同根挂起条目
    // （`session-orphan`）补跑时闸已放行、会删根目录——它目录里的独占图必须提前进扫描面（ADR-0070 决定 5），
    // 否则目录删了、图却没人清，只剩孤儿附件。
    let liveChecks = 0
    made.host.isLive = vi.fn(async (id: string) => id === 'session-orphan' && liveChecks++ === 0)
    const outcomes = await cleanOrphans(made.deps, ['orphan', 'session-orphan'])
    expect(outcomes[0]).toMatchObject({ ok: false, error: { code: 'sessiondelete/live' } })
    expect(outcomes[1]).toMatchObject({
      ok: true,
      value: { removed: 1, attachments: { removed: 1, freedBytes: 7, failed: 0 } },
    })
    expect(made.fs.removeFile).toHaveBeenCalledWith(imagePath(IMAGE_A))
  })

  // 逐组归因（ADR-0070 边界）：读不出是谁家目录的事，那句就上谁家的回执——挂到「有对象的组」
  // 是把 A 的故障写进 B 的账（串台），旧口径如此，这里钉新口径。
  it('skipped 逐组归因：候选日志读不出只落真正读不出的那一组的 ok 支', async () => {
    const rowA = rowOf('a')
    const rowB = rowOf('b')
    const dirA = trashDirOf(rowA.id, HOME)
    const dirB = trashDirOf(rowB.id, HOME)
    const made = world([rowA, rowB])
    // 组 A 的候选日志没有夹具 ⇒ 读不出（unreadableCandidatesByGroup 记 A）；组 B 的独占图照常进计划。
    made.fs.listDirs.mockImplementation(async (p: string) => (p === `${HOME}/session-trash` ? [rowA.id, rowB.id] : []))
    made.fs.listFiles.mockImplementation(async (p: string) => (p === dirA || p === dirB ? [LOG] : []))
    made.fs.readFile.mockImplementation(async (p: string) => {
      if (p === `${dirB}/${LOG}`) return logWith(rowB.sessionId, IMAGE_B)
      throw new Error(`no fixture for ${p}`)
    })
    made.fs.statFile.mockImplementation(async (p: string) => ({ size: p === imagePath(IMAGE_B) ? 8 : 0 }))
    const outcomes = await purge(made.deps, [rowA.id, rowB.id])
    const unreadable: unknown = expect.stringMatching(/1 个被删会话日志读不出/)
    expect(outcomes[0]).toEqual({
      id: rowA.id,
      action: 'purge',
      ok: true,
      value: {
        removed: 1,
        freedBytes: 0,
        attachments: {
          removed: 0,
          freedBytes: 0,
          failed: 0,
          skipped: unreadable,
          skipReasons: [{ raw: unreadable, text: { code: 'cleanup-logs', params: { count: 1 } } }],
        },
      },
    })
    // B 的扫描与对象都读得出：它的回执一个字都不多。
    expect(outcomes[1]).toMatchObject({
      ok: true,
      value: { attachments: { removed: 1, freedBytes: 8, failed: 0 } },
    })
    const second = outcomes[1]
    if (second?.ok !== true || second.action !== 'purge') throw new Error('第二条应当成功')
    expect(second.value.attachments).not.toHaveProperty('skipped')
  })

  it('对象 stat 读不出也只落归属组的 ok 支（单归属的逐组账）', async () => {
    const rowA = rowOf('a')
    const rowB = rowOf('b')
    const dirA = trashDirOf(rowA.id, HOME)
    const dirB = trashDirOf(rowB.id, HOME)
    const made = imageWorld([rowA, rowB], { [dirA]: IMAGE_A, [dirB]: IMAGE_B }, { [imagePath(IMAGE_B)]: 8 })
    // A 的对象 stat 抛权限错（不是"不在"）⇒ 这一件这次没敢删：原因只上 A 的回执。
    made.fs.statFile.mockImplementation(async (p: string) => {
      if (p === imagePath(IMAGE_A)) throw new Error('EACCES: stat')
      return { size: p === imagePath(IMAGE_B) ? 8 : 0 }
    })
    const outcomes = await purge(made.deps, [rowA.id, rowB.id])
    const unreadable: unknown = expect.stringMatching(/1 个附件对象读不出/)
    expect(outcomes[0]).toMatchObject({
      ok: true,
      value: { attachments: { removed: 0, freedBytes: 0, failed: 0, skipped: unreadable } },
    })
    const second = outcomes[1]
    expect(second).toMatchObject({ ok: true, value: { attachments: { removed: 1, freedBytes: 8, failed: 0 } } })
    if (second?.ok !== true || second.action !== 'purge') throw new Error('第二条应当成功')
    expect(second.value.attachments).not.toHaveProperty('skipped')
  })

  it('剩余引用源读不出（整体 skipped）⇒ 全部 ok 支挂同一句，原文不丢', async () => {
    const rowA = rowOf('a')
    const rowB = rowOf('b')
    const dirA = trashDirOf(rowA.id, HOME)
    const dirB = trashDirOf(rowB.id, HOME)
    const made = world([rowA, rowB])
    // 两条候选日志都在；剩余会话的日志读不出 ⇒ 整体 fail closed（谁都没进 entries，byGroup 空）。
    made.fs.listDirs.mockImplementation(async (p: string) =>
      p === `${HOME}/session-trash`
        ? [rowA.id, rowB.id]
        : p === `${HOME}/sessions`
          ? ['--p--']
          : p === `${HOME}/sessions/--p--`
            ? ['session-c']
            : [],
    )
    made.fs.listFiles.mockImplementation(async (p: string) =>
      p === dirA || p === dirB || p === `${HOME}/sessions/--p--/session-c` ? [LOG] : [],
    )
    made.fs.readFile.mockImplementation(async (p: string) => {
      if (p === `${dirA}/${LOG}`) return logWith(rowA.sessionId, IMAGE_A)
      if (p === `${dirB}/${LOG}`) return logWith(rowB.sessionId, IMAGE_B)
      throw new Error('EACCES: permission denied')
    })
    const outcomes = await purge(made.deps, [rowA.id, rowB.id])
    const reason: unknown = expect.stringMatching(/无法证明独占/)
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({
        ok: true,
        value: { attachments: { removed: 0, freedBytes: 0, failed: 0, skipped: reason } },
      })
    }
    expect(made.fs.removeFile).not.toHaveBeenCalled()
  })

  it('整批零 ok 支 ⇒ 读数按组挂回各自失败条的 details（不冒领、不丢）', async () => {
    const rowA = rowOf('a')
    const rowB = rowOf('b')
    const dirA = trashDirOf(rowA.id, HOME)
    const dirB = trashDirOf(rowB.id, HOME)
    const made = imageWorld(
      [rowA, rowB],
      { [dirA]: IMAGE_A, [dirB]: IMAGE_B },
      { [imagePath(IMAGE_A)]: 7, [imagePath(IMAGE_B)]: 8 },
    )
    // 两组都删完目录、摘清册行才失败 ⇒ 目录已删、读数有：各回各家的失败 details，不再是「无处挂」。
    made.manifest.remove = vi.fn(async () => {
      throw new Error('boom')
    })
    const outcomes = await purge(made.deps, [rowA.id, rowB.id])
    expect(outcomes.map((item) => item.ok)).toEqual([false, false])
    expect(outcomes[0]).toMatchObject({
      ok: false,
      error: { details: { attachments: { removed: 1, freedBytes: 7, failed: 0 } } },
    })
    expect(outcomes[1]).toMatchObject({
      ok: false,
      error: { details: { attachments: { removed: 1, freedBytes: 8, failed: 0 } } },
    })
  })

  it('部分失败时，失败组的候选日志读不出不串台到成功组回执', async () => {
    const rowA = rowOf('a')
    const rowB = rowOf('b')
    const dirA = trashDirOf(rowA.id, HOME)
    const dirB = trashDirOf(rowB.id, HOME)
    const made = imageWorld([rowA, rowB], { [dirA]: IMAGE_A, [dirB]: IMAGE_B }, { [imagePath(IMAGE_B)]: 8 })
    made.fs.listFiles.mockImplementation(async (p: string) => (p === dirA || p === dirB ? [LOG] : []))
    made.fs.readFile.mockImplementation(async (p: string) => {
      if (p === `${dirA}/${LOG}`) throw new Error('EACCES: permission denied')
      if (p === `${dirB}/${LOG}`) return logWith(rowB.sessionId, IMAGE_B)
      return Buffer.alloc(0)
    })
    made.manifest.remove = vi.fn(async (id: string) => {
      if (id === rowA.id) throw new Error('boom')
    })
    const outcomes = await purge(made.deps, [rowA.id, rowB.id])
    // A 自己的「读不出」原因挂回 A 的失败 details（fail-closed 原文不丢，也不串台到 B）。
    const unreadable: unknown = expect.stringMatching(/1 个被删会话日志读不出/)
    expect(outcomes[0]).toMatchObject({
      ok: false,
      error: { details: { attachments: { removed: 0, freedBytes: 0, failed: 0, skipped: unreadable } } },
    })
    const second = outcomes[1]
    expect(second).toMatchObject({
      ok: true,
      value: { attachments: { removed: 1, freedBytes: 8, failed: 0 } },
    })
    if (second?.ok !== true || second.action !== 'purge') throw new Error('第二条应当成功')
    expect(second.value.attachments).not.toHaveProperty('skipped')
  })

  it('全批证明失败（sharedSkipped）：只落到有候选图的组，不误挂 absent 失败条', async () => {
    const rowB = rowOf('b')
    const dirB = trashDirOf(rowB.id, HOME)
    const made = imageWorld([rowB], { [dirB]: IMAGE_B }, { [imagePath(IMAGE_B)]: 8 })
    made.fs.listDirs.mockImplementation(async (p: string) =>
      p === `${HOME}/session-trash`
        ? [rowB.id]
        : p === `${HOME}/sessions`
          ? ['--p--']
          : p === `${HOME}/sessions/--p--`
            ? ['session-c']
            : [],
    )
    made.fs.listFiles.mockImplementation(async (p: string) =>
      p === dirB || p === `${HOME}/sessions/--p--/session-c` ? [LOG] : [],
    )
    made.fs.readFile.mockImplementation(async (p: string) => {
      if (p === `${dirB}/${LOG}`) return logWith(rowB.sessionId, IMAGE_B)
      throw new Error('EACCES: permission denied')
    })
    const outcomes = await purge(made.deps, ['ghost-absent', rowB.id])
    expect(outcomes[0]).toMatchObject({ ok: false, error: { code: 'sessiondelete/trash-empty' } })
    expect(
      outcomes[0]?.ok === false ? outcomes[0].error.details?.[FAILURE_DETAILS_ATTACHMENTS_KEY] : undefined,
    ).toBeUndefined()
    const reason: unknown = expect.stringMatching(/无法证明独占/)
    expect(outcomes[1]).toMatchObject({
      ok: true,
      value: { attachments: { removed: 0, freedBytes: 0, failed: 0, skipped: reason } },
    })
  })
})

describe('回归 · 同批异形同根与先子后父不误抹未删子', () => {
  it('孤儿清理：同批传 [orphan, session-orphan] 只计划/执行一次，后者幂等 {0,0}；目录缺席时也不并发 unarchive', async () => {
    const root = { sessionId: 'session-orphan', projectDir: '--p--', title: '无主', updatedAt: 1, bytes: 0 }
    const made = world([], { corpus: [{ ...root, subagent: true, parentSessionId: 'session-dead' }] })
    made.fs.exists.mockResolvedValue(false)
    let activeUnarchive = 0
    let maxUnarchive = 0
    made.host.unarchive = vi.fn(async () => {
      activeUnarchive += 1
      maxUnarchive = Math.max(maxUnarchive, activeUnarchive)
      await Promise.resolve()
      activeUnarchive -= 1
    })
    const outcomes = await cleanOrphans(made.deps, ['orphan', 'session-orphan'])
    expect(outcomes).toEqual([
      {
        id: 'orphan',
        action: 'orphan-clean',
        ok: true,
        value: { removed: 0, freedBytes: 0, attachments: { removed: 0, freedBytes: 0, failed: 0 } },
      },
      { id: 'session-orphan', action: 'orphan-clean', ok: true, value: { removed: 0, freedBytes: 0 } },
    ])
    expect(maxUnarchive).toBe(1)
    expect(made.host.unarchive).toHaveBeenCalledTimes(1)
  })

  it('purge 先子后父且子失败：父成功不误抹未删子，同一作用域下一轮仍可认领', async () => {
    const made = world([parent, kid])
    made.host.isLive = vi.fn(async (id: string) => id === kid.sessionId)
    const rows = [parent, kid]
    const view = createShrinkingView(rows)
    const confirmed = await groupRevisions(
      made.deps,
      rows.map((row) => ({ id: row.id, entries: [row], members: [] })),
    )
    const first = await runPurgeBatch(made.deps, view, rows, [kid.id, parent.id], confirmed, (plan) =>
      executeRemoval(made.deps, plan),
    )
    expect(first[0]).toMatchObject({ ok: false, error: { code: 'sessiondelete/live' } })
    expect(first[1]).toMatchObject({ ok: true, value: { removed: 1 } })
    expect(view.claimAll([kid.id])[0]?.verdict).toBe('fresh')
  })

  it('restore 先子后父且子失败：父只摘自己，不把未恢复的子误标成 carried', async () => {
    const made = world([parent, kid])
    // 多条恢复走批内清册缓冲：成员级失败按成员注入在目录搬回（journal 首步）上。
    made.fs.rename.mockImplementation(async (from: string) => {
      if (from.includes(kid.id)) throw new Error('boom')
    })
    const outcomes = await applyActions(made.deps, 'restore', [kid.id, parent.id])
    expect(outcomes[0]).toMatchObject({ ok: false })
    expect(outcomes[1]).toMatchObject({ ok: true })
    expect(outcomes[1]?.ok ? outcomes[1].value : null).not.toBeNull()
  })

  it('多条批量 delete 走批级一次语料快照：闭包与预取同源，不再另发 subagentMembersOf / cachedSessionRows', async () => {
    const made = world([], {
      members: { a: [], b: [], c: [] },
    })
    made.host.cachedSessionRows.mockResolvedValue({
      status: 'ready',
      rows: [
        { sessionId: 'a', projectDir: '--p--', subagent: false, title: '标题 A' },
        { sessionId: 'b', projectDir: '--p--', subagent: false, title: '标题 B' },
        { sessionId: 'c', projectDir: '--p--', subagent: false, title: '标题 C' },
      ],
    })
    const outcomes = await applyActions(made.deps, 'delete', ['a', 'b', 'c'])
    expect(outcomes.map((item) => item.ok)).toEqual([true, true, true])
    expect(made.host.batchSessionSnapshot).toHaveBeenCalledTimes(1)
    expect(made.host.subagentMembersOf).not.toHaveBeenCalled()
    expect(made.host.projectDirOf).not.toHaveBeenCalled()
    expect(made.host.titleOf).not.toHaveBeenCalled()
    expect(outcomes.map((item) => (item.ok && item.action === 'delete' ? item.value?.title : null))).toEqual([
      '标题 A',
      '标题 B',
      '标题 C',
    ])
  })
})
