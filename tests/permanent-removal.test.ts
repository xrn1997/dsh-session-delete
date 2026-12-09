/**
 * 永久删除的**只读计划**：`/list` 那一行「这一次会释放多少」与 purge / orphan-clean 的删除计划
 * 都来自盘上实测，不是清册里记的 `sizeBytes`。
 *
 * 这些用例钉的是计划侧的口径（与 purge / orphan-clean 共用同一批 helper）：
 * 回收站目录实测、孩子折进 `subagentBytes`、盘上后代按**全部清册 id** 排除并按 bare id 去重、
 * 目录缺席的成员不算残留、`sessionQuery` 缺席不抛、活体准入在零写之前、`unarchive` 覆盖谁。
 *
 * 后半是执行器：计划怎么排、写就怎么做（顺序、统计、目录缺席、部分回执与失败措辞）。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import type { EvictionOutcome } from '../src/ports/host-port.js'
import { sessionDirForId, sessionDirOf, trashDirOf, type TrashEntry } from '../src/trash/entry.js'
import { attachmentPathOf, planBatchImageAttachmentRemoval } from '../src/trash/attachments.js'
import { visibleGroups } from '../src/trash/groups.js'
import { verbError } from '../src/errors.js'
import {
  executeAttachmentTail,
  executeRemoval,
  planOrphanRemoval,
  plannedAttachmentDirs,
  planTrashRemoval,
  planVisibleTrash,
  type RemovalPlan,
} from '../src/verbs/permanent-removal.js'
import { readWriteProgress, resetWriteProgress, writeProgress } from '../src/verbs/write-progress.js'
import { createLogWorld, expectSteps, failureOf, holdCalls, stepProbe, trashEntry } from './support/world.js'
import { failBatchRemove } from './support/memory-manifest.js'

const HOME = '/h'

/** 条目 id 按真实形状造（`<时间戳>-<会话目录名>`，单段）：`trashDirOf` 只接单段 id。 */
const entry = (sessionId: string, over: Partial<TrashEntry> = {}): TrashEntry =>
  trashEntry(`20260101T000000Z-${sessionId}`, { sessionId, ...over })

/**
 * 盘上世界：`sizes` 按**完整路径**给字节（缺省 0），`missing` 是盘上不存在的目录（缺省都在），
 * `members` 是宿主 `subagentMembersOf` 交回的盘上后代（`membersAvailable:false` = 语料看不见），
 * `live` 是活体判定。
 * 清册行由调用方给，组视图一并算好。
 */
function world(over: {
  rows: readonly TrashEntry[]
  sizes?: Readonly<Record<string, number>>
  missing?: readonly string[]
  members?: Record<string, readonly { readonly sessionId: string; readonly projectDir: string }[]>
  membersAvailable?: boolean
  live?: boolean | ((sessionId: string) => boolean)
  workspaceOf?: string | undefined | ((sessionId: string) => string | undefined)
  evicted?: EvictionOutcome
  logMethods?: readonly string[]
  format?: (method: string, args: readonly unknown[]) => string
  /** 投影缓存删除替身：缺省按名单长度成功；要模拟失败就给抛错的函数。 */
  dropProjectionCache?: (ids: readonly string[]) => number | Promise<number>
}) {
  const sizes = over.sizes ?? {}
  const absent = new Set(over.missing ?? [])
  const made = createLogWorld({
    seed: [...over.rows],
    members: over.members,
    membersAvailable: over.membersAvailable,
    live: over.live,
    workspaceOf: over.workspaceOf,
    evicted: over.evicted,
    logMethods: over.logMethods ?? [],
    // 这一格的类型面不许可写 undefined，而假件那边只按值判「有没有自定义写法」⇒ 缺省就不建键
    ...(over.format === undefined ? {} : { format: over.format }),
    ...(over.dropProjectionCache === undefined ? {} : { dropProjectionCache: over.dropProjectionCache }),
    fs: { exists: (p) => !absent.has(p), size: 0 },
  })
  made.fs.sizeOfDir.mockImplementation(async (p: string) => sizes[p] ?? 0)
  return { ...made, groups: visibleGroups(over.rows) }
}

/** 执行器用例的盘上世界：把执行期真正会碰的那几件写进一条调用日志（fs 与 host 共用），
 *  路径去掉 `HOME/` 前缀，断言里逐条看得见顺序。 */
function execWorld(over: Parameters<typeof world>[0]) {
  return world({
    ...over,
    logMethods: ['unarchive', 'detach', 'removeDir', 'evictLive', 'announceRemoved'],
    format: (method, args) => `${method}(${args.map(shortPath).join(',')})`,
  })
}

function shortPath(arg: unknown): string {
  return typeof arg === 'string' ? arg.replace(`${HOME}/`, '') : String(arg)
}

/** 一条盘上成员（宿主 `SubagentMember` 的形状）。 */
const member = (sessionId: string, projectDir = '--p--') => ({ sessionId, projectDir })

const IMAGE = `sha256:${'a'.repeat(64)}`
const imagePath = (id: string) => attachmentPathOf(HOME, 'image', id)
/** 一条带独占图片引用的会话日志（压缩格式与 `pickSessionLog` 认的那一代一致）。 */
const imageLog = () => zlib.zstdCompressSync(Buffer.from(
  `${JSON.stringify({ type: 'session', version: 4, id: 'session-a', createdAt: 1, cwd: 'C:/p' })}\n` +
  `${JSON.stringify({
    type: 'user/message',
    time: 2,
    data: {
      source: { kind: 'user' },
      content: [{ type: 'image', attachment: { attachmentId: IMAGE, mediaType: 'image/png', bytes: 3, width: 1, height: 1 } }],
    },
  })}\n`,
  'utf8',
))

/** `exists` 与 `sizeOfDir` 之间目录消失时 Node 抛的那种错误（判据只看 `code`）。 */
function enoent(path: string): Error {
  return Object.assign(new Error(`ENOENT: no such file or directory, scandir '${path}'`), { code: 'ENOENT' })
}

describe('planVisibleTrash：/list 的只读计划', () => {
  it('releaseBytes 用回收站目录的实测字节，不用清册里记的 sizeBytes', async () => {
    const root = entry('session-a', { sizeBytes: 1 })
    const dir = trashDirOf(root.id, HOME)
    const { deps, groups } = world({ rows: [root], sizes: { [dir]: 4096 } })

    const [group] = await planVisibleTrash(deps, [root], groups)

    expect(group?.releaseBytes).toBe(4096)
    expect(group?.trash).toEqual([{ entry: root, dir, present: true, bytes: 4096 }])
  })

  it('kids 折进 subagentBytes（同样按回收站目录实测；条数就是 kids 的长度）', async () => {
    const root = entry('session-p', { sizeBytes: 1 })
    const kidA = entry('session-kA', { parentEntryId: root.id, sizeBytes: 1 })
    const kidB = entry('session-kB', { parentEntryId: root.id, sizeBytes: 1 })
    const stranded = { sessionId: 'session-x', projectDir: '--p--' }
    const sizes = {
      [trashDirOf(root.id, HOME)]: 4096,
      [trashDirOf(kidA.id, HOME)]: 500,
      [trashDirOf(kidB.id, HOME)]: 300,
      [sessionDirOf('--p--', 'session-x', HOME)]: 200,
    }
    const rows = [root, kidA, kidB]
    const { deps, groups } = world({ rows, sizes, members: { 'session-p': [stranded] } })

    const [group] = await planVisibleTrash(deps, rows, groups)

    // 孩子折进父那一行、不单独露面：界面上数的是 kids 的长度，字节是实测的孩子目录。
    expect(groups).toHaveLength(1)
    expect(group?.kids.map((kid) => kid.id)).toEqual([kidA.id, kidB.id])
    expect(group?.subagentBytes).toBe(800)
    expect(group?.strandedCount).toBe(1)
    expect(group?.strandedBytes).toBe(200)
    expect(group?.releaseBytes).toBe(4096 + 800 + 200)
    expect(group?.trash.map((row) => row.entry.id)).toEqual([root.id, kidA.id, kidB.id])
  })

  it('盘上后代排除全部清册 id（不只本组的 kids），跟着父进来的孩子不重复计一遍', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const other = entry('session-o')
    const sizes = { [sessionDirOf('--p--', 'session-x', HOME)]: 700 }
    const rows = [root, kid, other]
    const { deps, groups } = world({
      rows,
      sizes,
      members: {
        'session-p': [
          { sessionId: 'session-k', projectDir: '--p--' }, // 本组 kid：已在清册里
          { sessionId: 'session-o', projectDir: '--p--' }, // 别组的行：也不该算成 p 的盘上还剩
          { sessionId: 'session-x', projectDir: '--p--' }, // 真·盘上后代
        ],
      },
    })

    const planned = await planVisibleTrash(deps, rows, groups)
    const p = planned.find((group) => group.root.id === root.id)

    expect(p?.members.map((member) => member.sessionId)).toEqual(['session-x'])
    expect(p?.strandedCount).toBe(1)
    expect(p?.strandedBytes).toBe(700)
    expect(deps.fs.sizeOfDir).not.toHaveBeenCalledWith(sessionDirOf('--p--', 'session-k', HOME))
    expect(deps.fs.sizeOfDir).not.toHaveBeenCalledWith(sessionDirOf('--p--', 'session-o', HOME))
  })

  it('同一 bare id 只算一次（同一个会话的两代写法不各计一份）', async () => {
    const root = entry('session-p')
    const dir = sessionDirOf('--p--', 'session-x', HOME)
    const { deps, groups } = world({
      rows: [root],
      sizes: { [dir]: 700 },
      members: {
        'session-p': [
          { sessionId: 'session-x', projectDir: '--p--' },
          { sessionId: 'x', projectDir: '--p--' },
        ],
      },
    })

    const [group] = await planVisibleTrash(deps, [root], groups)

    expect(group?.members).toHaveLength(1)
    expect(group?.members[0]?.sessionId).toBe('session-x')
    expect(group?.strandedBytes).toBe(700)
    expect(deps.fs.sizeOfDir).toHaveBeenCalledTimes(2) // 根目录 + 这一个成员，不是三个
  })

  it('盘上目录缺席的成员不进 members/strandedBytes；回收站目录缺席的行 present=false、bytes=0', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const present = { sessionId: 'session-x', projectDir: '--p--' }
    const gone = { sessionId: 'session-gone', projectDir: '--p--' }
    const kidDir = trashDirOf(kid.id, HOME)
    const goneDir = sessionDirOf('--p--', 'session-gone', HOME)
    const sizes = {
      [trashDirOf(root.id, HOME)]: 4096,
      [sessionDirOf('--p--', 'session-x', HOME)]: 100,
    }
    const rows = [root, kid]
    const { deps, groups } = world({
      rows,
      sizes,
      missing: [kidDir, goneDir],
      members: { 'session-p': [present, gone] },
    })

    const [group] = await planVisibleTrash(deps, rows, groups)

    // 成员是**测量读数**（含 projectDir）：账本归属格不随 /list 的计划走，
    // 对照用例在 purge 那一组——那里 executor 摘账本还要 workspaceId。
    expect(group?.members).toEqual([{
      sessionId: 'session-x',
      projectDir: '--p--',
      dir: sessionDirOf('--p--', 'session-x', HOME),
      bytes: 100,
    }])
    expect(group?.strandedCount).toBe(1)
    expect(group?.strandedBytes).toBe(100)
    expect(group?.trash.find((row) => row.entry.id === kid.id))
      .toEqual({ entry: kid, dir: kidDir, present: false, bytes: 0 })
    expect(group?.subagentBytes).toBe(0)
    expect(group?.releaseBytes).toBe(4096 + 100)
    expect(deps.fs.sizeOfDir).not.toHaveBeenCalledWith(kidDir)
    expect(deps.fs.sizeOfDir).not.toHaveBeenCalledWith(goneDir)
  })

  it('subagentMembersOf 缺席（available:false）⇒ members 为空、不抛', async () => {
    const root = entry('session-a')
    const { deps, groups } = world({
      rows: [root],
      sizes: { [trashDirOf(root.id, HOME)]: 4096 },
      membersAvailable: false,
    })

    const [group] = await planVisibleTrash(deps, [root], groups)

    expect(group?.members).toEqual([])
    expect(group?.strandedCount).toBe(0)
    expect(group?.strandedBytes).toBe(0)
    expect(group?.releaseBytes).toBe(4096)
    expect(deps.host.subagentMembersOf).toHaveBeenCalledTimes(1)
  })

  it('一次 subagentMembersOf 问全部组根；返回顺序与传入 groups 一致', async () => {
    const a = entry('session-a')
    const b = entry('session-b')
    const { deps, groups } = world({ rows: [a, b] })

    const planned = await planVisibleTrash(deps, [a, b], groups)

    expect(planned.map((group) => group.root.id)).toEqual([a.id, b.id])
    expect(deps.host.subagentMembersOf).toHaveBeenCalledTimes(1)
    expect(deps.host.subagentMembersOf).toHaveBeenCalledWith(['session-a', 'session-b'])
  })

  it('同一个盘上后代挂在两个组根下：只算先出现的那一组（跨根按组序去重）', async () => {
    const a = entry('session-a')
    const b = entry('session-b')
    const sharedDir = sessionDirOf('--p--', 'session-x', HOME)
    const { deps, groups } = world({
      rows: [a, b],
      sizes: { [sharedDir]: 50 },
      members: {
        'session-a': [member('session-x')],
        'session-b': [member('x')], // 同一个 bare id 的另一种写法
      },
    })

    const planned = await planVisibleTrash(deps, [a, b], groups)

    expect(planned[0]?.members.map((item) => item.sessionId)).toEqual(['session-x'])
    expect(planned[1]?.members).toEqual([])
    expect(planned[0]?.strandedBytes).toBe(50)
    expect(planned[1]?.strandedBytes).toBe(0)
    expect(deps.fs.sizeOfDir).toHaveBeenCalledTimes(3) // 两个根目录 + 这一个成员
  })

  it('只测量不问账本归属：跑完零 workspaceOf 调用（少 N 次宿主调用，N = 盘上后代数；/list 的失败面不再含账本归属读）', async () => {
    const root = entry('session-p')
    const strandedDir = sessionDirOf('--p--', 'session-x', HOME)
    const { deps, groups } = world({
      rows: [root],
      sizes: { [trashDirOf(root.id, HOME)]: 4096, [strandedDir]: 200 },
      members: { 'session-p': [member('session-x')] },
    })

    const [group] = await planVisibleTrash(deps, [root], groups)

    // 字节与条数口径不变：清单照旧报实测读数（成员四格 = 身份两格 + 目录 + 实测字节）。
    expect(group?.members).toEqual([{
      sessionId: 'session-x',
      projectDir: '--p--',
      dir: strandedDir,
      bytes: 200,
    }])
    expect(group?.strandedCount).toBe(1)
    expect(group?.strandedBytes).toBe(200)
    expect(group?.releaseBytes).toBe(4096 + 200)
    // 账本归属是 purge 摘账本才要读的事实：/list 一行都不许问（对照用例在 purge 那一组）。
    expect(deps.host.workspaceOf).not.toHaveBeenCalled()
  })

  // 宿主目录段编码（`sessionDirForId`）：盘上成员的 session id 含 `~` / 非 ASCII 时，目录名是
  // 编码段而不是原始 id——拿原始 id 拼路径会量不到，计划里少算这一份残留。
  it('盘上成员目录按宿主目录段拼：不安全的 session id 照样量得到', async () => {
    const root = entry('session-p')
    const dir = sessionDirForId('--p--', '会话 A~', HOME)
    const { deps, groups } = world({
      rows: [root],
      sizes: { [dir]: 700 },
      members: { 'session-p': [member('会话 A~')] },
    })

    const [group] = await planVisibleTrash(deps, [root], groups)

    expect(group?.members[0]?.dir).toBe(dir)
    expect(group?.strandedBytes).toBe(700)
    expect(deps.fs.sizeOfDir).toHaveBeenCalledWith(dir)
  })

  // 有界并发（`VISIBLE_MEASURE_CONCURRENCY`）：一次刷新**共用一扇窗**。旧实现是「外 8 组 × 组内 8 孩子」，
  // 几百组 × 几百孩子时会同时挂起上千个盘上递归量尺寸；现在组与孩子排同一条队列。
  it('实测有界：20 个组 / 一组 20 个孩子，同时挂起的 sizeOfDir 都不超过 8', async () => {
    const groupRows = Array.from({ length: 20 }, (_unused, index) => entry(`session-g${index}`))
    const manyGroups = world({ rows: groupRows })
    let inFlight = 0
    let peak = 0
    manyGroups.deps.fs.sizeOfDir.mockImplementation(async () => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 1))
      inFlight -= 1
      return 1
    })

    const planned = await planVisibleTrash(manyGroups.deps, groupRows, manyGroups.groups)

    // 顺序仍按 groups 原序（`mapLimit` 按 index 落位，不是完成序）。
    expect(planned.map((group) => group.root.id))
      .toEqual(manyGroups.groups.map((group) => group.root.id))
    expect(peak).toBeLessThanOrEqual(8)

    // 第二级：一组二十个孩子，组内那扇窗同样不超过 8。
    const root = entry('session-parent')
    const kids = Array.from({ length: 20 }, (_unused, index) =>
      entry(`session-k${index}`, { parentEntryId: root.id }))
    const oneGroup = world({ rows: [root, ...kids] })
    let kidInFlight = 0
    let kidPeak = 0
    oneGroup.deps.fs.sizeOfDir.mockImplementation(async () => {
      kidInFlight += 1
      kidPeak = Math.max(kidPeak, kidInFlight)
      await new Promise((resolve) => setTimeout(resolve, 1))
      kidInFlight -= 1
      return 1
    })

    const [group] = await planVisibleTrash(oneGroup.deps, [root, ...kids], oneGroup.groups)

    expect(group?.kids).toHaveLength(20)
    expect(kidPeak).toBeLessThanOrEqual(8)

    // 旧实现会在这里叠出「8 组 × 8 孩子」：20 个组、每组 20 个孩子时峰值可到 64+。
    const wideRows = Array.from({ length: 20 }, (_unused, index) => {
      const wideRoot = entry(`session-wide${index}`)
      return [wideRoot, ...Array.from({ length: 20 }, (_child, childIndex) =>
        entry(`session-wide${index}-k${childIndex}`, { parentEntryId: wideRoot.id }))] as const
    }).flat()
    const wide = world({ rows: wideRows })
    let wideInFlight = 0
    let widePeak = 0
    wide.deps.fs.sizeOfDir.mockImplementation(async () => {
      wideInFlight += 1
      widePeak = Math.max(widePeak, wideInFlight)
      await new Promise((resolve) => setTimeout(resolve, 1))
      wideInFlight -= 1
      return 1
    })

    await planVisibleTrash(wide.deps, wideRows, wide.groups)
    expect(widePeak).toBeLessThanOrEqual(8)
  })
})

describe('测量：exists 之后目录消失当"不在"，别的失败照旧响亮', () => {
  it('回收站目录在 exists 与 sizeOfDir 之间消失（ENOENT）⇒ present:false / 0 字节，不抛', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const rootDir = trashDirOf(root.id, HOME)
    const kidDir = trashDirOf(kid.id, HOME)
    const { deps, groups } = world({ rows: [root, kid], sizes: { [rootDir]: 100 } })
    // 竞态的形状是「第一问 exists 还是 true，sizeOfDir 已 ENOENT，复核时根目录也没了」。
    let kidChecks = 0
    deps.fs.exists.mockImplementation(async (p: string) => {
      if (p === kidDir) return kidChecks++ === 0
      return true
    })
    deps.fs.sizeOfDir.mockImplementation(async (p: string) => {
      if (p === kidDir) throw enoent(p)
      return p === rootDir ? 100 : 0
    })

    const [group] = await planVisibleTrash(deps, [root, kid], groups)

    expect(group?.trash.find((row) => row.entry.id === kid.id))
      .toEqual({ entry: kid, dir: kidDir, present: false, bytes: 0 })
    expect(group?.releaseBytes).toBe(100)
  })

  it('回收站目录的递归量尺寸撞 ENOENT、根目录仍在 ⇒ /list 仍折叠成 present:false', async () => {
    const root = entry('session-p')
    const rootDir = trashDirOf(root.id, HOME)
    const { deps, groups } = world({ rows: [root], sizes: { [rootDir]: 100 } })
    // exists 恒 true（根目录还在），只有递归 sizeOfDir 报 ENOENT：读路径不许因此整张失败。
    deps.fs.sizeOfDir.mockImplementation(async (p: string) => {
      if (p === rootDir) throw enoent(p)
      return 0
    })

    const [group] = await planVisibleTrash(deps, [root], groups)

    expect(group?.trash).toEqual([{ entry: root, dir: rootDir, present: false, bytes: 0 }])
    expect(group?.releaseBytes).toBe(0)
  })

  it('成员目录在 exists 与 sizeOfDir 之间消失（ENOENT）⇒ 不进 members，不抛', async () => {
    const root = entry('session-p')
    const rootDir = trashDirOf(root.id, HOME)
    const memberDir = sessionDirOf('--p--', 'session-x', HOME)
    const { deps, groups } = world({
      rows: [root],
      sizes: { [rootDir]: 100 },
      members: { 'session-p': [member('session-x')] },
    })
    let memberChecks = 0
    deps.fs.exists.mockImplementation(async (p: string) => {
      if (p === memberDir) return memberChecks++ === 0
      return true
    })
    deps.fs.sizeOfDir.mockImplementation(async (p: string) => {
      if (p === memberDir) throw enoent(p)
      return p === rootDir ? 100 : 0
    })

    const [group] = await planVisibleTrash(deps, [root], groups)

    expect(group?.members).toEqual([])
    expect(group?.strandedBytes).toBe(0)
    expect(group?.releaseBytes).toBe(100)
    expect(deps.host.workspaceOf).not.toHaveBeenCalled()
  })

  // 根目录还在，只是递归量尺寸时某个子文件消失了：写计划不能把它当「目录不在」——
  // 否则跳过删目录、照样摘清册行，留下「行没了、目录还在」的孤儿（下一次对账能重建行，
  // 但 workspaceId / wasArchived / parentEntryId 已经降级）。写计划复核根目录把这条竞态打红。
  it('回收站目录仍在、子文件在 sizeOfDir 里消失（ENOENT）⇒ 写计划失败，不跳过删目录', async () => {
    const root = entry('session-p')
    const rootDir = trashDirOf(root.id, HOME)
    const { deps } = world({ rows: [root], sizes: { [rootDir]: 100 } })
    deps.fs.sizeOfDir.mockImplementation(async (p: string) => {
      if (p === rootDir) throw enoent(p)
      return 0
    })

    await expect(planTrashRemoval(deps, [root], [root])).rejects.toThrow(/ENOENT/)
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
  })

  it('盘上成员目录仍在、子文件在 sizeOfDir 里消失（ENOENT）⇒ 写计划失败，不把成员记成缺席', async () => {
    const root = entry('session-p')
    const rootDir = trashDirOf(root.id, HOME)
    const memberDir = sessionDirOf('--p--', 'session-x', HOME)
    const { deps } = world({
      rows: [root],
      sizes: { [rootDir]: 100 },
      members: { 'session-p': [member('session-x')] },
    })
    deps.fs.sizeOfDir.mockImplementation(async (p: string) => {
      if (p === memberDir) throw enoent(p)
      return p === rootDir ? 100 : 0
    })

    await expect(planTrashRemoval(deps, [root], [root])).rejects.toThrow(/ENOENT/)
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
  })

  // 读路径没有删除动作：一次子文件瞬态竞态不该让整张 `/list` 读失败（ADR-0078）。
  it('盘上成员目录仍在、子文件在 sizeOfDir 里消失（ENOENT）⇒ /list 仍折叠成缺席，不整张读失败', async () => {
    const root = entry('session-p')
    const rootDir = trashDirOf(root.id, HOME)
    const memberDir = sessionDirOf('--p--', 'session-x', HOME)
    const { deps, groups } = world({
      rows: [root],
      sizes: { [rootDir]: 100 },
      members: { 'session-p': [member('session-x')] },
    })
    deps.fs.sizeOfDir.mockImplementation(async (p: string) => {
      if (p === memberDir) throw enoent(p)
      return p === rootDir ? 100 : 0
    })

    const [group] = await planVisibleTrash(deps, [root], groups)

    expect(group?.members).toEqual([])
    expect(group?.releaseBytes).toBe(100)
  })

  // 批级附件扫描也属写计划一侧：读不全不许冒充「全扫过」，否则第二波补跑会删掉没进过候选面的目录。
  it('批级扫描：成员目录仍在、子文件在 sizeOfDir 里消失（ENOENT）⇒ complete:false', async () => {
    const root = entry('session-p')
    const rootDir = trashDirOf(root.id, HOME)
    const memberDir = sessionDirOf('--p--', 'session-x', HOME)
    const { deps } = world({
      rows: [root],
      sizes: { [rootDir]: 100 },
      members: { 'session-p': [member('session-x')] },
    })
    deps.fs.sizeOfDir.mockImplementation(async (p: string) => {
      if (p === memberDir) throw enoent(p)
      return p === rootDir ? 100 : 0
    })

    await expect(plannedAttachmentDirs(deps, [root], [root])).resolves.toEqual({
      dirs: [rootDir],
      complete: false,
    })
  })

  it('非 ENOENT 的 sizeOfDir 失败照旧抛（不拿 0 / 缺席冒充）', async () => {
    const root = entry('session-p')
    const { deps, groups } = world({ rows: [root] })
    deps.fs.sizeOfDir.mockImplementation(async () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    })

    await expect(planVisibleTrash(deps, [root], groups)).rejects.toThrow('EACCES: permission denied')
  })

  // 目录读不出不是"目录不在"：`probeDir` 的第一问若把它折成 present:false，执行器就会跳过删目录、
  // 照样摘清册行，回一份"已彻底删除"的假回执（ADR-0039）。
  it('目录 exists 读不出（EACCES）⇒ 计划失败，不折成 present:false', async () => {
    const root = entry('session-p')
    const rootDir = trashDirOf(root.id, HOME)
    const { deps } = world({ rows: [root], sizes: { [rootDir]: 100 } })
    deps.fs.exists.mockImplementation(async (p: string) => {
      if (p === rootDir) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      return true
    })

    await expect(planTrashRemoval(deps, [root], [root])).rejects.toThrow('EACCES: permission denied')
    expect(deps.host.unarchive).not.toHaveBeenCalled()
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
  })
})

describe('planTrashRemoval：purge 的删除计划', () => {
  it('trash 按 targets 逐个实测；unarchive = targets；bytes = 实测之和', async () => {
    const root = entry('session-a', { sizeBytes: 1 })
    const kid = entry('session-k', { parentEntryId: root.id, sizeBytes: 1 })
    const sizes = { [trashDirOf(root.id, HOME)]: 100, [trashDirOf(kid.id, HOME)]: 40 }
    const { deps, manifest } = world({ rows: [root, kid], sizes })

    const plan = await planTrashRemoval(deps, [root, kid], [root, kid])

    expect(plan).toEqual({
      kind: 'trash',
      trash: [
        { entry: root, dir: trashDirOf(root.id, HOME), present: true, bytes: 100 },
        { entry: kid, dir: trashDirOf(kid.id, HOME), present: true, bytes: 40 },
      ],
      members: [],
      unarchive: ['session-a', 'session-k'],
      bytes: 140,
      // 本组被删目录（附件候选来源）：批扫描的输入。
      attachmentDirs: [trashDirOf(root.id, HOME), trashDirOf(kid.id, HOME)],
    })
    expect(deps.host.subagentMembersOf).toHaveBeenCalledTimes(1)
    expect(deps.host.subagentMembersOf).toHaveBeenCalledWith(['session-a', 'session-k'])
    // 计划只读：拿到计划之后才轮到执行器动盘/动宿主。
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
    expect(deps.host.unarchive).not.toHaveBeenCalled()
    expect(deps.host.detach).not.toHaveBeenCalled()
    expect(await manifest.list()).toHaveLength(2)
  })

  it('盘上后代排除全部清册 id（按 bare 比）并按 bare id 全局去重；有目录的进 members 与 unarchive', async () => {
    const root = entry('session-p')
    const other = entry('session-o')
    const strandedDir = sessionDirOf('--p--', 'session-x', HOME)
    const { deps } = world({
      rows: [root, other],
      sizes: { [trashDirOf(root.id, HOME)]: 4096, [strandedDir]: 700 },
      members: {
        'session-p': [
          member('session-o'), // 别组的清册行：不算这条根盘上还剩的
          member('session-x'), // 真·盘上后代
          member('x'), // 同一个 bare id 的另一种写法：只算一次
        ],
      },
    })

    const plan = await planTrashRemoval(deps, [root, other], [root])

    expect(plan.kind).toBe('trash')
    expect(plan.trash.map((row) => row.entry.id)).toEqual([root.id])
    expect(plan.members).toEqual([{
      sessionId: 'session-x',
      dir: strandedDir,
      bytes: 700,
      workspaceId: 'ws-1',
    }])
    expect(plan.unarchive).toEqual(['session-p', 'session-x'])
    expect(plan.bytes).toBe(4096 + 700)
    expect(deps.fs.sizeOfDir).not.toHaveBeenCalledWith(sessionDirOf('--p--', 'session-o', HOME))
    expect(deps.fs.sizeOfDir).not.toHaveBeenCalledWith(sessionDirOf('--p--', 'x', HOME))
  })

  it('成员目录缺席不进 members/unarchive；回收站目录缺席的行 present=false、bytes=0，但 target 仍进 unarchive', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const goneMember = member('session-gone')
    const goneTrashDir = trashDirOf(kid.id, HOME)
    const goneMemberDir = sessionDirOf('--p--', 'session-gone', HOME)
    const { deps } = world({
      rows: [root, kid],
      sizes: { [trashDirOf(root.id, HOME)]: 4096 },
      missing: [goneTrashDir, goneMemberDir],
      members: { 'session-p': [goneMember] },
    })

    const plan = await planTrashRemoval(deps, [root, kid], [root, kid])

    expect(plan.trash).toEqual([
      { entry: root, dir: trashDirOf(root.id, HOME), present: true, bytes: 4096 },
      { entry: kid, dir: goneTrashDir, present: false, bytes: 0 },
    ])
    expect(plan.members).toEqual([])
    expect(plan.unarchive).toEqual(['session-p', 'session-k'])
    expect(plan.bytes).toBe(4096)
    expect(deps.fs.sizeOfDir).not.toHaveBeenCalledWith(goneTrashDir)
    expect(deps.fs.sizeOfDir).not.toHaveBeenCalledWith(goneMemberDir)
  })

  it('target 在跑 ⇒ live，零写、清册不动', async () => {
    const root = entry('session-p')
    const { deps, manifest } = world({ rows: [root], live: (id) => id === 'session-p' })

    await expect(planTrashRemoval(deps, [root], [root]))
      .rejects.toMatchObject({ code: 'sessiondelete/live' })

    expect(deps.host.isLive).toHaveBeenCalledWith('session-p')
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
    expect(deps.host.unarchive).not.toHaveBeenCalled()
    expect(deps.host.detach).not.toHaveBeenCalled()
    expect(await manifest.list()).toHaveLength(1)
  })

  it('盘上后代在跑 ⇒ live，target 与成员都逐个查、零写', async () => {
    const root = entry('session-p')
    const { deps } = world({
      rows: [root],
      members: { 'session-p': [member('session-x')] },
      live: (id) => id === 'session-x',
    })

    await expect(planTrashRemoval(deps, [root], [root]))
      .rejects.toMatchObject({ code: 'sessiondelete/live' })

    expect(deps.host.isLive).toHaveBeenCalledWith('session-p')
    expect(deps.host.isLive).toHaveBeenCalledWith('session-x')
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
    expect(deps.host.unarchive).not.toHaveBeenCalled()
    expect(deps.host.detach).not.toHaveBeenCalled()
  })

  it('计划就是执行前的闸：没有跳过活体准入的开关', async () => {
    const root = entry('session-p')
    const { deps } = world({ rows: [root], live: true })

    await expect(planTrashRemoval(deps, [root], [root]))
      .rejects.toMatchObject({ code: 'sessiondelete/live' })

    expect(deps.host.isLive).toHaveBeenCalledWith('session-p')
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
    expect(deps.host.unarchive).not.toHaveBeenCalled()
  })

  it('subagentMembersOf 缺席（available:false）⇒ members 为空、unarchive 只有 targets、不抛', async () => {
    const root = entry('session-p')
    const dir = trashDirOf(root.id, HOME)
    const { deps } = world({ rows: [root], sizes: { [dir]: 8 }, membersAvailable: false })

    const plan = await planTrashRemoval(deps, [root], [root])

    expect(plan.members).toEqual([])
    expect(plan.unarchive).toEqual(['session-p'])
    expect(plan.bytes).toBe(8)
    expect(deps.host.subagentMembersOf).toHaveBeenCalledTimes(1)
  })

  it('purge 的计划仍逐成员问 workspaceOf 并把 workspaceId 补进 members（executor 摘账本要用；与 /list 的分家别做过头）', async () => {
    const root = entry('session-p')
    const strandedDir = sessionDirOf('--p--', 'session-x', HOME)
    const { deps } = world({
      rows: [root],
      sizes: { [trashDirOf(root.id, HOME)]: 4096, [strandedDir]: 200 },
      members: { 'session-p': [member('session-x')] },
    })

    const plan = await planTrashRemoval(deps, [root], [root])

    // 计划里带着归属，执行器才摘得掉账本（`executeRemoval` 按 member.workspaceId 调 detach）。
    expect(plan.members).toEqual([{
      sessionId: 'session-x',
      dir: strandedDir,
      bytes: 200,
      workspaceId: 'ws-1',
    }])
    expect(deps.host.workspaceOf).toHaveBeenCalledWith('session-x')
  })
})

describe('planOrphanRemoval：orphan-clean 的删除计划', () => {
  it('members 只收有目录的；unarchive 覆盖全部传入成员（含目录缺席）；live 查全部传入', async () => {
    const present = member('session-root')
    const gone = member('session-gone')
    const presentDir = sessionDirOf('--p--', 'session-root', HOME)
    const goneDir = sessionDirOf('--p--', 'session-gone', HOME)
    const { deps } = world({ rows: [], sizes: { [presentDir]: 300 }, missing: [goneDir] })

    const plan = await planOrphanRemoval(deps, [present, gone])

    expect(plan).toEqual({
      kind: 'orphan',
      trash: [],
      members: [{ sessionId: 'session-root', dir: presentDir, bytes: 300, workspaceId: 'ws-1' }],
      unarchive: ['session-root', 'session-gone'],
      bytes: 300,
      // 目录缺席的成员不进附件候选来源（没有日志可扫）。
      attachmentDirs: [presentDir],
    })
    expect(deps.host.isLive).toHaveBeenCalledTimes(2)
    expect(deps.host.isLive).toHaveBeenCalledWith('session-root')
    expect(deps.host.isLive).toHaveBeenCalledWith('session-gone')
    expect(deps.host.workspaceOf).toHaveBeenCalledWith('session-root')
    expect(deps.host.workspaceOf).not.toHaveBeenCalledWith('session-gone')
    expect(deps.fs.sizeOfDir).not.toHaveBeenCalledWith(goneDir)
    // 计划只读：拿到计划之后才轮到执行器。
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
    expect(deps.host.unarchive).not.toHaveBeenCalled()
    expect(deps.host.detach).not.toHaveBeenCalled()
  })

  it('目录缺席的成员在跑也整组拒绝（live 查的是全部传入成员），零写', async () => {
    const present = member('session-root')
    const gone = member('session-gone')
    const goneDir = sessionDirOf('--p--', 'session-gone', HOME)
    const { deps } = world({ rows: [], missing: [goneDir], live: (id) => id === 'session-gone' })

    await expect(planOrphanRemoval(deps, [present, gone]))
      .rejects.toMatchObject({ code: 'sessiondelete/live' })

    expect(deps.host.isLive).toHaveBeenCalledWith('session-gone')
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
    expect(deps.host.unarchive).not.toHaveBeenCalled()
    expect(deps.host.detach).not.toHaveBeenCalled()
    expect(deps.host.workspaceOf).not.toHaveBeenCalled()
  })

  it('空成员 ⇒ 空计划、零字节、不抛', async () => {
    const { deps } = world({ rows: [] })

    const plan = await planOrphanRemoval(deps, [])

    expect(plan).toEqual({ kind: 'orphan', trash: [], members: [], unarchive: [], bytes: 0, attachmentDirs: [] })
    expect(deps.host.isLive).not.toHaveBeenCalled()
  })
})

describe('附件连带清理：独占图片', () => {
  it('组计划吐被删目录，批计划带上独占图片；执行在删目录之后删对象', async () => {
    const root = entry('session-a')
    const dir = trashDirOf(root.id, HOME)
    const made = world({ rows: [root], sizes: { [dir]: 100 }, logMethods: [] })
    // 剩余引用源只扫这一层：本用例不造任何剩余会话 / storages / cache。
    made.fs.listDirs.mockImplementation(async () => [])
    made.fs.listFiles.mockImplementation(async (p: string) => p === dir ? ['session.v4.jsonl.zstd'] : [])
    made.fs.readFile.mockImplementation(async (p: string) =>
      p === `${dir}/session.v4.jsonl.zstd` ? imageLog() : Buffer.alloc(0))
    made.fs.statFile.mockImplementation(async (p: string) => ({
      size: p === imagePath(IMAGE) ? 7 : 0,
    }))
    const calls: string[] = []
    made.fs.removeDir.mockImplementation(async (p: string) => { calls.push(`removeDir:${p}`) })
    made.fs.removeFile.mockImplementation(async (p: string) => { calls.push(`removeFile:${p}`) })

    const plan = await planTrashRemoval(made.deps, [root], [root])
    const batch = await planBatchImageAttachmentRemoval(made.deps, [{ id: root.id, dirs: plan.attachmentDirs }])
    const stats = await executeRemoval(made.deps, plan)
    const tail = await executeAttachmentTail(made.deps, batch)

    expect(batch.plan.entries.map((item) => item.id)).toEqual([IMAGE])
    expect(calls).toEqual([`removeDir:${dir}`, `removeFile:${imagePath(IMAGE)}`])
    // 附件字节不进 freedBytes：那是会话目录的释放量，附件读数单独走批尾的回执。
    expect(stats).toEqual({ removed: 1, freedBytes: 100 })
    expect(tail.run).toEqual({ removed: 1, freedBytes: 7, failed: 0 })
  })

  it('共享图片被剩余会话引用 ⇒ 批计划为空', async () => {
    const root = entry('session-a')
    const dir = trashDirOf(root.id, HOME)
    const sessionRoot = `${HOME}/sessions`
    const remaining = `${sessionRoot}/--p--/session-b`
    const made = world({ rows: [root] })
    made.fs.listDirs.mockImplementation(async (p: string) =>
      p === sessionRoot ? ['--p--'] : p === `${sessionRoot}/--p--` ? ['session-b'] : [])
    made.fs.listFiles.mockImplementation(async (p: string) =>
      p === dir || p === remaining ? ['session.v4.jsonl.zstd'] : [])
    made.fs.readFile.mockImplementation(async () => imageLog())

    const plan = await planTrashRemoval(made.deps, [root], [root])
    const batch = await planBatchImageAttachmentRemoval(made.deps, [{ id: root.id, dirs: plan.attachmentDirs }])

    expect(batch.plan.entries).toEqual([])
    // 有剩余引用是**判定出来**的共享，不是读不出：不置 skipped（上屏的提示半句不出现）。
    expect(batch.plan.skipped).toBeUndefined()
  })

  // 计划之后、删对象之前新增的引用必须保住对象：计划是数据、会过期（ADR-0041）。
  it('计划之后另一个会话引用同一张图 ⇒ 尾复核剔除，对象不删', async () => {
    const root = entry('session-a')
    const dir = trashDirOf(root.id, HOME)
    const sessionRoot = `${HOME}/sessions`
    const remaining = `${sessionRoot}/--p--/session-b`
    const made = world({ rows: [root], sizes: { [dir]: 100 }, logMethods: [] })
    // 计划期：只剩被删目录引用这张图。
    made.fs.listDirs.mockImplementation(async () => [])
    made.fs.listFiles.mockImplementation(async (p: string) => p === dir ? ['session.v4.jsonl.zstd'] : [])
    made.fs.readFile.mockImplementation(async (p: string) =>
      p === `${dir}/session.v4.jsonl.zstd` ? imageLog() : Buffer.alloc(0))
    made.fs.statFile.mockImplementation(async (p: string) => ({ size: p === imagePath(IMAGE) ? 7 : 0 }))
    const plan = await planTrashRemoval(made.deps, [root], [root])
    const batch = await planBatchImageAttachmentRemoval(made.deps, [{ id: root.id, dirs: plan.attachmentDirs }])
    expect(batch.plan.entries.map((item) => item.id)).toEqual([IMAGE])

    // 计划之后：另一个会话也引用了同一张图（内容寻址 ⇒ 同一个 sha256 id）。
    made.fs.listDirs.mockImplementation(async (p: string) =>
      p === sessionRoot ? ['--p--'] : p === `${sessionRoot}/--p--` ? ['session-b'] : [])
    made.fs.listFiles.mockImplementation(async (p: string) =>
      p === dir || p === remaining ? ['session.v4.jsonl.zstd'] : [])
    made.fs.readFile.mockImplementation(async () => imageLog())

    const stats = await executeRemoval(made.deps, plan)
    const tail = await executeAttachmentTail(made.deps, batch)

    expect(made.fs.removeFile).not.toHaveBeenCalled()
    expect(stats).toEqual({ removed: 1, freedBytes: 100 })
    // 复核剔除的对象不进任何组读数（没删就没读数）。
    expect(tail.run).toEqual({ removed: 0, freedBytes: 0, failed: 0 })
    expect([...tail.byGroupRun]).toEqual([])
  })

  // 复核必须排在删目录之后：被删目录自己的引用在那时已经不在了，扫到的才是真正的剩余。
  // 复核若提前，目录里的引用会把候选全判成共享，这一趟就白留一个孤儿（ADR-0041）。
  it('批尾复核在删目录之后：被删目录自己的引用不再算剩余', async () => {
    const root = entry('session-a')
    const dir = trashDirOf(root.id, HOME)
    const made = world({ rows: [root], sizes: { [dir]: 100 } })
    // 盘上唯一的引用源就是被删的回收站目录本身；fake fs 的 removeDir 会落墓碑，exists 随之变假。
    made.fs.listDirs.mockImplementation(async (p: string) =>
      p === `${HOME}/session-trash` ? (await made.fs.exists(dir) ? [root.id] : []) : [])
    made.fs.listFiles.mockImplementation(async (p: string) => p === dir ? ['session.v4.jsonl.zstd'] : [])
    made.fs.readFile.mockImplementation(async () => imageLog())
    made.fs.statFile.mockImplementation(async (p: string) => ({ size: p === imagePath(IMAGE) ? 7 : 0 }))

    const plan = await planTrashRemoval(made.deps, [root], [root])
    const batch = await planBatchImageAttachmentRemoval(made.deps, [{ id: root.id, dirs: plan.attachmentDirs }])
    expect(batch.plan.entries.map((item) => item.id)).toEqual([IMAGE])

    const stats = await executeRemoval(made.deps, plan)
    const tail = await executeAttachmentTail(made.deps, batch)

    expect(made.fs.removeFile).toHaveBeenCalledWith(imagePath(IMAGE))
    expect(stats).toEqual({ removed: 1, freedBytes: 100 })
    expect(tail.run).toEqual({ removed: 1, freedBytes: 7, failed: 0 })
    expect(tail.byGroupRun.get(root.id)).toEqual({ removed: 1, freedBytes: 7, failed: 0 })
  })

  it('剩余清册行引用同一图片 ⇒ 批计划为空、不置 skipped', async () => {
    const target = entry('session-a')
    const remaining = entry('session-b')
    const targetDir = trashDirOf(target.id, HOME)
    const remainingDir = trashDirOf(remaining.id, HOME)
    const made = world({ rows: [target, remaining], logMethods: [] })
    // 引用源只有这两条回收站目录：会话根、storages、cache 都是空的。
    made.fs.listDirs.mockImplementation(async (p: string) =>
      p === `${HOME}/session-trash` ? [target.id, remaining.id] : [])
    made.fs.listFiles.mockImplementation(async (p: string) =>
      p === targetDir || p === remainingDir ? ['session.v4.jsonl.zstd'] : [])
    made.fs.readFile.mockImplementation(async () => imageLog())
    made.fs.statFile.mockImplementation(async (p: string) => ({
      size: p === imagePath(IMAGE) ? 7 : 0,
    }))

    const plan = await planTrashRemoval(made.deps, [target, remaining], [target])
    const batch = await planBatchImageAttachmentRemoval(made.deps, [{ id: target.id, dirs: plan.attachmentDirs }])

    // 不删的那一行仍算剩余引用源（附件域扫整个 session-trash，排除本次被删目录）：图片保留、不跳过。
    expect(made.fs.listFiles).toHaveBeenCalledWith(remainingDir)
    expect(batch.plan.entries).toEqual([])
    expect(batch.plan.skipped).toBeUndefined()
    expect(made.fs.removeFile).not.toHaveBeenCalled()
  })

  it('剩余引用源读不出 ⇒ 空批计划 + skipped，会话删除仍然成功', async () => {
    const root = entry('session-a')
    const dir = trashDirOf(root.id, HOME)
    const sessionRoot = `${HOME}/sessions`
    const remaining = `${sessionRoot}/--p--/session-b`
    const made = world({ rows: [root], sizes: { [dir]: 100 }, logMethods: [] })
    made.fs.listDirs.mockImplementation(async (p: string) =>
      p === sessionRoot ? ['--p--'] : p === `${sessionRoot}/--p--` ? ['session-b'] : [])
    made.fs.listFiles.mockImplementation(async (p: string) =>
      p === dir || p === remaining ? ['session.v4.jsonl.zstd'] : [])
    made.fs.readFile.mockImplementation(async (p: string) => {
      if (p === `${dir}/session.v4.jsonl.zstd`) return imageLog()
      throw new Error('EACCES: permission denied')
    })

    const plan = await planTrashRemoval(made.deps, [root], [root])
    const batch = await planBatchImageAttachmentRemoval(made.deps, [{ id: root.id, dirs: plan.attachmentDirs }])
    const stats = await executeRemoval(made.deps, plan)
    const tail = await executeAttachmentTail(made.deps, batch)

    expect(batch.plan).toMatchObject({ entries: [], bytes: 0 })
    expect(batch.plan.skipped).toMatch(/无法证明独占/)
    expect(stats).toMatchObject({ removed: 1, freedBytes: 100 })
    // skipped 原文从计划一路带到尾的回执（fail-closed 的用户可见落点）。
    expect(tail.run).toMatchObject({ removed: 0, freedBytes: 0, failed: 0 })
    expect(tail.run.skipped).toBe(batch.plan.skipped)
    expect(made.fs.removeDir).toHaveBeenCalledWith(dir)
    expect(await made.manifest.list()).toEqual([])
  })

  it('附件删除失败只计数，会话删除照旧完成', async () => {
    const root = entry('session-a')
    const dir = trashDirOf(root.id, HOME)
    const made = world({ rows: [root], sizes: { [dir]: 100 }, logMethods: [] })
    // 剩余引用源只扫这一层：本用例不造任何剩余会话 / storages / cache。
    made.fs.listDirs.mockImplementation(async () => [])
    made.fs.listFiles.mockImplementation(async (p: string) => p === dir ? ['session.v4.jsonl.zstd'] : [])
    made.fs.readFile.mockImplementation(async (p: string) =>
      p === `${dir}/session.v4.jsonl.zstd` ? imageLog() : Buffer.alloc(0))
    made.fs.statFile.mockImplementation(async (p: string) => ({
      size: p === imagePath(IMAGE) ? 7 : 0,
    }))
    made.fs.removeFile.mockImplementation(async () => { throw new Error('EBUSY') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const plan = await planTrashRemoval(made.deps, [root], [root])
      const batch = await planBatchImageAttachmentRemoval(made.deps, [{ id: root.id, dirs: plan.attachmentDirs }])
      const stats = await executeRemoval(made.deps, plan)
      const tail = await executeAttachmentTail(made.deps, batch)

      expect(stats).toMatchObject({ removed: 1, freedBytes: 100 })
      expect(tail.run).toEqual({ removed: 0, freedBytes: 0, failed: 1 })
      expect(made.fs.removeDir).toHaveBeenCalledWith(dir)
      expect(await made.manifest.list()).toEqual([])
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('orphan 计划的剩余引用源扫全部 session-trash：那里没有引用 ⇒ 进计划；目录里引用它 ⇒ 保留', async () => {
    const removedDir = sessionDirOf('--p--', 'session-root', HOME)
    const row = entry('session-gone')
    const trashDir = trashDirOf(row.id, HOME)
    const made = world({ rows: [row], logMethods: [] })
    // 会话根、storages、cache 都是空的：这一趟只走"被删目录 + session-trash 目录"两条引用源。
    made.fs.listDirs.mockImplementation(async () => [])
    made.fs.listFiles.mockImplementation(async (p: string) =>
      p === removedDir || p === trashDir ? ['session.v4.jsonl.zstd'] : [])
    made.fs.readFile.mockImplementation(async () => imageLog())
    made.fs.statFile.mockImplementation(async (p: string) => ({
      size: p === imagePath(IMAGE) ? 7 : 0,
    }))

    const exclusive = await planOrphanRemoval(made.deps, [member('session-root')])
    const exclusiveBatch = await planBatchImageAttachmentRemoval(made.deps, [{ id: 'root', dirs: exclusive.attachmentDirs }])
    expect(exclusiveBatch.plan.entries.map((item) => item.id)).toEqual([IMAGE])

    // 清册行所在的目录也是剩余引用源：把它列出来，扫描就会读它并保留 IMAGE。
    made.fs.listDirs.mockImplementation(async (p: string) => p === '/h/session-trash' ? [row.id] : [])
    const shared = await planOrphanRemoval(made.deps, [member('session-root')])
    const sharedBatch = await planBatchImageAttachmentRemoval(made.deps, [{ id: 'root', dirs: shared.attachmentDirs }])
    expect(sharedBatch.plan.entries).toEqual([])
    expect(sharedBatch.plan.skipped).toBeUndefined()
  })
})

// ADR-0070 / ADR-0041：附件尾提到批级之后，尾只带走**真删掉的目录**的独占副本——
// 失败组没删掉的目录仍在剩余引用扫描面里，它的独占图片必须留下（附件红线「附件只随永久删除清」）；
// 复核（ADR-0041）与删除的顺序照旧：先复核后删，一格不换。
describe('批级附件尾：只带走真删掉的目录的独占副本', () => {
  const IMAGE_B = `sha256:${'b'.repeat(64)}`
  /** 按 id 出图的会话日志（与 `imageLog` 同形状，id 由用例点名，可多张）。 */
  const logWith = (...ids: string[]) => zlib.zstdCompressSync(Buffer.from(
    `${JSON.stringify({ type: 'session', version: 4, id: 'session-x', createdAt: 1, cwd: 'C:/p' })}\n` +
    `${JSON.stringify({
      type: 'user/message',
      time: 2,
      data: {
        source: { kind: 'user' },
        content: ids.map((id) => ({ type: 'image', attachment: { attachmentId: id, mediaType: 'image/png', bytes: 3, width: 1, height: 1 } })),
      },
    })}\n`,
    'utf8',
  ))

  it('失败组没删掉的目录里的独占图片不许被批尾清掉；成功组删掉的照清', async () => {
    const rowA = entry('session-a')
    const rowB = entry('session-b')
    const dirA = trashDirOf(rowA.id, HOME)
    const dirB = trashDirOf(rowB.id, HOME)
    const made = world({ rows: [rowA, rowB], sizes: { [dirA]: 100, [dirB]: 40 }, logMethods: [] })
    // 盘上引用源 = 这两条回收站目录（各引用一张独占图）；目录删掉引用才消失。
    const logs: Record<string, string> = {
      [`${dirA}/session.v4.jsonl.zstd`]: IMAGE,
      [`${dirB}/session.v4.jsonl.zstd`]: IMAGE_B,
    }
    let deleted = ''
    made.fs.listDirs.mockImplementation(async (p: string) =>
      p === `${HOME}/session-trash` ? [rowA.id, rowB.id].filter((id) => `${HOME}/session-trash/${id}` !== deleted) : [])
    made.fs.listFiles.mockImplementation(async (p: string) => (logs[`${p}/session.v4.jsonl.zstd`] === undefined ? [] : ['session.v4.jsonl.zstd']))
    made.fs.readFile.mockImplementation(async (p: string) => logWith(logs[p] ?? IMAGE))
    made.fs.statFile.mockImplementation(async (p: string) => ({
      size: p === imagePath(IMAGE) ? 7 : p === imagePath(IMAGE_B) ? 8 : 0,
    }))
    made.fs.removeDir.mockImplementation(async (p: string) => {
      // 组 A：删目录抛错 ⇒ 目录还在；组 B：真删掉。
      if (p === dirA) throw new Error('boom')
      deleted = p
    })

    const planA = await planTrashRemoval(made.deps, [rowA, rowB], [rowA])
    const planB = await planTrashRemoval(made.deps, [rowA, rowB], [rowB])
    const batch = await planBatchImageAttachmentRemoval(made.deps, [
      { id: rowA.id, dirs: planA.attachmentDirs },
      { id: rowB.id, dirs: planB.attachmentDirs },
    ])
    // 一次扫描：两组的独占图都进了同一份批计划（候选 → 组的映射各归各组）。
    expect(batch.plan.entries.map((e) => e.id)).toEqual([IMAGE, IMAGE_B])
    expect(batch.byGroup.get(rowA.id)).toEqual(new Set([IMAGE]))
    expect(batch.byGroup.get(rowB.id)).toEqual(new Set([IMAGE_B]))

    await expect(executeRemoval(made.deps, planA)).rejects.toMatchObject({ code: 'sessiondelete/io' })
    const statsB = await executeRemoval(made.deps, planB)
    const tail = await executeAttachmentTail(made.deps, batch)

    // executeRemoval 的回执不再带 attachments（成功回执就这两格）。
    expect(statsB).toEqual({ removed: 1, freedBytes: 40 })
    // 红线：组 A 没删掉的目录仍引用它的图 ⇒ 复核保留、对象不删；组 B 删掉的目录的独占图随尾清掉。
    expect(made.fs.removeFile).not.toHaveBeenCalledWith(imagePath(IMAGE))
    expect(made.fs.removeFile).toHaveBeenCalledWith(imagePath(IMAGE_B))
    // 复核保留的对象压根没删：它不进任何组读数，也不算失败。
    expect(tail.byGroupRun.has(rowA.id)).toBe(false)
    expect(tail.byGroupRun.get(rowB.id)).toEqual({ removed: 1, freedBytes: 8, failed: 0 })
  })

  it('删失败的对象按组计入 byGroupRun.failed（读数照对象实况归组）', async () => {
    const row = entry('session-a')
    const dir = trashDirOf(row.id, HOME)
    const made = world({ rows: [row], sizes: { [dir]: 100 }, logMethods: [] })
    made.fs.listDirs.mockImplementation(async () => [])
    made.fs.listFiles.mockImplementation(async (p: string) => (p === dir ? ['session.v4.jsonl.zstd'] : []))
    made.fs.readFile.mockImplementation(async () => logWith(IMAGE))
    made.fs.statFile.mockImplementation(async (p: string) => ({ size: p === imagePath(IMAGE) ? 7 : 0 }))
    made.fs.removeFile.mockImplementation(async () => { throw new Error('EBUSY') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const plan = await planTrashRemoval(made.deps, [row], [row])
      const batch = await planBatchImageAttachmentRemoval(made.deps, [{ id: row.id, dirs: plan.attachmentDirs }])
      await executeRemoval(made.deps, plan)
      const tail = await executeAttachmentTail(made.deps, batch)

      expect(tail.byGroupRun.get(row.id)).toEqual({ removed: 0, freedBytes: 0, failed: 1 })
      expect(tail.run).toMatchObject({ removed: 0, freedBytes: 0, failed: 1 })
    } finally {
      warn.mockRestore()
    }
  })

  // skipped 原文是 fail-closed 的用户可见落点（ADR-0041）：复核读不出时原因必须随尾带回，不许丢。
  it('复核读不出 ⇒ 尾 run.skipped 带原文（计划期与复核两段原因都保留）', async () => {
    const row = entry('session-a')
    const dir = trashDirOf(row.id, HOME)
    const made = world({ rows: [row], sizes: { [dir]: 100 }, logMethods: [] })
    made.fs.listDirs.mockImplementation(async () => [])
    made.fs.listFiles.mockImplementation(async (p: string) => (p === dir ? ['session.v4.jsonl.zstd'] : []))
    // 两张图：IMAGE_B 的对象 stat 读不出（非 ENOENT）⇒ 计划期就有一段 skipped；IMAGE 照常进计划。
    made.fs.readFile.mockImplementation(async () => logWith(IMAGE, IMAGE_B))
    made.fs.statFile.mockImplementation(async (p: string) => {
      if (p === imagePath(IMAGE_B)) throw new Error('EACCES: permission denied')
      return { size: p === imagePath(IMAGE) ? 7 : 0 }
    })
    const plan = await planTrashRemoval(made.deps, [row], [row])
    const batch = await planBatchImageAttachmentRemoval(made.deps, [{ id: row.id, dirs: plan.attachmentDirs }])
    expect(batch.plan.entries.map((item) => item.id)).toEqual([IMAGE])
    expect(batch.plan.skipped).toMatch(/附件对象读不出/)

    // 计划之后：剩余引用源读不出（fail closed），复核必须整体放弃删除。
    made.fs.listDirs.mockImplementation(async (p: string) =>
      p === `${HOME}/sessions` ? ['--p--'] : p === `${HOME}/sessions/--p--` ? ['session-b'] : [])
    made.fs.listFiles.mockImplementation(async (p: string) =>
      p === `${HOME}/sessions/--p--/session-b` ? ['session.v4.jsonl.zstd'] : [])
    made.fs.readFile.mockImplementation(async () => { throw new Error('EACCES: permission denied') })

    await executeRemoval(made.deps, plan)
    const tail = await executeAttachmentTail(made.deps, batch)

    expect(made.fs.removeFile).not.toHaveBeenCalled()
    expect(tail.run).toMatchObject({ removed: 0, freedBytes: 0, failed: 0 })
    // 两段原因都在：计划期那段 + 复核那段（合成一句、按序拼接）。
    expect(tail.run.skipped).toMatch(/附件对象读不出/)
    expect(tail.run.skipped).toMatch(/无法复核独占/)
  })

  // tick 所有权（口径裁定）：'attachments' 跟尾走——尾进门 tick 一次；在飞删对象时读到的仍是这一步。
  it("附件尾的 tick 跟尾走：尾进门 tick 'attachments'，删对象在飞时 mid-action 读到的还是它", async () => {
    resetWriteProgress()
    const row = entry('session-a')
    const dir = trashDirOf(row.id, HOME)
    const made = world({ rows: [row], sizes: { [dir]: 100 }, logMethods: [] })
    made.fs.listDirs.mockImplementation(async () => [])
    made.fs.listFiles.mockImplementation(async (p: string) => (p === dir ? ['session.v4.jsonl.zstd'] : []))
    made.fs.readFile.mockImplementation(async () => logWith(IMAGE))
    made.fs.statFile.mockImplementation(async (p: string) => ({ size: p === imagePath(IMAGE) ? 7 : 0 }))
    const plan = await planTrashRemoval(made.deps, [row], [row])
    const batch = await planBatchImageAttachmentRemoval(made.deps, [{ id: row.id, dirs: plan.attachmentDirs }])
    await executeRemoval(made.deps, plan)

    writeProgress.begin('purge', [row.id], 1)
    const held = holdCalls(made.fs.removeFile)
    const tail = executeAttachmentTail(made.deps, batch)
    await vi.waitFor(() => { expect(held.waiting).toBe(1) })
    expect(readWriteProgress()).toMatchObject({ status: 'running', step: 'attachments' })
    held.release()
    await tail
    writeProgress.finish()
  })
})

describe('executeRemoval：执行器', () => {
  it('按计划顺序执行：unarchive 全部 → detach 有账本的成员 → 回收站行 → 盘上成员', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const x = member('session-x')
    const y = member('session-y')
    const sizes = {
      [trashDirOf(root.id, HOME)]: 100,
      [trashDirOf(kid.id, HOME)]: 40,
      [sessionDirOf('--p--', 'session-x', HOME)]: 20,
      [sessionDirOf('--p--', 'session-y', HOME)]: 10,
    }
    const { deps, calls, manifest } = execWorld({
      rows: [root, kid],
      sizes,
      members: { 'session-p': [x, y] },
      workspaceOf: (id) => (id === 'session-x' ? 'ws-1' : undefined),
    })
    const plan = await planTrashRemoval(deps, [root, kid], [root, kid])
    deps.fs.exists.mockClear()

    const result = await executeRemoval(deps, plan)

    expect(result).toEqual({ removed: 4, freedBytes: 170 })
    expect(result.freedBytes).toBe(plan.bytes)
    expect(calls).toEqual([
      'unarchive(session-p)', 'unarchive(session-k)', 'unarchive(session-x)', 'unarchive(session-y)',
      'detach(session-x,ws-1)',
      // 两行同属一份计划 ⇒ 清册一次落盘，离场通告在落盘之后逐行补（「摘行先于通告」不变）。
      `removeDir(${shortPath(trashDirOf(root.id, HOME))})`,
      `removeDir(${shortPath(trashDirOf(kid.id, HOME))})`,
      'evictLive(session-p)',
      'evictLive(session-k)',
      `removeDir(${shortPath(sessionDirOf('--p--', 'session-x', HOME))})`,
      'evictLive(session-x)',
      `removeDir(${shortPath(sessionDirOf('--p--', 'session-y', HOME))})`,
      'evictLive(session-y)',
    ])
    expect(await manifest.list()).toEqual([])
    // 执行器只认计划：不再回头问盘上目录在不在（计划就是执行前的闸）。
    expect(deps.fs.exists).not.toHaveBeenCalled()
  })

  // 步骤级 tick（写入进度）：映射住 `src/verbs/write-progress.ts`，这里钉成可观察的序列——放行闸挂在各动作点
  // 的替身上，放行点读 `readWriteProgress().step`（不给记录器加测试专用状态）。
  it('步骤序列：measuring（计划）→ checking（复查后）→ deleting（退归档集）→ ledger（摘账本）→ deleting（删目录）→ ledger（摘清册行）→ finishing（清缓存）→ attachments（批尾入口）', async () => {
    resetWriteProgress()
    const root = entry('session-p')
    const x = member('session-x')
    const { deps, manifest } = execWorld({
      rows: [root],
      sizes: { [trashDirOf(root.id, HOME)]: 100, [sessionDirOf('--p--', 'session-x', HOME)]: 20 },
      members: { 'session-p': [x] },
      workspaceOf: (id) => (id === 'session-x' ? 'ws-1' : undefined),
    })
    // 假件的 `manifest.remove` 不是 `vi.fn`，包一层原实现才挂得上放行闸。
    const remove = vi.fn(manifest.remove)
    manifest.remove = remove
    const heldMeasure = holdCalls(deps.host.subagentMembersOf)
    const heldCheck = holdCalls(deps.host.isArchived)
    const heldUnarchive = holdCalls(deps.host.unarchive)
    const heldDetach = holdCalls(deps.host.detach)
    const heldRemoveDir = holdCalls(deps.fs.removeDir)
    const heldRowRemove = holdCalls(remove)
    const heldCache = holdCalls(deps.host.dropProjectionCache)
    const { observed, at } = stepProbe()
    writeProgress.begin('purge', [root.id], 1)
    const planned = planTrashRemoval(deps, [root], [root])
    await at(heldMeasure)       // 计划期量目录进门：measuring
    const plan = await planned
    const run = executeRemoval(deps, plan)
    await at(heldCheck, 2)      // 首笔写前复查后的归档预读（名单两人）：checking
    await at(heldUnarchive, 2)  // 退归档集段：deleting
    await at(heldDetach)        // 摘账本：ledger
    await at(heldRemoveDir)     // 回收站行删目录：deleting
    await at(heldRowRemove)     // 摘清册行：ledger
    await at(heldCache)         // 行的清缓存：finishing
    await at(heldRemoveDir)     // 盘上成员删目录：deleting
    await at(heldCache)         // 成员的清缓存：finishing
    await run
    // 附件尾提到批级：尾进门 tick 一次，空计划也进这一步（唯一映射，执行器里不再有这一步）。
    const batch = await planBatchImageAttachmentRemoval(deps, [{ id: root.id, dirs: plan.attachmentDirs }])
    await executeAttachmentTail(deps, batch)
    const settled = readWriteProgress()
    observed.push(settled.status === 'running' ? settled.step : 'idle')
    writeProgress.finish()
    expectSteps(observed, ['measuring', 'checking', 'deleting', 'ledger', 'deleting', 'ledger', 'finishing', 'attachments'])
  })

  // `/empty` 的 k/N 按行（口径裁定）：每条**回收站行**的目录删除 + 清册摘除 + 通告完成后回调一次；
  // `plan.members` 的盘上成员循环不调（`/empty` 的 total 只数行）。
  it('onRowDone 每条回收站行一次；永久删除不发离场通告（ADR-0088），盘上成员不调', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const x = member('session-x')
    const { deps, calls } = execWorld({
      rows: [root, kid],
      sizes: {
        [trashDirOf(root.id, HOME)]: 100,
        [trashDirOf(kid.id, HOME)]: 40,
        [sessionDirOf('--p--', 'session-x', HOME)]: 20,
      },
      members: { 'session-p': [x] },
      workspaceOf: () => undefined,
    })
    const plan = await planTrashRemoval(deps, [root, kid], [root, kid])
    let rows = 0
    await executeRemoval(deps, plan, { onRowDone: () => { rows += 1; calls.push('rowDone') } })

    expect(rows).toBe(2)
    expect(calls).toEqual([
      'unarchive(session-p)', 'unarchive(session-k)', 'unarchive(session-x)',
      // 批：每行删完目录 tick 一次；清册落盘之后才逐行离场通告。
      `removeDir(${shortPath(trashDirOf(root.id, HOME))})`, 'rowDone',
      `removeDir(${shortPath(trashDirOf(kid.id, HOME))})`, 'rowDone',
      'evictLive(session-p)', 'evictLive(session-k)',
      `removeDir(${shortPath(sessionDirOf('--p--', 'session-x', HOME))})`,
      'evictLive(session-x)',
    ])
  })

  it('onRowDone 对失败行也恰好一次：done 计已处理条数，不是成功条数', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const rootDir = trashDirOf(root.id, HOME)
    const kidDir = trashDirOf(kid.id, HOME)
    const { deps } = execWorld({ rows: [root, kid], sizes: { [rootDir]: 100, [kidDir]: 40 } })
    const plan = await planTrashRemoval(deps, [root, kid], [root, kid])
    deps.fs.removeDir.mockImplementation(async (p: string) => {
      if (p === kidDir) throw new Error('EBUSY')
    })
    let rows = 0
    await failureOf(executeRemoval(deps, plan, { onRowDone: () => { rows += 1 } }))
    expect(rows).toBe(2)
  })

  // 归档态不是"删了就是删了"：unarchive 排在所有删除之前，中途失败时条目还在回收站、
  // 恢复路径也只按 wasArchived 迁移旧条目 ⇒ 不放回去就是静默丢用户的归档态（ADR-0040）。
  it('删到一半失败：还没删掉的会话放回归档态，已删掉的跳过（不造幽灵 id）', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const rootDir = trashDirOf(root.id, HOME)
    const kidDir = trashDirOf(kid.id, HOME)
    const { deps } = execWorld({ rows: [root, kid], sizes: { [rootDir]: 100, [kidDir]: 40 } })
    deps.host.isArchived.mockResolvedValue(true)
    const plan = await planTrashRemoval(deps, [root, kid], [root, kid])
    deps.fs.removeDir.mockImplementation(async (p: string) => {
      if (p === kidDir) throw new Error('EBUSY')
    })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error).toMatchObject({ code: 'sessiondelete/io', message: '删除回收站目录失败：Error: EBUSY' })
    expect(error.details).toBeUndefined()
    // 父目录已经删掉：回滚它只会在 registry 里留一条没有会话的归档 id。
    expect(deps.host.archive).toHaveBeenCalledTimes(1)
    expect(deps.host.archive).toHaveBeenCalledWith('session-k')
  })

  // 盘上成员没有回收站条目可走恢复路径：detach 成功后目录还在，失败回滚必须把原工作区补回去，
  // 否则它会以"未分组"留在 sessions/ 里；已删掉的成员跳过（用户重新归组就摘账本时响亮失败，见下面用例）。
  it('摘账本后删目录失败：目录还在的成员补回原工作区，已删掉的跳过', async () => {
    const x = member('session-x')
    const y = member('session-y')
    const xDir = sessionDirOf('--p--', 'session-x', HOME)
    const yDir = sessionDirOf('--p--', 'session-y', HOME)
    const { deps } = execWorld({
      rows: [],
      sizes: { [xDir]: 10, [yDir]: 20 },
      workspaceOf: () => 'ws-1',
    })
    const plan = await planOrphanRemoval(deps, [x, y])
    deps.fs.removeDir.mockImplementation(async (p: string) => {
      if (p === yDir) throw new Error('EBUSY')
    })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error.message).toContain('删除会话目录失败')
    // 只补还没删掉的那一条；x 目录已经删掉，补回去只会在 registry 里造幽灵归属。
    expect(deps.host.attach).toHaveBeenCalledTimes(1)
    expect(deps.host.attach).toHaveBeenCalledWith('session-y', 'ws-1', 'if-unassigned')
  })

  // detach 记录按执行序；回滚必须反向补回（与归档回滚同一条纪律）。
  it('工作区回滚按 detach 记录的反向顺序补回', async () => {
    const x = member('session-x')
    const y = member('session-y')
    const xDir = sessionDirOf('--p--', 'session-x', HOME)
    const yDir = sessionDirOf('--p--', 'session-y', HOME)
    const { deps } = execWorld({
      rows: [],
      sizes: { [xDir]: 10, [yDir]: 20 },
      workspaceOf: () => 'ws-1',
    })
    const plan = await planOrphanRemoval(deps, [x, y])
    // 第一条删目录就失败：x、y 都还在盘上，两条都要补回。
    deps.fs.removeDir.mockImplementation(async () => { throw new Error('EBUSY') })

    await failureOf(executeRemoval(deps, plan))

    expect(deps.host.attach.mock.calls.map((call) => call[0])).toEqual(['session-y', 'session-x'])
    for (const call of deps.host.attach.mock.calls) expect(call[2]).toBe('if-unassigned')
  })

  // 同批共享的盘上残离子成员：第一组 detach 后，第二组看到「已无归属」不是工作区变更，
  // 而是 ADR-0070 的空转成功。按旧归属摘错才会把第二组整条判失败。
  it('同批先手已摘的共享成员：执行时已无归属就跳过，不判「工作区已变更」', async () => {
    const x = member('session-x')
    const xDir = sessionDirOf('--p--', 'session-x', HOME)
    const { deps } = execWorld({ rows: [], sizes: { [xDir]: 10 }, workspaceOf: () => 'ws-1' })
    const plan = await planOrphanRemoval(deps, [x])
    // 计划建好之后，另一组已把这条成员 detach 掉。
    deps.host.workspaceOf.mockResolvedValue(undefined)

    await expect(executeRemoval(deps, plan)).resolves.toMatchObject({ removed: 1 })
    expect(deps.host.detach).not.toHaveBeenCalled()
    expect(deps.fs.removeDir).toHaveBeenCalledWith(xDir)
  })

  it('删目录之前就失败（摘账本）：整批还没删掉的会话都放回归档态', async () => {
    const root = entry('session-p')
    const x = member('session-x')
    const rootDir = trashDirOf(root.id, HOME)
    const { deps } = execWorld({
      rows: [root],
      sizes: { [rootDir]: 100, [sessionDirOf('--p--', 'session-x', HOME)]: 20 },
      members: { 'session-p': [x] },
      workspaceOf: () => 'ws-1',
    })
    deps.host.isArchived.mockResolvedValue(true)
    const plan = await planTrashRemoval(deps, [root], [root])
    deps.host.detach.mockImplementation(async () => { throw new Error('registry boom') })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error).toMatchObject({ code: 'sessiondelete/io', message: '摘账本失败：Error: registry boom' })
    expect(error.details).toBeUndefined()
    expect(deps.host.archive.mock.calls.map((call) => call[0]).sort()).toEqual(['session-p', 'session-x'])
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
  })

  it('恢复工作区失败：原错误仍在，回滚明细进 details.rollbackFailures', async () => {
    const x = member('session-x')
    const xDir = sessionDirOf('--p--', 'session-x', HOME)
    const { deps } = execWorld({ rows: [], sizes: { [xDir]: 10 }, workspaceOf: () => 'ws-1' })
    const plan = await planOrphanRemoval(deps, [x])
    deps.fs.removeDir.mockImplementation(async () => { throw new Error('EBUSY') })
    deps.host.attach.mockImplementation(async () => { throw new Error('registry down') })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error.code).toBe('sessiondelete/io')
    expect(error.message).toContain('删除会话目录失败：Error: EBUSY')
    const rollbackFailures: unknown = expect.arrayContaining([expect.stringContaining('恢复工作区失败')])
    expect(error.details).toMatchObject({ rollbackFailures })
  })

  it('执行前会话已被重新归组：摘账本响亮失败，不按旧归属摘错', async () => {
    const x = member('session-x')
    const xDir = sessionDirOf('--p--', 'session-x', HOME)
    const { deps } = execWorld({ rows: [], sizes: { [xDir]: 10 }, workspaceOf: () => 'ws-1' })
    const plan = await planOrphanRemoval(deps, [x])
    deps.host.workspaceOf.mockResolvedValue('ws-2')

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error.message).toContain('会话工作区已变更，请重试')
    expect(deps.host.detach).not.toHaveBeenCalled()
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
  })

  // 计划时未归属、执行前被挂到工作区：同样算「与计划不一致」，不能删目录后把归属留在 registry。
  it('计划时未归属、执行前被挂上工作区：响亮失败，不留下幽灵归属', async () => {
    const x = member('session-x')
    const xDir = sessionDirOf('--p--', 'session-x', HOME)
    const { deps } = execWorld({ rows: [], sizes: { [xDir]: 10 }, workspaceOf: () => undefined })
    const plan = await planOrphanRemoval(deps, [x])
    deps.host.workspaceOf.mockResolvedValue('ws-1')

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error.message).toContain('会话工作区已变更，请重试')
    expect(deps.host.detach).not.toHaveBeenCalled()
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
  })

  it('删除前没归档的会话：失败也不凭空归档', async () => {
    const root = entry('session-p')
    const rootDir = trashDirOf(root.id, HOME)
    const { deps } = execWorld({ rows: [root], sizes: { [rootDir]: 100 } })
    const plan = await planTrashRemoval(deps, [root], [root])
    deps.fs.removeDir.mockImplementation(async () => { throw new Error('EBUSY') })

    await failureOf(executeRemoval(deps, plan))

    expect(deps.host.archive).not.toHaveBeenCalled()
  })

  // 回滚按删除前读到的归档实况逐条判，不按清册的 `wasArchived` 整批猜（ADR-0040）：
  // 同一批里混合归档与未归档时，只放回原本归档着的那条。
  it('同批混合归档与未归档：失败时只放回原本归档着的那条', async () => {
    const archived = entry('session-archived')
    const plain = entry('session-plain')
    const archivedDir = trashDirOf(archived.id, HOME)
    const plainDir = trashDirOf(plain.id, HOME)
    const { deps } = execWorld({
      rows: [archived, plain],
      sizes: { [archivedDir]: 100, [plainDir]: 60 },
    })
    deps.host.isArchived.mockImplementation(async (id) => id === 'session-archived')
    const plan = await planTrashRemoval(deps, [archived, plain], [archived, plain])
    deps.fs.removeDir.mockImplementation(async () => { throw new Error('EBUSY') })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error.message).toContain('删除回收站目录失败')
    expect(deps.host.archive.mock.calls.map((call) => call[0])).toEqual(['session-archived'])
  })

  it('归档态放不回去：原错误仍在，回滚失败进 details.rollbackFailures', async () => {
    const root = entry('session-p')
    const rootDir = trashDirOf(root.id, HOME)
    const { deps } = execWorld({ rows: [root], sizes: { [rootDir]: 100 } })
    deps.host.isArchived.mockResolvedValue(true)
    const plan = await planTrashRemoval(deps, [root], [root])
    deps.fs.removeDir.mockImplementation(async () => { throw new Error('EBUSY') })
    deps.host.archive.mockImplementation(async () => { throw new Error('registry down') })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error.code).toBe('sessiondelete/io')
    const rollbackFailures: unknown = expect.arrayContaining([expect.stringContaining('恢复归档失败')])
    expect(error.details).toMatchObject({ rollbackFailures })
    expect(error.message).toContain('删除回收站目录失败：Error: EBUSY')
  })

  // 目录计划时就缺席的行也在 unarchive 名单里（那一步顺带清幽灵 id），但它已经没有本体可挂：
  // 失败时再 archive 一次，只会在 registry 里造一条幽灵 id（与删掉目录后跳过同一条理由）。
  it('计划时就缺席的行：失败也不重新归档，不造幽灵 id', async () => {
    const gone = entry('session-gone')
    const here = entry('session-here')
    const goneDir = trashDirOf(gone.id, HOME)
    const hereDir = trashDirOf(here.id, HOME)
    const { deps } = execWorld({
      rows: [gone, here],
      sizes: { [hereDir]: 100 },
      missing: [goneDir],
    })
    deps.host.isArchived.mockResolvedValue(true)
    const plan = await planTrashRemoval(deps, [gone, here], [gone, here])
    expect(plan.trash.map((row) => row.present)).toEqual([false, true])
    deps.fs.removeDir.mockImplementation(async (p: string) => {
      if (p === hereDir) throw new Error('EBUSY')
    })

    await failureOf(executeRemoval(deps, plan))

    expect(deps.host.archive.mock.calls.map((call) => call[0])).toEqual(['session-here'])
  })

  it('计划之后、执行之前有会话转为在跑 ⇒ 执行器再查一次 live，拒绝且零写', async () => {
    const root = entry('session-p')
    const { deps } = execWorld({ rows: [root], sizes: { [trashDirOf(root.id, HOME)]: 100 } })
    const plan = await planTrashRemoval(deps, [root], [root])
    // 计划期准入已通过；模拟附件引用全 home 扫描期间用户 resume 了这条会话。
    deps.host.isLive = vi.fn(async (id: string) => id === 'session-p')

    await expect(executeRemoval(deps, plan)).rejects.toMatchObject({ code: 'sessiondelete/live' })
    expect(deps.host.unarchive).not.toHaveBeenCalled()
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
  })

  it('成功回执的字节念计划里的 bytes（执行器不另算一遍）', async () => {
    const root = entry('session-p')
    const rootDir = trashDirOf(root.id, HOME)
    const { deps } = execWorld({ rows: [root], sizes: { [rootDir]: 100 } })
    // 只手造一份「计划合计 ≠ 逐条之和」的计划：两边各算一次时，只有它看得出谁说了算。
    const plan: RemovalPlan = {
      kind: 'trash',
      trash: [{ entry: root, dir: rootDir, present: true, bytes: 100 }],
      members: [],
      unarchive: [root.sessionId],
      bytes: 999,
      attachmentDirs: [],
    }

    const result = await executeRemoval(deps, plan)

    expect(result).toEqual({ removed: 1, freedBytes: 999 })
  })

  it('回收站目录缺席的行：不删目录、仍摘清册行、计 1 条 0 字节', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const rootDir = trashDirOf(root.id, HOME)
    const goneDir = trashDirOf(kid.id, HOME)
    const { deps, manifest } = execWorld({ rows: [root, kid], sizes: { [rootDir]: 100 }, missing: [goneDir] })

    const plan = await planTrashRemoval(deps, [root, kid], [root, kid])
    const result = await executeRemoval(deps, plan)

    expect(plan.trash.map((row) => row.present)).toEqual([true, false])
    expect(result).toEqual({ removed: 2, freedBytes: 100 })
    expect(deps.fs.removeDir).toHaveBeenCalledTimes(1)
    expect(deps.fs.removeDir).toHaveBeenCalledWith(rootDir)
    expect(await manifest.list()).toEqual([])
    // 目录不在也照样摘活体、如实通告：那一行（如果有）不该留到重连。
    expect(deps.host.evictLive).toHaveBeenCalledWith('session-k')
  })

  it('回收站行删到一半失败（trash 计划）：io + 现有标签、无 details、已删的不回滚', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const rootDir = trashDirOf(root.id, HOME)
    const kidDir = trashDirOf(kid.id, HOME)
    const { deps, manifest } = execWorld({ rows: [root, kid], sizes: { [rootDir]: 100, [kidDir]: 40 } })
    const plan = await planTrashRemoval(deps, [root, kid], [root, kid])
    deps.fs.removeDir.mockImplementation(async (p: string) => {
      if (p === kidDir) throw new Error('boom')
    })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error).toMatchObject({ code: 'sessiondelete/io', message: '删除回收站目录失败：Error: boom' })
    expect(error.details).toBeUndefined()
    // 已经删掉的第一行不回滚（永久删除没有回收站这一层可退），失败那一行连清册行都还在。
    expect(await manifest.list()).toEqual([kid])
    expect(deps.host.evictLive).toHaveBeenCalledWith('session-p')
    expect(deps.host.evictLive).not.toHaveBeenCalledWith('session-k')
  })

  it('批内清册落盘失败：整份计划失败、清册行都还在、零离场通告（摘行先于通告）', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const rootDir = trashDirOf(root.id, HOME)
    const kidDir = trashDirOf(kid.id, HOME)
    const { deps, manifest } = execWorld({ rows: [root, kid], sizes: { [rootDir]: 100, [kidDir]: 40 } })
    const plan = await planTrashRemoval(deps, [root, kid], [root, kid])
    // 多行计划走批内清册缓冲：失败落在一次落盘上，不是某一行。
    failBatchRemove(manifest, (id) => id === root.id, 'manifest boom')

    const error = await failureOf(executeRemoval(deps, plan))

    // 失败标签说清是摘清册行、不是删目录；trash 计划不带部分回执（回执只由 kind='orphan' 派生）。
    expect(error).toMatchObject({
      code: 'sessiondelete/io',
      message: '摘除回收站条目失败：Error: manifest boom',
    })
    expect(error.details).toBeUndefined()
    // 落盘失败：这一批一行都没摘走，下一次对账再按目录不在收。
    expect((await manifest.list()).map((row) => row.id).sort()).toEqual([kid.id, root.id].sort())
    // 通告只在清册落盘成功之后：这一批一条都没发。
    expect(deps.host.evictLive).not.toHaveBeenCalledWith('session-p')
    expect(deps.host.evictLive).not.toHaveBeenCalledWith('session-k')
    expect(deps.host.announceRemoved).not.toHaveBeenCalled()
  })

  it('批内 remove 当场抛（防御支）：已处理行的摘除在失败出口照常落盘并发通告', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const rootDir = trashDirOf(root.id, HOME)
    const kidDir = trashDirOf(kid.id, HOME)
    const { deps, manifest } = execWorld({ rows: [root, kid], sizes: { [rootDir]: 100, [kidDir]: 40 } })
    const plan = await planTrashRemoval(deps, [root, kid], [root, kid])
    // 生产里 `remove` 只会因落盘失败而抛；这里直接让第二条抛，钉失败出口的「尽力落盘已处理行」。
    const begin = manifest.beginBatch.bind(manifest)
    manifest.beginBatch = () => {
      const batch = begin()
      return {
        ...batch,
        async remove(id: string) {
          if (id === kid.id) throw new Error('manifest boom')
          await batch.remove(id)
        },
      }
    }

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error).toMatchObject({
      code: 'sessiondelete/io',
      message: '摘除回收站条目失败：Error: manifest boom',
    })
    // root 的目录已删、摘除还在缓冲里：失败出口把它落盘并补通告；失败这一条留在清册，由对账按目录不在收。
    expect((await manifest.list()).map((row) => row.id)).toEqual([kid.id])
    expect(deps.host.evictLive).toHaveBeenCalledWith('session-p')
    expect(deps.host.evictLive).not.toHaveBeenCalledWith('session-k')
    expect(deps.host.announceRemoved).not.toHaveBeenCalled()
  })

  it('水位先成功后整批失败：已落盘那一段照旧补通告，后续失败不回滚它', async () => {
    const rows = [entry('session-a'), entry('session-b'), entry('session-c')]
    const sizes = Object.fromEntries(rows.map((row) => [trashDirOf(row.id, HOME), 10]))
    const { deps, manifest } = execWorld({ rows, sizes })
    const plan = await planTrashRemoval(deps, rows, rows)
    // 每两条落一次盘（模拟水位）；第三条的 remove 模拟落盘失败。顺序按计划，不假设输入序。
    const order = plan.trash.map((row) => row.entry.sessionId)
    const ids = plan.trash.map((row) => row.entry.id)
    const begin = manifest.beginBatch.bind(manifest)
    manifest.beginBatch = () => {
      const batch = begin()
      let pending = 0
      let removes = 0
      return {
        ...batch,
        async remove(id: string) {
          removes += 1
          if (removes === 3) throw new Error('manifest boom')
          await batch.remove(id)
          pending += 1
          if (pending === 2) {
            pending = 0
            await batch.flush()
          }
        },
      }
    }

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error).toMatchObject({
      code: 'sessiondelete/io',
      message: '摘除回收站条目失败：Error: manifest boom',
    })
    // 第一段真的落了盘：通告与缓存收尾已经补过，不因后一段失败而丢。
    expect(deps.host.evictLive).toHaveBeenCalledWith(order[0])
    expect(deps.host.evictLive).toHaveBeenCalledWith(order[1])
    expect(deps.host.evictLive).not.toHaveBeenCalledWith(order[2])
    // 失败那条留在清册里，下一次对账按「目录不在」收。
    expect((await manifest.list()).map((row) => row.id)).toEqual([ids[2]])
  })

  it('盘上成员删失败（trash 计划）：删除盘上后代目录失败、无 details', async () => {
    const root = entry('session-p')
    const rootDir = trashDirOf(root.id, HOME)
    const memberDir = sessionDirOf('--p--', 'session-x', HOME)
    const { deps, manifest } = execWorld({
      rows: [root],
      sizes: { [rootDir]: 100, [memberDir]: 20 },
      members: { 'session-p': [member('session-x')] },
    })
    const plan = await planTrashRemoval(deps, [root], [root])
    deps.fs.removeDir.mockImplementation(async (p: string) => {
      if (p === memberDir) throw new Error('boom')
    })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error).toMatchObject({ code: 'sessiondelete/io', message: '删除盘上后代目录失败：Error: boom' })
    expect(error.details).toBeUndefined()
    expect(await manifest.list()).toEqual([]) // 回收站行已在成员之前删干净，不回滚
    expect(deps.host.evictLive).not.toHaveBeenCalledWith('session-x')
  })

  it('回执只看 kind：orphan 计划里回收站行失败同样带部分回执', async () => {
    const root = entry('session-p')
    const rootDir = trashDirOf(root.id, HOME)
    const { deps } = execWorld({ rows: [root], sizes: { [rootDir]: 100 } })
    // 生产里 orphan 计划的 trash 恒为空（orphan-clean 只删盘上目录）；只手造这一格，钉住
    // 「回执由 kind 派生，不看失败的那一行来自哪一段」。
    const plan: RemovalPlan = {
      kind: 'orphan',
      trash: [{ entry: root, dir: rootDir, present: true, bytes: 100 }],
      members: [],
      unarchive: [root.sessionId],
      bytes: 100,
      attachmentDirs: [],
    }
    deps.fs.removeDir.mockImplementation(async () => { throw new Error('boom') })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error).toMatchObject({
      code: 'sessiondelete/io',
      message: '删除回收站目录失败：Error: boom',
      details: { removed: 0, freedBytes: 0, failedSessionId: 'session-p' },
    })
  })

  it('orphan 删到一半失败：删除会话目录失败 + 部分回执', async () => {
    const rootDir = sessionDirOf('--p--', 'session-root', HOME)
    const kidDir = sessionDirOf('--p--', 'session-kid', HOME)
    const { deps } = execWorld({
      rows: [],
      sizes: { [rootDir]: 100, [kidDir]: 60 },
      workspaceOf: (id) => (id === 'session-kid' ? 'ws-1' : undefined),
    })
    const plan = await planOrphanRemoval(deps, [member('session-root'), member('session-kid')])
    deps.fs.removeDir.mockImplementation(async (p: string) => {
      if (p === kidDir) throw new Error('boom')
    })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error).toMatchObject({
      code: 'sessiondelete/io',
      message: '删除会话目录失败：Error: boom',
      details: { removed: 1, freedBytes: 100, failedSessionId: 'session-kid' },
    })
    expect(deps.host.evictLive).toHaveBeenCalledWith('session-root')
    expect(deps.host.evictLive).not.toHaveBeenCalledWith('session-kid')
  })

  // 部分回执与回滚失败要同框：客户端按 details.removed/freedBytes 显示「已经发生了多少」，
  // 回滚失败只能追加 rollbackFailures（ADR-0040），不能把已经发生的删除报成 0。
  it('orphan 部分回执 + 归档放不回：两份 details 同时在', async () => {
    const rootDir = sessionDirOf('--p--', 'session-root', HOME)
    const kidDir = sessionDirOf('--p--', 'session-kid', HOME)
    const { deps } = execWorld({
      rows: [],
      sizes: { [rootDir]: 100, [kidDir]: 60 },
    })
    deps.host.isArchived.mockResolvedValue(true)
    const plan = await planOrphanRemoval(deps, [member('session-root'), member('session-kid')])
    deps.fs.removeDir.mockImplementation(async (p: string) => {
      if (p === kidDir) throw new Error('EBUSY')
    })
    deps.host.archive.mockImplementation(async () => { throw new Error('registry down') })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error.code).toBe('sessiondelete/io')
    expect(error.details).toMatchObject({
      removed: 1,
      freedBytes: 100,
      failedSessionId: 'session-kid',
    })
    const rollbackFailures: unknown = expect.arrayContaining([expect.stringContaining('恢复归档失败')])
    expect(error.details).toMatchObject({ rollbackFailures })
  })

  it('端口抛的已是本仓动词码：原样抛出，不折成 io、不改码', async () => {
    const root = entry('session-p')
    const { deps } = execWorld({ rows: [root], sizes: { [trashDirOf(root.id, HOME)]: 5 } })
    const plan = await planTrashRemoval(deps, [root], [root])
    const coded = verbError('not-found', '这一组已经不在了')
    deps.host.unarchive.mockImplementation(async () => { throw coded })

    await expect(executeRemoval(deps, plan)).rejects.toBe(coded)
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
  })

  it('purge 的 unarchive 失败：取消归档失败、io、无 details、零删目录、清册不动', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const { deps, manifest } = execWorld({
      rows: [root, kid],
      sizes: { [trashDirOf(root.id, HOME)]: 100, [trashDirOf(kid.id, HOME)]: 40 },
    })
    const plan = await planTrashRemoval(deps, [root, kid], [root, kid])
    deps.host.unarchive.mockImplementation(async () => { throw new Error('archive boom') })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error).toMatchObject({ code: 'sessiondelete/io', message: '取消归档失败：Error: archive boom' })
    expect(error.details).toBeUndefined()
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
    expect(deps.host.detach).not.toHaveBeenCalled()
    expect(await manifest.list()).toHaveLength(2)
  })

  it('purge 的归档实况预读失败：读取归档状态失败、io、零写入、清册不动', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const { deps, manifest } = execWorld({
      rows: [root, kid],
      sizes: { [trashDirOf(root.id, HOME)]: 100, [trashDirOf(kid.id, HOME)]: 40 },
    })
    const plan = await planTrashRemoval(deps, [root, kid], [root, kid])
    deps.host.isArchived.mockImplementation(async () => { throw new Error('probe boom') })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error).toMatchObject({ code: 'sessiondelete/io', message: '读取归档状态失败：Error: probe boom' })
    expect(error.details).toBeUndefined()
    expect(deps.host.unarchive).not.toHaveBeenCalled()
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
    expect(await manifest.list()).toHaveLength(2)
  })

  it('purge 的 detach 失败：摘账本失败、io、无 details、零删目录', async () => {
    const root = entry('session-p')
    const { deps, manifest } = execWorld({
      rows: [root],
      sizes: { [trashDirOf(root.id, HOME)]: 100, [sessionDirOf('--p--', 'session-x', HOME)]: 20 },
      members: { 'session-p': [member('session-x')] },
    })
    const plan = await planTrashRemoval(deps, [root], [root])
    deps.host.detach.mockImplementation(async () => { throw new Error('detach boom') })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error).toMatchObject({ code: 'sessiondelete/io', message: '摘账本失败：Error: detach boom' })
    expect(error.details).toBeUndefined()
    expect(deps.host.unarchive).toHaveBeenCalledWith('session-x')
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
    expect(await manifest.list()).toHaveLength(1)
  })

  it('orphan 的 unarchive 失败保留原始错误（不包装成动词码）', async () => {
    const { deps } = execWorld({ rows: [], sizes: { [sessionDirOf('--p--', 'session-root', HOME)]: 100 } })
    const plan = await planOrphanRemoval(deps, [member('session-root')])
    const boom = new Error('archive boom')
    deps.host.unarchive.mockImplementation(async () => { throw boom })

    await expect(executeRemoval(deps, plan)).rejects.toBe(boom)
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
  })

  it('orphan 的 detach 失败同样原样抛出', async () => {
    const { deps } = execWorld({ rows: [], sizes: { [sessionDirOf('--p--', 'session-root', HOME)]: 100 } })
    const plan = await planOrphanRemoval(deps, [member('session-root')])
    const boom = new Error('detach boom')
    deps.host.detach.mockImplementation(async () => { throw boom })

    await expect(executeRemoval(deps, plan)).rejects.toBe(boom)
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
  })

  it('通告走 member-presence：evictLive 回 unknown 时不发 announceRemoved', async () => {
    const root = entry('session-p')
    const { deps } = execWorld({
      rows: [root],
      sizes: { [trashDirOf(root.id, HOME)]: 5 },
      evicted: 'unknown',
    })
    const plan = await planTrashRemoval(deps, [root], [root])

    const result = await executeRemoval(deps, plan)

    expect(result).toEqual({ removed: 1, freedBytes: 5 })
    expect(deps.host.evictLive).toHaveBeenCalledWith('session-p')
    expect(deps.host.announceRemoved).not.toHaveBeenCalled()
  })

  it('空计划：零条零字节、不碰盘也不碰宿主', async () => {
    const { deps } = execWorld({ rows: [] })
    const plan = await planOrphanRemoval(deps, [])

    const result = await executeRemoval(deps, plan)

    expect(result).toEqual({ removed: 0, freedBytes: 0 })
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
    expect(deps.host.unarchive).not.toHaveBeenCalled()
  })

  it('逐会话删缓存：只删这一趟真删掉的会话，不按计划名单批量', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const x = member('session-x')
    const y = member('session-y')
    const sizes = {
      [trashDirOf(root.id, HOME)]: 100,
      [trashDirOf(kid.id, HOME)]: 40,
      [sessionDirOf('--p--', 'session-x', HOME)]: 20,
      [sessionDirOf('--p--', 'session-y', HOME)]: 10,
    }
    const { deps } = execWorld({ rows: [root, kid], sizes, members: { 'session-p': [x, y] } })
    const plan = await planTrashRemoval(deps, [root, kid], [root, kid])

    await executeRemoval(deps, plan)

    // 两代写法都算同一个会话：原写法 + bare 写法一起带过去（删除面自己去重）。
    expect(deps.host.dropProjectionCache.mock.calls.map(([ids]) => ids)).toEqual([
      ['session-p', 'p'], ['session-k', 'k'], ['session-x', 'x'], ['session-y', 'y'],
    ])
  })

  it('目录已不在的幽灵行：清册行摘掉后同样删它的缓存', async () => {
    const root = entry('session-p')
    const gone = entry('session-g', { parentEntryId: root.id })
    const rootDir = trashDirOf(root.id, HOME)
    const goneDir = trashDirOf(gone.id, HOME)
    const { deps } = execWorld({ rows: [root, gone], sizes: { [rootDir]: 100 }, missing: [goneDir] })
    const plan = await planTrashRemoval(deps, [root, gone], [root, gone])

    await executeRemoval(deps, plan)

    expect(deps.host.dropProjectionCache.mock.calls.map(([ids]) => ids)).toEqual([['session-p', 'p'], ['session-g', 'g']])
  })

  it('删到一半失败：只删已经删成的那些会话的缓存', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const rootDir = trashDirOf(root.id, HOME)
    const kidDir = trashDirOf(kid.id, HOME)
    const { deps } = execWorld({ rows: [root, kid], sizes: { [rootDir]: 100, [kidDir]: 40 } })
    const plan = await planTrashRemoval(deps, [root, kid], [root, kid])
    deps.fs.removeDir.mockImplementation(async (p: string) => {
      if (p === kidDir) throw new Error('boom')
    })

    await failureOf(executeRemoval(deps, plan))

    expect(deps.host.dropProjectionCache.mock.calls.map(([ids]) => ids)).toEqual([['session-p', 'p']])
  })

  it('盘上目录本来就不在的成员不删缓存（它不是这一趟从回收站删掉的）', async () => {
    const { deps } = execWorld({ rows: [], sizes: {}, missing: [sessionDirOf('--p--', 'session-x', HOME)] })
    const plan = await planOrphanRemoval(deps, [member('session-x')])

    await executeRemoval(deps, plan)

    expect(deps.host.dropProjectionCache).not.toHaveBeenCalled()
  })

  it('缓存删除失败不影响会话删除（收尾只 warning）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const root = entry('session-p')
    const { deps } = execWorld({
      rows: [root],
      sizes: { [trashDirOf(root.id, HOME)]: 5 },
      dropProjectionCache: () => { throw new Error('boom') },
    })
    const plan = await planTrashRemoval(deps, [root], [root])

    await expect(executeRemoval(deps, plan)).resolves.toEqual({
      removed: 1, freedBytes: 5,
    })
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

const ROOT = resolve(fileURLToPath(import.meta.url), '../..')

/** 唯一允许删目录的家。 */
const REMOVE_DIR_HOME = 'src/verbs/permanent-removal.ts'
/** 比 `deps.fs.removeDir(` 宽一格：换个接收者（`fs.removeDir(`、`io.fs.removeDir(`）也躲不过。 */
const REMOVE_DIR_CALL = /\bfs\.removeDir\s*\(/

/** 唯一允许开 journal 的三个家：定义处，与删除 / 恢复这两条要逆序回滚的动词。 */
const JOURNAL_HOMES = [
  'src/verbs/member-journal.ts',
  'src/verbs/delete-session.ts',
  'src/verbs/restore-session.ts',
] as const

const CREATE_JOURNAL_CALL = /\bcreateJournal\s*\(/

interface SourceHit {
  readonly file: string
  readonly line: number
  readonly text: string
}

function walkSrc(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'lib' || entry === '.git') continue
    const p = join(dir, entry)
    if (statSync(p).isDirectory()) walkSrc(p, out)
    else if (/\.(ts|tsx)$/.test(entry)) out.push(p)
  }
  return out
}

/** 扫 `src` 下全部 `.ts|.tsx`；路径统一成 `/` 分隔，命中定位到行。 */
function scanSrc(pattern: RegExp): SourceHit[] {
  return walkSrc(join(ROOT, 'src')).flatMap((file) => {
    const relative = file.slice(ROOT.length + 1).replace(/\\/g, '/')
    return readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .flatMap((text, index) => (pattern.test(text) ? [{ file: relative, line: index + 1, text: text.trim() }] : []))
  })
}

function violations(hits: readonly SourceHit[], allowed: readonly string[]): string[] {
  return hits
    .filter((hit) => !allowed.includes(hit.file))
    .map((hit) => `${hit.file}: ${hit.line}  ${hit.text}`)
}

function filesWithHits(hits: readonly SourceHit[]): string[] {
  return [...new Set(hits.map((hit) => hit.file))]
}

/**
 * 删目录在动词面由 `RemovalDeps` 收口（`CoreDeps` / `DeleteSessionDeps` 上都没有 `removeDir`），
 * 但组合根与路由持有全量的 `DeleteDeps`，类型面挡不住那里新长出的第二处调用——「唯一调用处」
 * 继续扫源码。
 */
describe('永久删除是唯一的删目录者', () => {
  it('fs.removeDir 只在 permanent-removal 里被调用', () => {
    expect(violations(scanSrc(REMOVE_DIR_CALL), [REMOVE_DIR_HOME])).toEqual([])
  })

  it('扫描不是空转：允许的家还命中着（删空执行器不会让上一条变绿）', () => {
    expect(filesWithHits(scanSrc(REMOVE_DIR_CALL))).toContain(REMOVE_DIR_HOME)
  })
})

/**
 * journal 只服务"一次成员移动"（有反向动作）；永久删除没有可回滚的那一半，所以不许再开一个。
 *
 * 在场通告已由 `PresenceCapability` 在依赖面收口（`CoreDeps.host` 是 `HostCorePort`，不含在场三件，
 * `tests/deps.test.ts` 钉住）；journal 的 import confinement 无法用类型表达，只能继续扫源码。
 * orphan-clean 的「委托给执行器」结构同理（它的用例里扫）；purge 那一半已由 `createTrashScope`
 * 的签名收口（执行器按调用点注入，作用域够不着删除面）。
 */
describe('journal 只服务可回滚的成员移动', () => {
  it('createJournal( 只在 member-journal 定义、delete / restore 调用', () => {
    expect(violations(scanSrc(CREATE_JOURNAL_CALL), JOURNAL_HOMES)).toEqual([])
  })

  it('扫描不是空转：每个允许的家都还命中着（删空一个文件不会让它变绿）', () => {
    const journalFiles = filesWithHits(scanSrc(CREATE_JOURNAL_CALL))
    for (const home of JOURNAL_HOMES) {
      expect(journalFiles).toContain(home)
    }
  })
})
