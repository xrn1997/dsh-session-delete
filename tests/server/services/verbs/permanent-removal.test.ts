/**
 * 永久删除的**只读计划**：`/list` 显示移入时的清册快照，`/release-preview` 与
 * purge / orphan-clean 的删除计划都按盘上实测。
 *
 * 这些用例钉的是计划侧的口径（与 purge / orphan-clean 共用同一批 helper）：
 * 回收站目录实测、孩子折进 `subagentBytes`、盘上后代按**全部清册 id** 排除并按 bare id 去重、
 * 目录缺席的成员不算残留、`sessionQuery` 缺席不抛、活体准入在零写之前、`unarchive` 覆盖谁。
 *
 * 后半是执行器：计划怎么排、写就怎么做（顺序、统计、目录缺席、部分回执与失败措辞）。
 */
import zlib from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import type { EvictionOutcome } from '../../../../src/server/adapters/ports/host-port.js'
import {
  sessionDirForId,
  sessionDirOf,
  trashDirOf,
  type TrashEntry,
} from '../../../../src/server/services/trash/entry.js'
import {
  attachmentPathOf,
  beginBatchAttachmentCleanup,
  planBatchAttachmentRemoval,
} from '../../../../src/server/services/trash/attachments.js'
import { unreadableCandidatesReason } from '../../../../src/server/services/trash/attachment-removal.js'
import { visibleGroups } from '../../../../src/server/services/trash/groups.js'
import { verbError } from '../../../../src/server/errors.js'
import {
  executeRemoval,
  measureGroups,
  planOrphanRemoval,
  planGroups,
  plannedAttachmentDirs,
  planTrashRemoval,
  type RemovalPlan,
} from '../../../../src/server/services/verbs/permanent-removal.js'
import {
  readWriteProgress,
  resetWriteProgress,
  writeProgress,
} from '../../../../src/server/services/verbs/write-progress.js'
import { createLogWorld, expectSteps, failureOf, holdCalls, stepProbe, trashEntry } from '../../../support/world.js'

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
const imageLog = () =>
  zlib.zstdCompressSync(
    Buffer.from(
      `${JSON.stringify({ type: 'session', version: 4, id: 'session-a', createdAt: 1, cwd: 'C:/p' })}\n` +
        `${JSON.stringify({
          type: 'user/message',
          time: 2,
          data: {
            source: { kind: 'user' },
            content: [
              {
                type: 'image',
                attachment: { attachmentId: IMAGE, mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
              },
            ],
          },
        })}\n`,
      'utf8',
    ),
  )

/** `exists` 与 `sizeOfDir` 之间目录消失时 Node 抛的那种错误（判据只看 `code`）。 */
function enoent(path: string): Error {
  return Object.assign(new Error(`ENOENT: no such file or directory, scandir '${path}'`), { code: 'ENOENT' })
}

describe('planGroups：/list 的默认读（O(行)、零递归测量）', () => {
  it('只算清册快照合计与计数；盘上已删的幽灵后代不计数、也不量盘', async () => {
    const root = entry('session-p', { sizeBytes: 100 })
    const kid = entry('session-kA', { parentEntryId: root.id, sizeBytes: 50 })
    const ghost = { sessionId: 'session-ghost', projectDir: '--p--' }
    const live = { sessionId: 'session-live', projectDir: '--p--' }
    const { deps, groups } = world({
      rows: [root, kid],
      members: { [root.sessionId]: [ghost, live] },
      missing: [sessionDirForId('--p--', 'session-ghost', HOME)],
    })

    const [group] = await planGroups(deps, [root, kid], groups)

    // 清册快照：父 100 + 在册孩子 50；盘上的 session-live 不在清册里，不进 groupBytes。
    expect(group?.groupBytes).toBe(150)
    expect(group?.subagentCount).toBe(1)
    // 盘上后代两个，只有一个目录还在：幽灵不计数。
    expect(group?.strandedCount).toBe(1)
  })
})

describe('measureGroups：释放量预览的全量测量', () => {
  it('releaseBytes 用回收站目录的实测字节，不用清册里记的 sizeBytes', async () => {
    const root = entry('session-a', { sizeBytes: 1 })
    const dir = trashDirOf(root.id, HOME)
    const { deps, groups } = world({ rows: [root], sizes: { [dir]: 4096 } })

    const [group] = await measureGroups(deps, [root], groups)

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

    const [group] = await measureGroups(deps, rows, groups)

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

    const planned = await measureGroups(deps, rows, groups)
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

    const [group] = await measureGroups(deps, [root], groups)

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

    const [group] = await measureGroups(deps, rows, groups)

    // 成员是**测量读数**（含 projectDir）：账本归属格不随释放量预览走，
    // 对照用例在 purge 那一组——那里 executor 摘账本还要 workspaceId。
    expect(group?.members).toEqual([
      {
        sessionId: 'session-x',
        projectDir: '--p--',
        dir: sessionDirOf('--p--', 'session-x', HOME),
        bytes: 100,
      },
    ])
    expect(group?.strandedCount).toBe(1)
    expect(group?.strandedBytes).toBe(100)
    expect(group?.trash.find((row) => row.entry.id === kid.id)).toEqual({
      entry: kid,
      dir: kidDir,
      present: false,
      bytes: 0,
    })
    expect(group?.subagentBytes).toBe(0)
    expect(group?.releaseBytes).toBe(4096 + 100)
    expect(deps.fs.sizeOfDir).not.toHaveBeenCalledWith(kidDir)
    expect(deps.fs.sizeOfDir).not.toHaveBeenCalledWith(goneDir)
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

    const planned = await measureGroups(deps, [a, b], groups)

    expect(planned[0]?.members.map((item) => item.sessionId)).toEqual(['session-x'])
    expect(planned[1]?.members).toEqual([])
    expect(planned[0]?.strandedBytes).toBe(50)
    expect(planned[1]?.strandedBytes).toBe(0)
    expect(deps.fs.sizeOfDir).toHaveBeenCalledTimes(3) // 两个根目录 + 这一个成员
  })

  // 宿主目录段编码（`sessionDirForId`）：盘上成员的 session id 含 `~` / 非 ASCII 时，目录名是
  // 编码段而不是原始 id——拿原始 id 拼路径会量不到，计划里少算这一份残留。
  // 有界并发（`VISIBLE_MEASURE_CONCURRENCY`）：一次刷新**共用一扇窗**。旧实现是「外 8 组 × 组内 8 孩子」，
  // 几百组 × 几百孩子时会同时挂起上千个盘上递归量尺寸；现在组与孩子排同一条队列。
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

    const [group] = await measureGroups(deps, [root, kid], groups)

    expect(group?.trash.find((row) => row.entry.id === kid.id)).toEqual({
      entry: kid,
      dir: kidDir,
      present: false,
      bytes: 0,
    })
    expect(group?.releaseBytes).toBe(100)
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

    const [group] = await measureGroups(deps, [root], groups)

    expect(group?.members).toEqual([])
    expect(group?.strandedBytes).toBe(0)
    expect(group?.releaseBytes).toBe(100)
    expect(deps.host.workspaceOf).not.toHaveBeenCalled()
  })

  describe('递归测量时子文件消失，根目录仍在', () => {
    const root = entry('session-p')
    const rootDir = trashDirOf(root.id, HOME)
    const memberDir = sessionDirOf('--p--', 'session-x', HOME)

    function missingChild(dir: string) {
      const { deps, groups } = world({
        rows: [root],
        members: { 'session-p': [member('session-x')] },
      })
      // 两个根目录始终存在。只有遍历到消失的子文件时才报 ENOENT。
      deps.fs.sizeOfDir.mockImplementation(async (path: string) => {
        if (path === dir) throw enoent(`${path}/missing`)
        return path === rootDir ? 100 : 20
      })
      return { deps, groups }
    }

    it('释放量预览略过读不全的回收站目录，仍计入盘上成员', async () => {
      const { deps, groups } = missingChild(rootDir)
      const [group] = await measureGroups(deps, [root], groups, [root.id])
      expect(group?.trash).toEqual([{ entry: root, dir: rootDir, present: false, bytes: 0 }])
      expect(group?.releaseBytes).toBe(20)
    })

    it('释放量预览略过读不全的盘上成员，仍计入回收站目录', async () => {
      const { deps, groups } = missingChild(memberDir)
      const [group] = await measureGroups(deps, [root], groups, [root.id])
      expect(group?.members).toEqual([])
      expect(group?.releaseBytes).toBe(100)
    })

    it('回收站目录读不全时拒绝删除计划，避免只摘清册行而留下目录', async () => {
      const { deps } = missingChild(rootDir)
      await expect(planTrashRemoval(deps, [root], [root])).rejects.toMatchObject({ code: 'ENOENT' })
      expect(deps.fs.removeDir).not.toHaveBeenCalled()
    })

    it('盘上成员读不全时拒绝删除计划，避免把仍在的成员判成缺席', async () => {
      const { deps } = missingChild(memberDir)
      await expect(planTrashRemoval(deps, [root], [root])).rejects.toMatchObject({ code: 'ENOENT' })
      expect(deps.fs.removeDir).not.toHaveBeenCalled()
    })

    it('批级附件扫描只返回已知目录并标明不完整，阻止第二波补删', async () => {
      const { deps } = missingChild(memberDir)
      await expect(plannedAttachmentDirs(deps, [root], [root])).resolves.toEqual({
        dirs: [rootDir],
        complete: false,
      })
    })
  })

  it('非 ENOENT 的 sizeOfDir 失败照旧抛（不拿 0 / 缺席冒充）', async () => {
    const root = entry('session-p')
    const { deps, groups } = world({ rows: [root] })
    deps.fs.sizeOfDir.mockImplementation(async () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    })

    await expect(measureGroups(deps, [root], groups)).rejects.toThrow('EACCES: permission denied')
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

    const { externalCopies, ...removal } = plan
    expect(externalCopies?.ids.size).toBe(0)
    expect(await externalCopies?.current()).toBe(true)
    expect(removal).toEqual({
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

    await expect(planTrashRemoval(deps, [root], [root])).rejects.toMatchObject({ code: 'sessiondelete/live' })

    expect(deps.host.isLive).toHaveBeenCalledWith('session-p')
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
    expect(deps.host.unarchive).not.toHaveBeenCalled()
    expect(deps.host.detach).not.toHaveBeenCalled()
    expect(await manifest.list()).toHaveLength(1)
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
    made.fs.listFiles.mockImplementation(async (p: string) => (p === dir ? ['session.v4.jsonl.zstd'] : []))
    made.fs.readFile.mockImplementation(async (p: string) =>
      p === `${dir}/session.v4.jsonl.zstd` ? imageLog() : Buffer.alloc(0),
    )
    made.fs.statFile.mockImplementation(async (p: string) => ({
      size: p === imagePath(IMAGE) ? 7 : 0,
    }))
    const calls: string[] = []
    made.fs.removeDir.mockImplementation(async (p: string) => {
      calls.push(`removeDir:${p}`)
    })
    made.fs.removeFile.mockImplementation(async (p: string) => {
      calls.push(`removeFile:${p}`)
    })

    const plan = await planTrashRemoval(made.deps, [root], [root])
    const attachments = await beginBatchAttachmentCleanup(made.deps, [{ id: root.id, dirs: plan.attachmentDirs }])
    const stats = await executeRemoval(made.deps, plan)
    const settled = await attachments.settle([{ id: root.id, verdict: 'ok' }])

    expect(attachments.plan.entries.map((item) => item.id)).toEqual([IMAGE])
    expect(calls).toEqual([`removeDir:${dir}`, `removeFile:${imagePath(IMAGE)}`])
    // 附件字节不进 freedBytes：那是会话目录的释放量，附件读数单独走批尾的回执。
    expect(stats).toEqual({ removed: 1, freedBytes: 100 })
    expect(settled.total).toEqual({ removed: 1, freedBytes: 7, failed: 0 })
  })

  it('共享图片被剩余会话引用 ⇒ 批计划为空', async () => {
    const root = entry('session-a')
    const dir = trashDirOf(root.id, HOME)
    const sessionRoot = `${HOME}/sessions`
    const remaining = `${sessionRoot}/--p--/session-b`
    const made = world({ rows: [root] })
    made.fs.listDirs.mockImplementation(async (p: string) =>
      p === sessionRoot ? ['--p--'] : p === `${sessionRoot}/--p--` ? ['session-b'] : [],
    )
    made.fs.listFiles.mockImplementation(async (p: string) =>
      p === dir || p === remaining ? ['session.v4.jsonl.zstd'] : [],
    )
    made.fs.readFile.mockImplementation(async () => imageLog())

    const plan = await planTrashRemoval(made.deps, [root], [root])
    const batch = await planBatchAttachmentRemoval(made.deps, [{ id: root.id, dirs: plan.attachmentDirs }])

    expect(batch.plan.entries).toEqual([])
    // 有剩余引用是**判定出来**的共享，不是读不出：不置 skipped（上屏的提示半句不出现）。
    expect(batch.plan.skipped).toBeUndefined()
  })

  // 计划之后、删对象之前新增的引用必须保住对象：计划是数据、会过期（ADR-0041）。
  // 复核必须排在删目录之后：被删目录自己的引用在那时已经不在了，扫到的才是真正的剩余。
  // 复核若提前，目录里的引用会把候选全判成共享，这一趟就白留一个孤儿（ADR-0041）。
  it('批尾复核在删目录之后：被删目录自己的引用不再算剩余', async () => {
    const root = entry('session-a')
    const dir = trashDirOf(root.id, HOME)
    const made = world({ rows: [root], sizes: { [dir]: 100 } })
    // 盘上唯一的引用源就是被删的回收站目录本身；fake fs 的 removeDir 会落墓碑，exists 随之变假。
    made.fs.listDirs.mockImplementation(async (p: string) =>
      p === `${HOME}/session-trash` ? ((await made.fs.exists(dir)) ? [root.id] : []) : [],
    )
    made.fs.listFiles.mockImplementation(async (p: string) => (p === dir ? ['session.v4.jsonl.zstd'] : []))
    made.fs.readFile.mockImplementation(async () => imageLog())
    made.fs.statFile.mockImplementation(async (p: string) => ({ size: p === imagePath(IMAGE) ? 7 : 0 }))

    const plan = await planTrashRemoval(made.deps, [root], [root])
    const attachments = await beginBatchAttachmentCleanup(made.deps, [{ id: root.id, dirs: plan.attachmentDirs }])
    expect(attachments.plan.entries.map((item) => item.id)).toEqual([IMAGE])

    const stats = await executeRemoval(made.deps, plan)
    const settled = await attachments.settle([{ id: root.id, verdict: 'ok' }])

    expect(made.fs.removeFile).toHaveBeenCalledWith(imagePath(IMAGE))
    expect(stats).toEqual({ removed: 1, freedBytes: 100 })
    expect(settled.total).toEqual({ removed: 1, freedBytes: 7, failed: 0 })
    expect(settled.byGroup.get(root.id)).toEqual({ removed: 1, freedBytes: 7, failed: 0 })
  })

  it('剩余引用源读不出 ⇒ 空批计划 + skipped，会话删除仍然成功', async () => {
    const root = entry('session-a')
    const dir = trashDirOf(root.id, HOME)
    const sessionRoot = `${HOME}/sessions`
    const remaining = `${sessionRoot}/--p--/session-b`
    const made = world({ rows: [root], sizes: { [dir]: 100 }, logMethods: [] })
    made.fs.listDirs.mockImplementation(async (p: string) =>
      p === sessionRoot ? ['--p--'] : p === `${sessionRoot}/--p--` ? ['session-b'] : [],
    )
    made.fs.listFiles.mockImplementation(async (p: string) =>
      p === dir || p === remaining ? ['session.v4.jsonl.zstd'] : [],
    )
    made.fs.readFile.mockImplementation(async (p: string) => {
      if (p === `${dir}/session.v4.jsonl.zstd`) return imageLog()
      throw new Error('EACCES: permission denied')
    })

    const plan = await planTrashRemoval(made.deps, [root], [root])
    const attachments = await beginBatchAttachmentCleanup(made.deps, [{ id: root.id, dirs: plan.attachmentDirs }])
    const stats = await executeRemoval(made.deps, plan)
    const settled = await attachments.settle([{ id: root.id, verdict: 'ok' }])

    expect(attachments.plan).toMatchObject({ entries: [], bytes: 0 })
    expect(attachments.plan.skipped).toMatch(/无法证明独占/)
    expect(stats).toMatchObject({ removed: 1, freedBytes: 100 })
    // skipped 原文从计划一路带到尾的回执（fail-closed 的用户可见落点）。
    expect(settled.total).toMatchObject({ removed: 0, freedBytes: 0, failed: 0 })
    expect(settled.total.skipped).toBe(attachments.plan.skipped)
    // 合计句之外还带码：客户端只按「raw 拼回去等于 skipped」对齐后按语言重拼（ADR-0107）。
    expect(settled.total.skipReasons).toEqual([{ raw: attachments.plan.skipped, text: { code: 'cleanup-proof' } }])
    expect(made.fs.removeDir).toHaveBeenCalledWith(dir)
    expect(await made.manifest.list()).toEqual([])
  })

  // 另一段来源：候选日志读不出（cleanup-logs）也要成对带回——`/empty` 的回执直接就是这一格。
  it('候选日志读不出 ⇒ 尾回执的 skipped 与结构化原因成对带上码', async () => {
    const root = entry('session-a')
    const dir = trashDirOf(root.id, HOME)
    const made = world({ rows: [root], sizes: { [dir]: 100 }, logMethods: [] })
    made.fs.listDirs.mockImplementation(async () => [])
    made.fs.listFiles.mockImplementation(async (p: string) => (p === dir ? ['session.v4.jsonl.zstd'] : []))
    made.fs.readFile.mockImplementation(async () => {
      throw new Error('EACCES: permission denied')
    })

    const plan = await planTrashRemoval(made.deps, [root], [root])
    const attachments = await beginBatchAttachmentCleanup(made.deps, [{ id: root.id, dirs: plan.attachmentDirs }])
    const settled = await attachments.settle([{ id: root.id, verdict: 'ok' }])

    const raw = unreadableCandidatesReason(1)
    expect(settled.total.skipReasons).toEqual([{ raw, text: { code: 'cleanup-logs', params: { count: 1 } } }])
    expect(settled.total.skipped).toBe(raw)
  })

  it('orphan 计划的剩余引用源扫全部 session-trash：那里没有引用 ⇒ 进计划；目录里引用它 ⇒ 保留', async () => {
    const removedDir = sessionDirOf('--p--', 'session-root', HOME)
    const row = entry('session-gone')
    const trashDir = trashDirOf(row.id, HOME)
    const made = world({ rows: [row], logMethods: [] })
    // 会话根、storages、cache 都是空的：这一趟只走"被删目录 + session-trash 目录"两条引用源。
    made.fs.listDirs.mockImplementation(async () => [])
    made.fs.listFiles.mockImplementation(async (p: string) =>
      p === removedDir || p === trashDir ? ['session.v4.jsonl.zstd'] : [],
    )
    made.fs.readFile.mockImplementation(async () => imageLog())
    made.fs.statFile.mockImplementation(async (p: string) => ({
      size: p === imagePath(IMAGE) ? 7 : 0,
    }))

    const exclusive = await planOrphanRemoval(made.deps, [member('session-root')])
    const exclusiveBatch = await planBatchAttachmentRemoval(made.deps, [{ id: 'root', dirs: exclusive.attachmentDirs }])
    expect(exclusiveBatch.plan.entries.map((item) => item.id)).toEqual([IMAGE])

    // 清册行所在的目录也是剩余引用源：把它列出来，扫描就会读它并保留 IMAGE。
    made.fs.listDirs.mockImplementation(async (p: string) => (p === '/h/session-trash' ? [row.id] : []))
    const shared = await planOrphanRemoval(made.deps, [member('session-root')])
    const sharedBatch = await planBatchAttachmentRemoval(made.deps, [{ id: 'root', dirs: shared.attachmentDirs }])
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
  const logWith = (...ids: string[]) =>
    zlib.zstdCompressSync(
      Buffer.from(
        `${JSON.stringify({ type: 'session', version: 4, id: 'session-x', createdAt: 1, cwd: 'C:/p' })}\n` +
          `${JSON.stringify({
            type: 'user/message',
            time: 2,
            data: {
              source: { kind: 'user' },
              content: ids.map((id) => ({
                type: 'image',
                attachment: { attachmentId: id, mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
              })),
            },
          })}\n`,
        'utf8',
      ),
    )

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
      p === `${HOME}/session-trash` ? [rowA.id, rowB.id].filter((id) => `${HOME}/session-trash/${id}` !== deleted) : [],
    )
    made.fs.listFiles.mockImplementation(async (p: string) =>
      logs[`${p}/session.v4.jsonl.zstd`] === undefined ? [] : ['session.v4.jsonl.zstd'],
    )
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
    const attachments = await beginBatchAttachmentCleanup(made.deps, [
      { id: rowA.id, dirs: planA.attachmentDirs },
      { id: rowB.id, dirs: planB.attachmentDirs },
    ])
    // 一次扫描：两组的独占图都进了同一份批计划（候选 → 组的映射各归各组）。
    expect(attachments.plan.entries.map((e) => e.id)).toEqual([IMAGE, IMAGE_B])

    await expect(executeRemoval(made.deps, planA)).rejects.toMatchObject({ code: 'sessiondelete/io' })
    const statsB = await executeRemoval(made.deps, planB)
    const settled = await attachments.settle([
      { id: rowA.id, verdict: 'failed' },
      { id: rowB.id, verdict: 'ok' },
    ])

    // executeRemoval 的回执不再带 attachments（成功回执就这两格）。
    expect(statsB).toEqual({ removed: 1, freedBytes: 40 })
    // 红线：组 A 没删掉的目录仍引用它的图 ⇒ 复核保留、对象不删；组 B 删掉的目录的独占图随尾清掉。
    expect(made.fs.removeFile).not.toHaveBeenCalledWith(imagePath(IMAGE))
    expect(made.fs.removeFile).toHaveBeenCalledWith(imagePath(IMAGE_B))
    // 复核保留的对象压根没删：它不进任何组读数，也不算失败。
    expect(settled.byGroup.has(rowA.id)).toBe(false)
    expect(settled.byGroup.get(rowB.id)).toEqual({ removed: 1, freedBytes: 8, failed: 0 })
  })

  it('删失败的对象按组计入 byGroup.failed（读数照对象实况归组）', async () => {
    const row = entry('session-a')
    const dir = trashDirOf(row.id, HOME)
    const made = world({ rows: [row], sizes: { [dir]: 100 }, logMethods: [] })
    made.fs.listDirs.mockImplementation(async () => [])
    made.fs.listFiles.mockImplementation(async (p: string) => (p === dir ? ['session.v4.jsonl.zstd'] : []))
    made.fs.readFile.mockImplementation(async () => logWith(IMAGE))
    made.fs.statFile.mockImplementation(async (p: string) => ({ size: p === imagePath(IMAGE) ? 7 : 0 }))
    made.fs.removeFile.mockImplementation(async () => {
      throw new Error('EBUSY')
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const plan = await planTrashRemoval(made.deps, [row], [row])
      const attachments = await beginBatchAttachmentCleanup(made.deps, [{ id: row.id, dirs: plan.attachmentDirs }])
      await executeRemoval(made.deps, plan)
      const settled = await attachments.settle([{ id: row.id, verdict: 'ok' }])

      expect(settled.byGroup.get(row.id)).toEqual({ removed: 0, freedBytes: 0, failed: 1 })
      expect(settled.total).toMatchObject({ removed: 0, freedBytes: 0, failed: 1 })
    } finally {
      warn.mockRestore()
    }
  })

  // skipped 原文是 fail-closed 的用户可见落点（ADR-0041）：复核读不出时原因必须随尾带回，不许丢。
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
    const attachments = await beginBatchAttachmentCleanup(made.deps, [{ id: row.id, dirs: plan.attachmentDirs }], {
      onStart: () => writeProgress.step('attachments'),
    })
    await executeRemoval(made.deps, plan)

    writeProgress.begin('purge', [row.id], 1)
    const held = holdCalls(made.fs.removeFile)
    const settling = attachments.settle([{ id: row.id, verdict: 'ok' }])
    await vi.waitFor(() => {
      expect(held.waiting).toBe(1)
    })
    expect(readWriteProgress()).toMatchObject({ status: 'running', step: 'attachments' })
    held.release()
    await settling
    writeProgress.finish()
  })
})

describe('executeRemoval：执行器', () => {
  it('永久删除成功后清掉组根与盘上成员的置顶记录；置顶写失败不把删除翻成失败', async () => {
    const root = entry('session-p')
    const x = member('session-x')
    const made = world({ rows: [root], members: { 'session-p': [x] } })
    const plan = await planTrashRemoval(made.deps, [root], [root])
    await executeRemoval(made.deps, plan)
    expect(made.host.unpin.mock.calls.map(([id]) => id).sort()).toEqual(['session-p', 'session-x'])

    const batchedRows = [entry('session-b1'), entry('session-b2')]
    const batched = world({ rows: batchedRows })
    const batchedPlan = await planTrashRemoval(batched.deps, batchedRows, batchedRows)
    await executeRemoval(batched.deps, batchedPlan)
    expect(batched.host.unpin.mock.calls.map(([id]) => id).sort()).toEqual(['session-b1', 'session-b2'])

    const failed = world({ rows: [entry('session-q')] })
    failed.host.unpin.mockRejectedValueOnce(new Error('pin store unavailable'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const failedPlan = await planTrashRemoval(failed.deps, await failed.manifest.list(), await failed.manifest.list())
    await expect(executeRemoval(failed.deps, failedPlan)).resolves.toMatchObject({ removed: 1 })
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()

    const partialRoot = entry('session-r')
    const partialKid = member('session-k')
    const partial = world({ rows: [partialRoot], members: { 'session-r': [partialKid] } })
    const removeDir = partial.fs.removeDir.getMockImplementation()
    partial.fs.removeDir.mockImplementation(async (path: string) => {
      if (path.endsWith('/session-k')) throw new Error('EPERM')
      await removeDir?.(path)
    })
    const partialPlan = await planTrashRemoval(partial.deps, [partialRoot], [partialRoot])
    await expect(executeRemoval(partial.deps, partialPlan)).rejects.toThrow('EPERM')
    expect(partial.host.unpin.mock.calls).toEqual([['session-r']])
  })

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
      'unarchive(session-p)',
      'unarchive(session-k)',
      'unarchive(session-x)',
      'unarchive(session-y)',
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

  // 步骤级 tick（写入进度）：映射住 `src/server/services/verbs/write-progress.ts`，这里钉成可观察的序列——放行闸挂在各动作点
  // 的替身上，放行点读 `readWriteProgress().step`（不给记录器加测试专用状态）。
  it('步骤序列：measuring（计划）→ checking（复查）→ deleting（退归档集）→ ledger（摘账本）→ deleting（删目录）→ ledger（摘清册行）→ finishing（清缓存）→ attachments（批尾入口）', async () => {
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
    await at(heldMeasure) // 计划期量目录进门：measuring
    const plan = await planned
    const run = executeRemoval(deps, plan)
    await at(heldCheck, 2) // 首笔写前的归档预读（名单两人）：checking
    await at(heldUnarchive, 2) // 退归档集段：deleting
    await at(heldDetach) // 摘账本：ledger
    await at(heldRemoveDir) // 回收站行删目录：deleting
    await at(heldRowRemove) // 摘清册行：ledger
    await at(heldCache) // 行的清缓存：finishing
    await at(heldRemoveDir) // 盘上成员删目录：deleting
    await at(heldCache) // 成员的清缓存：finishing
    await run
    // 附件尾提到批级：尾进门 tick 一次，空计划也进这一步（唯一映射，执行器里不再有这一步）。
    const attachments = await beginBatchAttachmentCleanup(deps, [{ id: root.id, dirs: plan.attachmentDirs }], {
      onStart: () => writeProgress.step('attachments'),
    })
    await attachments.settle([{ id: root.id, verdict: 'ok' }])
    const settled = readWriteProgress()
    observed.push(settled.status === 'running' ? settled.step : 'idle')
    writeProgress.finish()
    expectSteps(observed, [
      'measuring',
      'checking',
      'deleting',
      'ledger',
      'deleting',
      'ledger',
      'finishing',
      'attachments',
    ])
  })

  // `/empty` 的 k/N 按行（口径裁定）：每条**回收站行**的目录删除 + 清册摘除 + 通告完成后回调一次；
  // `plan.members` 的盘上成员循环不调（`/empty` 的 total 只数行）。
  it('onRowDone 每条回收站行一次；永久删除不发离场通告，盘上成员不调', async () => {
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
    await executeRemoval(deps, plan, {
      onRowDone: () => {
        rows += 1
        calls.push('rowDone')
      },
    })

    expect(rows).toBe(2)
    expect(calls).toEqual([
      'unarchive(session-p)',
      'unarchive(session-k)',
      'unarchive(session-x)',
      // 批：每行删完目录 tick 一次；清册落盘之后才逐行离场通告。
      `removeDir(${shortPath(trashDirOf(root.id, HOME))})`,
      'rowDone',
      `removeDir(${shortPath(trashDirOf(kid.id, HOME))})`,
      'rowDone',
      'evictLive(session-p)',
      'evictLive(session-k)',
      `removeDir(${shortPath(sessionDirOf('--p--', 'session-x', HOME))})`,
      'evictLive(session-x)',
    ])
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
    // 失败信封只多带文案码（ADR-0107）；这里钉的仍然是「没有部分回执读数」。
    expect(Object.keys(error.details ?? {})).toEqual(['text'])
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
  // 同批共享的盘上残离子成员：第一组 detach 后，第二组看到「已无归属」不是工作区变更，
  // 而是 ADR-0070 的空转成功。按旧归属摘错才会把第二组整条判失败。
  it('恢复工作区失败：原错误仍在，回滚明细进 details.rollbackFailures', async () => {
    const x = member('session-x')
    const xDir = sessionDirOf('--p--', 'session-x', HOME)
    const { deps } = execWorld({ rows: [], sizes: { [xDir]: 10 }, workspaceOf: () => 'ws-1' })
    const plan = await planOrphanRemoval(deps, [x])
    deps.fs.removeDir.mockImplementation(async () => {
      throw new Error('EBUSY')
    })
    deps.host.attach.mockImplementation(async () => {
      throw new Error('registry down')
    })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error.code).toBe('sessiondelete/io')
    expect(error.message).toContain('删除会话目录失败：Error: EBUSY')
    const rollbackFailures: unknown = expect.arrayContaining([expect.stringContaining('恢复工作区失败')])
    expect(error.details).toMatchObject({ rollbackFailures })
  })

  // 计划时未归属、执行前被挂到工作区：同样算「与计划不一致」，不能删目录后把归属留在 registry。
  // 回滚按删除前读到的归档实况逐条判，不按清册的 `wasArchived` 整批猜（ADR-0040）：
  // 同一批里混合归档与未归档时，只放回原本归档着的那条。
  // 目录计划时就缺席的行也在 unarchive 名单里（那一步顺带清幽灵 id），但它已经没有本体可挂：
  // 失败时再 archive 一次，只会在 registry 里造一条幽灵 id（与删掉目录后跳过同一条理由）。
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

  it('归档预读或绑定检查期间重新开始活动，首笔写之前仍能拦住整组', async () => {
    const root = entry('session-p')
    const { deps } = execWorld({ rows: [root], sizes: { [trashDirOf(root.id, HOME)]: 100 } })
    const plan = await planTrashRemoval(deps, [root], [root])
    deps.host.isArchived.mockImplementationOnce(async () => {
      deps.host.isLive.mockResolvedValue(true)
      return true
    })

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

  it('回收站行删到一半失败（trash 计划）：io + 现有标签、无回执读数、已删的不回滚', async () => {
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
    expect(Object.keys(error.details ?? {})).toEqual(['text'])
    // 已经删掉的第一行不回滚（永久删除没有回收站这一层可退），失败那一行连清册行都还在。
    expect(await manifest.list()).toEqual([kid])
    expect(deps.host.evictLive).toHaveBeenCalledWith('session-p')
    expect(deps.host.evictLive).not.toHaveBeenCalledWith('session-k')
  })

  it('盘上成员删失败（trash 计划）：删除盘上后代目录失败、无回执读数', async () => {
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
    expect(Object.keys(error.details ?? {})).toEqual(['text'])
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
    deps.fs.removeDir.mockImplementation(async () => {
      throw new Error('boom')
    })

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
  it('端口抛的已是本仓动词码：原样抛出，不折成 io、不改码', async () => {
    const root = entry('session-p')
    const { deps } = execWorld({ rows: [root], sizes: { [trashDirOf(root.id, HOME)]: 5 } })
    const plan = await planTrashRemoval(deps, [root], [root])
    const coded = verbError('not-found', '这一组已经不在了')
    deps.host.unarchive.mockImplementation(async () => {
      throw coded
    })

    await expect(executeRemoval(deps, plan)).rejects.toBe(coded)
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
  })

  it('purge 的 unarchive 失败：取消归档失败、io、无回执读数、零删目录、清册不动', async () => {
    const root = entry('session-p')
    const kid = entry('session-k', { parentEntryId: root.id })
    const { deps, manifest } = execWorld({
      rows: [root, kid],
      sizes: { [trashDirOf(root.id, HOME)]: 100, [trashDirOf(kid.id, HOME)]: 40 },
    })
    const plan = await planTrashRemoval(deps, [root, kid], [root, kid])
    deps.host.unarchive.mockImplementation(async () => {
      throw new Error('archive boom')
    })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error).toMatchObject({ code: 'sessiondelete/io', message: '取消归档失败：Error: archive boom' })
    expect(Object.keys(error.details ?? {})).toEqual(['text'])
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
    deps.host.isArchived.mockImplementation(async () => {
      throw new Error('probe boom')
    })

    const error = await failureOf(executeRemoval(deps, plan))

    expect(error).toMatchObject({ code: 'sessiondelete/io', message: '读取归档状态失败：Error: probe boom' })
    expect(Object.keys(error.details ?? {})).toEqual(['text'])
    expect(deps.host.unarchive).not.toHaveBeenCalled()
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
    expect(await manifest.list()).toHaveLength(2)
  })

  it('orphan 的 unarchive 失败保留原始错误（不包装成动词码）', async () => {
    const { deps } = execWorld({ rows: [], sizes: { [sessionDirOf('--p--', 'session-root', HOME)]: 100 } })
    const plan = await planOrphanRemoval(deps, [member('session-root')])
    const boom = new Error('archive boom')
    deps.host.unarchive.mockImplementation(async () => {
      throw boom
    })

    await expect(executeRemoval(deps, plan)).rejects.toBe(boom)
    expect(deps.fs.removeDir).not.toHaveBeenCalled()
  })

  it('orphan 的 detach 失败同样原样抛出', async () => {
    const { deps } = execWorld({ rows: [], sizes: { [sessionDirOf('--p--', 'session-root', HOME)]: 100 } })
    const plan = await planOrphanRemoval(deps, [member('session-root')])
    const boom = new Error('detach boom')
    deps.host.detach.mockImplementation(async () => {
      throw boom
    })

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

    // 清册批已提交的同批成员合并一次删缓存，盘上后代逐个删成后逐条删；两代写法去重一起带过去。
    expect(deps.host.dropProjectionCache.mock.calls.map(([ids]) => ids)).toEqual([
      ['session-p', 'p', 'session-k', 'k'],
      ['session-x', 'x'],
      ['session-y', 'y'],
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

    expect(deps.host.dropProjectionCache.mock.calls.map(([ids]) => ids)).toEqual([['session-p', 'p', 'session-g', 'g']])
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
      dropProjectionCache: () => {
        throw new Error('boom')
      },
    })
    const plan = await planTrashRemoval(deps, [root], [root])

    await expect(executeRemoval(deps, plan)).resolves.toEqual({
      removed: 1,
      freedBytes: 5,
    })
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
