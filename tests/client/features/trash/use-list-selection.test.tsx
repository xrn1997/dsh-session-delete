/**
 * 清单上的选择面（`use-list-selection.ts`，通用；回收站/归档各一台实例）。
 *
 * 三条承重规矩此前只能"整块渲染面板 + 点 DOM"才够得着：
 * ① **勾选顺序 = 清单从上往下**（不是点击顺序）；
 * ② **折叠起来的条目照样算在勾选里**，但它们不进键盘走的 `ordered`；
 * ③ **清单换了就把已经不在的勾选剔掉**（否则页脚那颗会带着"看不见的勾选"去删一条已经不在的东西）。
 */
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useListSelection } from '../../../../src/client/features/trash/use-list-selection.js'
import { FLAT_GROUP_KEY, groupByProject, groupRows, type ProjectGroup } from '../../../../src/client/ui/trash-view.js'
import { zhTranslate } from '../../../../src/client/lib/copy.js'
import type { TrashEntryLike } from '../../../../src/client/api/remote.js'

const row = (id: string, projectDir: string, deletedAt: number): TrashEntryLike => ({
  id,
  sessionId: id,
  projectDir,
  workspaceId: 'ws',
  wasArchived: false,
  deletedAt,
  title: id,
  sizeBytes: 10,
  groupBytes: 10,
})

/** 回收站档的分组键与行键；归档档传 `updatedAt`/`sessionId` 那套（判据同源，只换键）。 */
const trashKeys = {
  timeOf: (e: TrashEntryLike) => e.deletedAt,
  projectDirOf: (e: TrashEntryLike) => e.projectDir,
  ungroupedOf: (e: TrashEntryLike) => e.workspaceMissing === true,
}
const idOf = (e: TrashEntryLike) => e.id

/** 两个项目：A 里 a1/a2（a2 更新）、B 里 b1。夹具没有 rank ⇒ 组间按 `projectDir` 码点兜底，A 在前；
 *  组内按删除时间倒序（a2 在 a1 前）。 */
const rows: TrashEntryLike[] = [row('a1', '--A--', 1), row('a2', '--A--', 3), row('b1', '--B--', 2)]

function mount(groups: readonly ProjectGroup<TrashEntryLike>[] = groupByProject(rows, zhTranslate, trashKeys)) {
  return renderHook(() => useListSelection({ rows, groups, idOf }))
}

describe('选择面 · 勾选', () => {
  it('checkedIds 走清单从上往下，不是点击顺序', () => {
    const { result } = mount()
    act(() => {
      result.current.toggleCheck('b1')
    })
    act(() => {
      result.current.toggleCheck('a1')
    })
    // 屏幕顺序是 A(a2,a1 组内删除时间倒序) → B(b1)，所以 a1 在 b1 之前
    expect(result.current.checkedIds).toEqual(['a1', 'b1'])
  })

  it('checkedRows 交行本身（页脚要标题），顺序同 checkedIds、折叠组照样算在内', () => {
    const { result } = mount()
    act(() => {
      result.current.toggleGroup('--A--')
    })
    act(() => {
      result.current.toggleCheck('b1')
    })
    act(() => {
      result.current.toggleCheck('a2')
    })
    expect(result.current.checkedRows.map((entry) => entry.id)).toEqual(['a2', 'b1'])
    expect(result.current.checkedIds).toEqual(['a2', 'b1'])
  })

  it('勾选是翻转：再点一次就取消', () => {
    const { result } = mount()
    act(() => {
      result.current.toggleCheck('a1')
    })
    act(() => {
      result.current.toggleCheck('a1')
    })
    expect(result.current.checkedIds).toEqual([])
  })

  it('退出多选把名单一起清空（模式与名单是同一次交互的两半）', () => {
    const { result } = mount()
    act(() => {
      result.current.enterSelect()
    })
    act(() => {
      result.current.toggleCheck('a1')
    })
    act(() => {
      result.current.exitSelect()
    })
    expect(result.current.selectMode).toBe(false)
    expect(result.current.checkedIds).toEqual([])
  })
})

describe('选择面 · 组头的三态', () => {
  it('半选 / 全选 / 勾满再点是整组取消', () => {
    const { result } = mount()
    const groupA = { rows: rows.filter((entry) => entry.projectDir === '--A--') }
    act(() => {
      result.current.toggleCheck('a1')
    })
    expect(result.current.groupPartiallyChecked(groupA)).toBe(true)
    expect(result.current.groupFullyChecked(groupA)).toBe(false)
    act(() => {
      result.current.toggleGroupCheck(groupA)
    })
    expect(result.current.groupFullyChecked(groupA)).toBe(true)
    act(() => {
      result.current.toggleGroupCheck(groupA)
    })
    expect(result.current.groupFullyChecked(groupA)).toBe(false)
  })
})

describe('选择面 · 折叠', () => {
  it('折叠的组不进 ordered（键盘别停在看不见的行上），但勾选照旧算在组里', () => {
    const { result } = mount()
    act(() => {
      result.current.toggleGroup('--A--')
    })
    expect(result.current.ordered.map((entry) => entry.id)).toEqual(['b1'])
    act(() => {
      result.current.toggleCheck('a1')
    })
    expect(result.current.checkedIds).toEqual(['a1'])
    expect(result.current.allCollapsed).toBe(false)
  })

  it('一键全折 / 全展', () => {
    const { result } = mount()
    act(() => {
      result.current.toggleAllGroups()
    })
    expect(result.current.allCollapsed).toBe(true)
    expect(result.current.ordered).toEqual([])
    act(() => {
      result.current.toggleAllGroups()
    })
    expect(result.current.allCollapsed).toBe(false)
    expect(result.current.ordered).toHaveLength(3)
  })
})

describe('选择面 · 仅看已选', () => {
  it('导入进入仅看已选并绕过组内渲染窗口；清空勾选或退出多选后复位', () => {
    const groups = groupByProject(rows, zhTranslate, trashKeys)
    const groupA = groups.find((group) => group.projectDir === '--A--')
    if (groupA === undefined) throw new Error('缺少甲组')
    const { result } = renderHook(() => useListSelection({ rows, groups, idOf, pageSize: 1 }))
    expect(result.current.selectedOnly).toBe(false)
    expect(result.current.visibleRowsOf(groupA).map((entry) => entry.id)).toEqual(['a2'])
    act(() => {
      result.current.replaceChecked(['a1'], 'K7M9-X2PF')
    })
    expect(result.current.selectedOnly).toBe(true)
    expect(result.current.visibleRowsOf(groupA).map((entry) => entry.id)).toEqual(['a2', 'a1'])
    act(() => {
      result.current.toggleCheck('a1')
    })
    expect(result.current.selectedOnly).toBe(false)
    act(() => {
      result.current.replaceChecked(['a1'], 'K7M9-X2PF')
    })
    act(() => {
      result.current.exitSelect()
    })
    expect(result.current.selectedOnly).toBe(false)
  })

  it('没有勾选时 toggleSelectedOnly 不进入仅看已选', () => {
    const { result } = mount()
    act(() => {
      result.current.toggleSelectedOnly()
    })
    expect(result.current.selectedOnly).toBe(false)
  })

  it('进入仅看已选会展开含已选行的折叠组', () => {
    const { result } = mount()
    act(() => {
      result.current.toggleGroup('--A--')
    })
    act(() => {
      result.current.toggleCheck('a1')
    })
    expect(result.current.isCollapsed('--A--')).toBe(true)
    act(() => {
      result.current.toggleSelectedOnly()
    })
    expect(result.current.selectedOnly).toBe(true)
    expect(result.current.isCollapsed('--A--')).toBe(false)
  })

  it('外部刷新剔除全部已选行后立即退出仅看已选，刷新中 rows=null 期间保持开启', () => {
    const initialProps: { list: readonly TrashEntryLike[] | null } = { list: rows }
    const { result, rerender } = renderHook(
      ({ list }: { list: readonly TrashEntryLike[] | null }) =>
        useListSelection({
          rows: list,
          groups: list === null ? [] : groupByProject(list, zhTranslate, trashKeys),
          idOf,
        }),
      { initialProps },
    )
    act(() => {
      result.current.replaceChecked(['a1'], 'K7M9-X2PF')
    })
    expect(result.current.selectedOnly).toBe(true)
    rerender({ list: null })
    expect(result.current.selectedOnly).toBe(true)
    rerender({ list: rows.filter((row) => row.id !== 'a1') })
    expect(result.current.selectedOnly).toBe(false)
    act(() => {
      result.current.toggleCheck('b1')
    })
    expect(result.current.selectedOnly).toBe(false)
  })
})

describe('选择面 · 平铺组不参与折叠', () => {
  /** 平铺（按时间倒序）：一条时间序 a2(3), b1(2), a1(1)，不分组。 */
  const flatGroups = (): ProjectGroup<TrashEntryLike>[] => groupRows(rows, zhTranslate, trashKeys, 'time-desc')

  it('平铺键就算被程序性收进折叠集也不作数：ordered 仍走平铺时间序（渲染与键盘行集不分叉）', () => {
    const { result } = mount(flatGroups())
    act(() => {
      result.current.toggleGroup(FLAT_GROUP_KEY)
    })
    expect(result.current.isCollapsed(FLAT_GROUP_KEY)).toBe(false)
    expect(result.current.ordered.map((entry) => entry.id)).toEqual(['a2', 'b1', 'a1'])
  })

  it('「全部折叠」不把平铺键收进折叠集（平铺没有组可折）', () => {
    const { result } = mount(flatGroups())
    act(() => {
      result.current.toggleAllGroups()
    })
    expect(result.current.allCollapsed).toBe(false)
    expect(result.current.ordered.map((entry) => entry.id)).toEqual(['a2', 'b1', 'a1'])
  })

  it('平铺下的范围勾选按平铺时间序整段勾（跨项目一条时间线）', () => {
    const { result } = mount(flatGroups())
    act(() => {
      result.current.enterSelect()
    })
    act(() => {
      result.current.toggleCheck('a2')
    })
    act(() => {
      result.current.rangeCheck('a1')
    })
    expect(result.current.checkedIds).toEqual(['a2', 'b1', 'a1'])
  })

  it('平铺下 revealRow 照常把渲染窗口扩到覆盖目标行', () => {
    const groups = flatGroups()
    const group = groups[0]
    if (group === undefined) throw new Error('平铺组应在场')
    const { result } = renderHook(() => useListSelection({ rows, groups, idOf, pageSize: 2 }))
    expect(result.current.visibleRowsOf(group).map((entry) => entry.id)).toEqual(['a2', 'b1'])
    act(() => {
      result.current.revealRow('a1')
    })
    expect(result.current.visibleRowsOf(group).map((entry) => entry.id)).toEqual(['a2', 'b1', 'a1'])
  })
})

describe('选择面 · 清单换了', () => {
  it('已经不在清单里的勾选被剔掉（别处删掉了那一条）', () => {
    const groups = groupByProject(rows, zhTranslate, trashKeys)
    const { result, rerender } = renderHook(
      ({ rows: list }) => useListSelection({ rows: list, groups: groupByProject(list, zhTranslate, trashKeys), idOf }),
      { initialProps: { rows } },
    )
    act(() => {
      result.current.toggleCheck('a1')
    })
    act(() => {
      result.current.toggleCheck('b1')
    })
    rerender({ rows: rows.filter((entry) => entry.id !== 'a1') })
    expect(result.current.checkedIds).toEqual(['b1'])
    void groups
  })

  it('清单未知（null）⇒ 勾选保留：未知只是不知道，不拿它当"没了"；读数回来再剔掉真不在的', () => {
    // props 的类型在这一格声明：renderHook 的泛型由 initialProps 推断，裸 `{ rows }` 会把 `null` 那一支丢掉
    const initialProps: { rows: readonly TrashEntryLike[] | null } = { rows }
    const { result, rerender } = renderHook(
      ({ rows: list }: { rows: readonly TrashEntryLike[] | null }) =>
        useListSelection({ rows: list, groups: groupByProject(list ?? [], zhTranslate, trashKeys), idOf }),
      { initialProps },
    )
    act(() => {
      result.current.toggleCheck('a1')
    })
    act(() => {
      result.current.toggleCheck('b1')
    })
    rerender({ rows: null })
    // 未知这一拍清单不交行，`checkedIds` 自然无从派生；要看的是现场本身有没有被清掉。
    expect([...result.current.checked].sort()).toEqual(['a1', 'b1'])
    rerender({ rows: rows.filter((entry) => entry.id !== 'a1') })
    expect(result.current.checkedIds).toEqual(['b1'])
  })
})

describe('选择面 · 范围勾选（Shift+点）', () => {
  it('rangeCheck 勾上 ordered 序整段（含中间行）', () => {
    const { result } = mount()
    act(() => {
      result.current.toggleCheck('a2')
    })
    act(() => {
      result.current.rangeCheck('b1')
    })
    expect(result.current.checkedIds).toEqual(['a2', 'a1', 'b1'])
  })

  it('锚点缺失退化 toggleCheck（只勾目标一条）', () => {
    const { result } = mount()
    act(() => {
      result.current.rangeCheck('a1')
    })
    expect(result.current.checkedIds).toEqual(['a1'])
  })

  it('exitSelect 清锚：重新进模式后 rangeCheck 退化单条', () => {
    const { result } = mount()
    act(() => {
      result.current.toggleCheck('a2')
    })
    act(() => {
      result.current.exitSelect()
    })
    act(() => {
      result.current.enterSelect()
    })
    act(() => {
      result.current.rangeCheck('b1')
    })
    expect(result.current.checkedIds).toEqual(['b1'])
  })

  it('锚点被折叠出 ordered ⇒ 退化单条（范围只跨可见行）', () => {
    const { result } = mount()
    act(() => {
      result.current.toggleCheck('a2')
    })
    act(() => {
      result.current.toggleGroup('--A--')
    })
    act(() => {
      result.current.rangeCheck('b1')
    })
    // a2 还勾着（折叠行照算），但范围无从谈起 ⇒ 只多勾 b1、不捎上 a1
    expect(result.current.checkedIds).toEqual(['a2', 'b1'])
  })

  it('enterSelect(seedId) 进入多选并勾上该行立锚；uncheckIds 剔除指定行', () => {
    const { result } = mount()
    act(() => {
      result.current.enterSelect('a2')
    })
    expect(result.current.selectMode).toBe(true)
    expect(result.current.checkedIds).toEqual(['a2'])
    act(() => {
      result.current.rangeCheck('b1')
    })
    expect(result.current.checkedIds).toEqual(['a2', 'a1', 'b1'])
    act(() => {
      result.current.uncheckIds(['a2', 'b1'])
    })
    expect(result.current.checkedIds).toEqual(['a1'])
  })

  it('反向 rangeCheck、取消勾选立锚（Gmail 规则：未勾锚点取消整段）、连续 range 不移锚', () => {
    const { result } = mount()
    act(() => {
      result.current.toggleCheck('b1')
    })
    act(() => {
      result.current.rangeCheck('a2')
    })
    expect(result.current.checkedIds).toEqual(['a2', 'a1', 'b1'])
    // 取消勾选 a1 后锚点落在 a1（未勾态），再 Shift+点 a2 应取消 a2..a1，仅保留 b1
    act(() => {
      result.current.toggleCheck('a1')
    })
    act(() => {
      result.current.rangeCheck('a2')
    })
    expect(result.current.checkedIds).toEqual(['b1'])
  })

  it('清单更新删掉锚点行后，rangeCheck 退化为单条', () => {
    const { result, rerender } = renderHook(
      ({ rows: list }) => useListSelection({ rows: list, groups: groupByProject(list, zhTranslate, trashKeys), idOf }),
      { initialProps: { rows } },
    )
    act(() => {
      result.current.toggleCheck('a2')
    })
    rerender({ rows: rows.filter((entry) => entry.id !== 'a2') })
    act(() => {
      result.current.rangeCheck('b1')
    })
    expect(result.current.checkedIds).toEqual(['b1'])
  })

  it('批量全选 / 清空改了锚点的勾选态就清锚：Shift+点重新起段', () => {
    const { result } = mount()
    act(() => {
      result.current.toggleCheck('a1')
    })
    act(() => {
      result.current.toggleVisible(rows)
    })
    act(() => {
      result.current.toggleVisible(rows)
    })
    expect(result.current.checkedIds).toEqual([])
    act(() => {
      result.current.rangeCheck('b1')
    })
    expect(result.current.checkedIds).toEqual(['b1'])
  })

  it('组头批量取消把锚点变成未勾时清锚：Shift+点重新起段', () => {
    const { result } = mount()
    const groupA = { rows: rows.filter((entry) => entry.projectDir === '--A--') }
    act(() => {
      result.current.toggleCheck('a2')
    })
    act(() => {
      result.current.toggleGroupCheck(groupA)
    })
    act(() => {
      result.current.toggleGroupCheck(groupA)
    })
    expect(result.current.checkedIds).toEqual([])
    act(() => {
      result.current.rangeCheck('b1')
    })
    expect(result.current.checkedIds).toEqual(['b1'])
  })
})

describe('选择面 · 实例独立', () => {
  it('两台实例互不干扰（折叠集与勾选集按实例独立）', () => {
    // 回收站档与归档档各一台实例：同一个 id 打到两台上也不许串味（折叠/勾选都按实例走）。
    const groupsA = groupByProject(rows, zhTranslate, trashKeys)
    const groupsB = groupByProject(rows, zhTranslate, trashKeys)
    const a = renderHook(() => useListSelection({ rows, groups: groupsA, idOf }))
    const b = renderHook(() => useListSelection({ rows, groups: groupsB, idOf }))
    act(() => {
      a.result.current.toggleCheck('a1')
    })
    act(() => {
      a.result.current.toggleGroup('--A--')
    })
    expect(a.result.current.checkedIds).toEqual(['a1'])
    expect(a.result.current.isCollapsed('--A--')).toBe(true)
    expect(b.result.current.checkedIds).toEqual([])
    expect(b.result.current.isCollapsed('--A--')).toBe(false)
  })
})

describe('选择面 · 分组渐进渲染窗口', () => {
  const manyRows: TrashEntryLike[] = [
    row('a5', '--A--', 5),
    row('a4', '--A--', 4),
    row('a3', '--A--', 3),
    row('a2', '--A--', 2),
    row('a1', '--A--', 1),
    row('b1', '--B--', 10),
  ]

  it('每组默认只交 pageSize 条给 visibleRowsOf 与 ordered；showMoreInGroup 按页增开；组头勾选仍覆盖全量', () => {
    const groups = groupByProject(manyRows, zhTranslate, trashKeys)
    const { result } = renderHook(() => useListSelection({ rows: manyRows, groups, idOf, pageSize: 2 }))
    const groupA = groups.find((g) => g.projectDir === '--A--')
    if (groupA === undefined) throw new Error('missing group A')
    expect(result.current.visibleRowsOf(groupA).map((r) => r.id)).toEqual(['a5', 'a4'])
    expect(result.current.ordered.map((r) => r.id)).toEqual(['a5', 'a4', 'b1'])

    act(() => {
      result.current.toggleGroupCheck(groupA)
    })
    expect(result.current.checkedIds).toEqual(['a5', 'a4', 'a3', 'a2', 'a1'])
    expect(result.current.groupFullyChecked(groupA)).toBe(true)

    act(() => {
      result.current.showMoreInGroup('--A--')
    })
    expect(result.current.visibleRowsOf(groupA).map((r) => r.id)).toEqual(['a5', 'a4', 'a3', 'a2'])
    expect(result.current.ordered.map((r) => r.id)).toEqual(['a5', 'a4', 'a3', 'a2', 'b1'])
  })

  it('revealRow 自动扩窗到包含窗口外的目标行', () => {
    const groups = groupByProject(manyRows, zhTranslate, trashKeys)
    const { result } = renderHook(() => useListSelection({ rows: manyRows, groups, idOf, pageSize: 2 }))
    const groupA = groups.find((g) => g.projectDir === '--A--')
    if (groupA === undefined) throw new Error('missing group A')
    act(() => {
      result.current.revealRow('a1')
    })
    expect(result.current.visibleRowsOf(groupA).map((r) => r.id)).toEqual(['a5', 'a4', 'a3', 'a2', 'a1'])
    expect(result.current.ordered.map((r) => r.id)).toContain('a1')
  })

  it('revealRow 先把目标行所在的折叠组展开，再扩窗到覆盖该行', () => {
    const groups = groupByProject(manyRows, zhTranslate, trashKeys)
    const { result } = renderHook(() => useListSelection({ rows: manyRows, groups, idOf, pageSize: 2 }))
    act(() => {
      result.current.toggleGroup('--A--')
    })
    expect(result.current.isCollapsed('--A--')).toBe(true)
    expect(result.current.ordered.map((r) => r.id)).not.toContain('a1')

    act(() => {
      result.current.revealRow('a1')
    })
    expect(result.current.isCollapsed('--A--')).toBe(false)
    expect(result.current.ordered.map((r) => r.id)).toContain('a1')
  })
})

describe('选择面 · 导入清单码生命周期', () => {
  it('取消全部导入勾选或清单移除全部导入项后，手动重勾同 id 不再挂回旧清单码', () => {
    const { result, rerender } = renderHook(
      ({ rows: list }) => useListSelection({ rows: list, groups: groupByProject(list, zhTranslate, trashKeys), idOf }),
      { initialProps: { rows } },
    )
    act(() => {
      result.current.replaceChecked(['a1'], 'K7M9-X2PF')
    })
    expect(result.current.selectionCode).toBe('K7M9-X2PF')
    act(() => {
      result.current.toggleCheck('a1')
    })
    expect(result.current.selectionCode).toBeUndefined()
    act(() => {
      result.current.toggleCheck('a1')
    })
    expect(result.current.selectionCode).toBeUndefined()

    act(() => {
      result.current.replaceChecked(['a1'], 'AP23-AP23')
    })
    expect(result.current.selectionCode).toBe('AP23-AP23')
    rerender({ rows: rows.filter((entry) => entry.id !== 'a1') })
    expect(result.current.selectionCode).toBeUndefined()
    rerender({ rows })
    act(() => {
      result.current.toggleCheck('a1')
    })
    expect(result.current.selectionCode).toBeUndefined()
  })
})
