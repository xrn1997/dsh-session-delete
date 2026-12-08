// 回收站清单的分组：组内按删除时间倒序、组间按宿主工作区顺序（`projectRank`）；「未分组」永远沉底。
// 没有序位的组（项目当前不在账本里）排在有位的组之后，同桶按 `projectDir` 码点序兜底。
// 归档档同用这一层、换一套时间键（按 `updatedAt` 倒序、没有「未分组」）。
import { describe, expect, it } from 'vitest'
import { zhTranslate } from '../../../src/client/core/copy.js'
import {
  FLAT_GROUP_KEY,
  UNGROUPED_PROJECT_DIR,
  groupByProject,
  groupByTime,
  groupRows,
  nextListSortMode,
} from '../../../src/client/widgets/trash-view.js'
import type { ArchiveRowWire } from '../../../src/shared/wire.js'
import type { TrashEntryLike } from '../../../src/client/core/remote.js'

/** 回收站档的分组键（删除时间 + 工作区序位 + workspaceMissing ⇒ 未分组）；归档档传自己的那套。 */
const trashKeys = {
  timeOf: (e: TrashEntryLike) => e.deletedAt,
  projectDirOf: (e: TrashEntryLike) => e.projectDir,
  rankOf: (e: TrashEntryLike) => e.projectRank,
  ungroupedOf: (e: TrashEntryLike) => e.workspaceMissing === true,
}

function row(id: string, projectDir: string, deletedAt: number, over: Partial<TrashEntryLike> = {}): TrashEntryLike {
  return {
    id,
    sessionId: `session-${id}`,
    projectDir,
    workspaceId: 'ws',
    wasArchived: false,
    deletedAt,
    title: id,
    sizeBytes: 1,
    releaseBytes: 1,
    ...over,
  }
}

const archiveRow = (sessionId: string, projectDir: string, updatedAt: number, over: Partial<ArchiveRowWire> = {}): ArchiveRowWire => ({
  sessionId, projectDir, title: sessionId, updatedAt, updatedAtSource: 'prompt', subagent: false, ...over,
})

describe('groupByProject', () => {
  it('组间按宿主工作区顺序；rank 压过最新一条，组内仍按删除时间倒序', () => {
    const groups = groupByProject([
      row('a1', '--A--', 900, { projectRank: 1 }),
      row('a2', '--A--', 800, { projectRank: 1 }),
      row('b1', '--B--', 100, { projectRank: 0 }),
    ], zhTranslate, trashKeys)

    expect(groups.map((group) => group.projectDir)).toEqual(['--B--', '--A--'])
    expect(groups.map((group) => group.title)).toEqual(['--B--', '--A--'])
    expect(groups[1]?.rows.map((entry) => entry.id)).toEqual(['a1', 'a2'])
    // 旧的组间键不再是分组的一部分：留着它，下一个人就会拿它当排序依据。
    expect(groups.map((group) => 'latest' in group)).toEqual([false, false])
  })

  it('无位组排在有序组之后，同桶按 projectDir 码点序（稳定兜底）', () => {
    const groups = groupByProject([
      row('z', '--Z--', 900),
      row('q', '--Q--', 500, { projectRank: 0 }),
      row('a', '--A--', 100),
    ], zhTranslate, trashKeys)

    expect(groups.map((group) => group.projectDir)).toEqual(['--Q--', '--A--', '--Z--'])
  })

  it('组里最新一条被彻底删除，组与组之间的位置不变（旧规则此刻会换位）', () => {
    // B 的时间夹在 A 的 900 与 800 之间：旧规则删掉 a-new 后 B 会跑到最前，新规则前后都是 B 前。
    const before = [
      row('a-new', '--A--', 900, { projectRank: 1 }),
      row('a-old', '--A--', 800, { projectRank: 1 }),
      row('b', '--B--', 850, { projectRank: 0 }),
    ]
    const after = before.filter((entry) => entry.id !== 'a-new')

    const orderOf = (rows: readonly TrashEntryLike[]) =>
      groupByProject(rows, zhTranslate, trashKeys).map((group) => group.projectDir)
    expect(orderOf(before)).toEqual(['--B--', '--A--'])
    expect(orderOf(after)).toEqual(orderOf(before))
    expect(groupByProject(after, zhTranslate, trashKeys)[1]?.rows.map((entry) => entry.id)).toEqual(['a-old'])
  })

  it('trash 键：workspaceMissing 仍归「未分组」并沉底，即使它是全局最新', () => {
    const groups = groupByProject([
      row('a', '--A--', 100),
      row('gone-new', '--C--', 900, { workspaceMissing: true }),
      row('gone-old', '--D--', 50, { workspaceMissing: true }),
    ], zhTranslate, trashKeys)

    expect(groups.map((group) => group.projectDir)).toEqual(['--A--', UNGROUPED_PROJECT_DIR])
    const ungrouped = groups[1]
    expect(ungrouped?.label).toBe('未分组')
    expect(ungrouped?.title).toBe('未分组')
    expect(ungrouped?.ungrouped).toBe(true)
    expect(groups[0]?.ungrouped).toBe(false)
    expect(ungrouped?.rows.map((entry) => entry.id)).toEqual(['gone-new', 'gone-old'])
  })

  it('未分组仍沉底（即使它的行带 rank）', () => {
    const groups = groupByProject([
      row('alive', '--A--', 100, { projectRank: 1 }),
      row('gone', '--G--', 200, { projectRank: 0, workspaceMissing: true }),
    ], zhTranslate, trashKeys)

    expect(groups.map((group) => group.projectDir)).toEqual(['--A--', UNGROUPED_PROJECT_DIR])
  })

  it('空 cwd 仍是「未记录项目」组，不与「未分组」撞键', () => {
    const groups = groupByProject([
      row('empty', '', 300),
      row('gone', '--C--', 100, { workspaceMissing: true }),
    ], zhTranslate, trashKeys)

    expect(groups.map((group) => group.projectDir)).toEqual(['', UNGROUPED_PROJECT_DIR])
    expect(groups[0]?.label).toBe('未记录项目')
    expect(groups[1]?.label).toBe('未分组')
  })

  it('archive 键：组内按 updatedAt 倒序，组间跟 rank（不跟 updatedAt）', () => {
    // B 的 updatedAt 比 A 的最早一条还早：旧规则会 A 前，新规则 B 前，夹具本身能区分两套规则。
    const groups = groupByProject([
      archiveRow('session-a1', '--A--', 100, { projectRank: 1 }),
      archiveRow('session-b1', '--B--', 150, { projectRank: 0 }),
      archiveRow('session-a2', '--A--', 200, { projectRank: 1 }),
    ], zhTranslate, {
      timeOf: (r) => r.updatedAt ?? 0,
      projectDirOf: (r) => r.projectDir,
      rankOf: (r) => r.projectRank,
    })

    expect(groups.map((group) => group.projectDir)).toEqual(['--B--', '--A--'])
    expect(groups.every((group) => !group.ungrouped)).toBe(true)
    expect(groups[1]?.rows.map((r) => r.sessionId)).toEqual(['session-a2', 'session-a1'])
  })
})

describe('平铺排序（groupByTime / groupRows / nextListSortMode）', () => {
  it('全部条目收进唯一一组：默认时间倒序、可切正序；空清单不伪造一个空组', () => {
    const rows = [
      row('a', '--A--', 100),
      row('b', '--B--', 300),
      row('c', '--A--', 200),
    ]
    const keys = { timeOf: (entry: TrashEntryLike) => entry.deletedAt }
    const desc = groupByTime(rows, keys)
    const asc = groupByTime(rows, keys, 'asc')

    expect(desc).toHaveLength(1)
    expect(desc[0]?.projectDir).toBe(FLAT_GROUP_KEY)
    expect(desc[0]?.flat).toBe(true)
    expect(desc[0]?.rows.map((entry) => entry.id)).toEqual(['b', 'c', 'a'])
    expect(asc[0]?.rows.map((entry) => entry.id)).toEqual(['a', 'c', 'b'])
    expect(groupByTime([], keys)).toEqual([])
  })

  it('groupRows 只是三种方式的派发：folder 仍按工作区分组，两个 time-* 跨项目平铺', () => {
    const rows = [
      row('a', '--A--', 100),
      row('b', '--B--', 300),
      row('c', '--A--', 200),
    ]
    const folder = groupRows(rows, zhTranslate, trashKeys)
    expect(folder.map((group) => group.projectDir)).toEqual(['--A--', '--B--'])
    expect(folder.flatMap((group) => group.rows.map((entry) => entry.id))).toEqual(['c', 'a', 'b'])

    const desc = groupRows(rows, zhTranslate, trashKeys, 'time-desc')
    expect(desc.map((group) => group.projectDir)).toEqual([FLAT_GROUP_KEY])
    expect(desc[0]?.rows.map((entry) => entry.id)).toEqual(['b', 'c', 'a'])

    const asc = groupRows(rows, zhTranslate, trashKeys, 'time-asc')
    expect(asc.map((group) => group.projectDir)).toEqual([FLAT_GROUP_KEY])
    expect(asc[0]?.rows.map((entry) => entry.id)).toEqual(['a', 'c', 'b'])
  })

  it('排序开关的循环序：文件夹 → 时间倒序 → 时间正序 → 文件夹', () => {
    expect(nextListSortMode('folder')).toBe('time-desc')
    expect(nextListSortMode('time-desc')).toBe('time-asc')
    expect(nextListSortMode('time-asc')).toBe('folder')
  })
})
