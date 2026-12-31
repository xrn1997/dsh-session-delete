/**
 * 清单上的**选择面**（各档独立）：多选态、折叠组、勾选集合与派生只读。
 * 两条承重规矩：**勾选顺序 = 清单从上往下**（不是点击顺序，折叠组里的行也算）；**清单换了就把已不
 * 存在的勾选剔掉**（清单未知 ≠ 没了）。行身份由 `idOf` 取，`groups` 由面板算好传进来。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLatest } from '../../state/value-store.js'
import type { ProjectGroup } from '../../ui/trash-view.js'

/** 单个项目组默认每批渲染的条数：避免上千行归档会话一次性挂入 DOM 拖慢界面。 */
export const GROUP_PAGE_SIZE = 100

/** 平铺组没有组头 ⇒ 没有可折叠的东西：折叠、组勾选与「全部折叠」都不适用它（`flat` 的定义住
 *  `ui/trash-view.ts` 的 `ProjectGroup`）。 */
const collapsibleGroup = <R>(group: ProjectGroup<R>): boolean => group.flat !== true

/** 允许同一个实体出现多行。行键只用于导航和范围锚点，返回 null 的行不可勾选。 */
type CheckIdOf<R> = (row: R) => string | null

interface CheckableRows<R> {
  idOf: CheckIdOf<R>
  visible: readonly R[]
  inGroup: (visible: readonly R[]) => readonly R[]
}

function hasId(ids: ReadonlySet<string>, id: string | null) {
  return id !== null && ids.has(id)
}

function selectableRows<R>(rows: readonly R[], checkIdOf: CheckIdOf<R>) {
  const distinct = new Map<string, R>()
  for (const row of rows) {
    const id = checkIdOf(row)
    if (id !== null && !distinct.has(id)) distinct.set(id, row)
  }
  return distinct
}

export interface ListSelection<R> {
  /** 有独立勾选键时，组选与全选只覆盖展开窗口内可勾选的实体。 */
  readonly choices: CheckableRows<R> | undefined
  /** 多选模式：入口在工具排（「多选」/「退出多选」），模式内点行说的是"勾/取消"。 */
  readonly selectMode: boolean
  readonly checked: ReadonlySet<string>
  /** 勾中的**行本身**，按清单从上往下排（页脚要标题时用这一份，别再从 groups 重算一遍）。 */
  readonly checkedRows: readonly R[]
  /** 按**清单从上往下**排好的勾选 id（页脚两颗与批量执行都读这一份）。 */
  readonly checkedIds: readonly string[]
  /** 已勾选但被折叠、窗口或检索过滤挡住的行，仍计入批量动作。 */
  readonly hiddenCheckedIds: readonly string[]
  /** 普通清单按展开组的渲染窗口排序，多选检索按当前可见的结果行排序。 */
  readonly ordered: readonly R[]
  /** 统一可见目标（底栏 / 全选 / 范围 / 行内锚点都读这一份）：有独立勾选键时是展开窗口内的可勾选实体，否则同 `ordered`。 */
  readonly visibleTargets: readonly R[]
  readonly allCollapsed: boolean
  /** 仅看已选：清单列只显示已勾选的行，导入清单后自动进入；批量动作仍按完整勾选集合执行。 */
  readonly selectedOnly: boolean
  /** 方法一律写成**属性声明**：面板会把它们摘下来传给导航/行组件，实现体也都不读 `this`——方法简写会被
   *  `unbound-method` 误报。 */
  /** 这个组折没折（平铺组恒 false：折叠集里就算混进平铺键也不作数）。 */
  isCollapsed: (projectDir: string) => boolean
  /** 返回该组当前可见窗口内应渲染的行切片；分组未折叠但超出窗口时按每批页宽增量展开。 */
  visibleRowsOf: (group: ProjectGroup<R>) => readonly R[]
  showMoreInGroup: (projectDir: string) => void
  /** 若目标行落在该组当前渲染窗口之后，把窗口扩到覆盖该行，供检索跳转或选中时自动显现。 */
  revealRow: (id: string) => void
  enterSelect: (seedId?: string) => void
  /** 整批替换（包括隐藏勾选），不继承旧的范围锚点。仅从清单码导入时绑定该码。 */
  replaceChecked: (ids: readonly string[], code?: string) => void
  /** 在“仅看已选”与完整清单之间切换；没有勾选时不允许进入。 */
  toggleSelectedOnly: () => void
  readonly selectionCode: string | undefined
  exitSelect: () => void
  toggleGroup: (projectDir: string) => void
  toggleAllGroups: () => void
  /** 本地筛选换了范围，从展开的第一批重新开始。 */
  resetGroups: () => void
  toggleCheck: (id: string) => void
  /** Shift+点 / Shift+↑↓：按 `ordered`（可见行）序将「锚点→id」整段对齐到锚点当前状态
   *  （Gmail 规则：锚点勾着就整段勾上，取消着就整段取消）；锚点缺失/不在 `ordered` ⇒ 退化
   *  `toggleCheck(id)`（范围只跨可见行）。锚点 = 最近一次 `toggleCheck` 或带 seed 的 `enterSelect`。 */
  rangeCheck: (id: string) => void
  /** 剔除指定的勾选项，如底栏的取消隐藏勾选。 */
  uncheckIds: (ids: readonly string[]) => void
  /** 组头那颗：说的是"这个项目的全部会话"，折叠起来的行也算。勾满再点 = 整组取消。 */
  toggleGroupCheck: (group: { rows: readonly R[] }) => void
  /** 「全选」只作用于清单当前可见的行（展开组 + 当前渲染窗口；多选检索时是命中行）。勾满再点 = 取消这些行。 */
  toggleVisible: (rows: readonly R[]) => void
  /** 检索的可见组根顺序，空数组表示尚无结果，null 回到普通清单。 */
  setSearchOrder: (rows: readonly R[] | null) => void
  groupFullyChecked: (group: { rows: readonly R[] }) => boolean
  groupPartiallyChecked: (group: { rows: readonly R[] }) => boolean
}

type ImportedSelection = { readonly code: string; readonly ids: readonly string[] }
type SelectionState = { readonly checked: ReadonlySet<string>; readonly imported: ImportedSelection | null }
const EMPTY_SELECTION: SelectionState = { checked: new Set(), imported: null }

function withChecked(current: SelectionState, next: ReadonlySet<string>): SelectionState {
  const imported = current.imported?.ids.some((id) => next.has(id)) ? current.imported : null
  return next === current.checked && imported === current.imported ? current : { checked: next, imported }
}

export function useListSelection<R>({
  rows,
  groups,
  idOf,
  checkIdOf,
  sectionIdOf,
  pageSize: rawPageSize,
}: {
  rows: readonly R[] | null
  groups: readonly ProjectGroup<R>[]
  idOf: (row: R) => string
  checkIdOf?: CheckIdOf<R>
  /** 标题随任一成员可见。只有筛选结果中存在可勾选行的标题才能参与组勾选，行快捷键仍按 checkIdOf 判。 */
  sectionIdOf?: (row: R) => string
  pageSize?: number
}): ListSelection<R> {
  const pageSize = Math.max(1, Math.floor(rawPageSize ?? GROUP_PAGE_SIZE))
  const [selectMode, setSelectMode] = useState(false)
  const [selectedOnlyState, setSelectedOnly] = useState(false)
  const [selectionState, setSelectionState] = useState<SelectionState>(EMPTY_SELECTION)
  const { checked, imported } = selectionState
  const [searchOrder, setSearchOrder] = useState<readonly R[] | null>(null)
  /** `idOf` 允许调用方内联传箭头（逐渲染换新引用）：经 `useLatest` 归一成恒稳回调（判据住 `state/value-store.ts`）。 */
  const idOfLatest = useLatest(idOf)
  const keyOf = useCallback((row: R): string => idOfLatest.current(row), [idOfLatest])
  const selectionKey = checkIdOf ?? keyOf
  const idsByRow = useMemo(() => {
    if (!checkIdOf) return null
    return new Map(rows?.map((row) => [keyOf(row), checkIdOf(row)]))
  }, [checkIdOf, rows, keyOf])
  const checkKey = useCallback((id: string) => (idsByRow === null ? id : (idsByRow.get(id) ?? null)), [idsByRow])
  const checkKeys = useCallback(
    (items: readonly R[]) => (checkIdOf ? [...selectableRows(items, checkIdOf).keys()] : items.map(keyOf)),
    [checkIdOf, keyOf],
  )
  /**
   * 折叠起来的组（键 = `projectDir`）；只活在面板这次打开——视图偏好，而宿主 webview 的 origin 是
   * 不透明的 `null`，`localStorage` 那条路在真机上大概率直接抛。
   */
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(new Set())
  /** 单个分组当前放开渲染的行数上限（缺省为 `pageSize`）。 */
  const [groupLimits, setGroupLimits] = useState<ReadonlyMap<string, number>>(new Map())
  /** 范围勾选的锚点（Shift+点的起点）；`exitSelect` 清掉。 */
  const anchorRef = useRef<string | null>(null)

  // 清单换了 ⇒ 勾着的那条可能已不存在（别处删了 / 恢复了）：剔掉它。清单未知（null）不算“没了”：
  // 这一拍只是不知道，勾选留着；读数回来 effect 会再跑一次，把真不在的行剔掉。
  useEffect(() => {
    if (rows === null) return
    const alive = new Set(checkKeys(rows))
    if (anchorRef.current !== null && !hasId(alive, checkKey(anchorRef.current))) anchorRef.current = null
    setSelectionState((current) => {
      if (current.checked.size === 0) return current
      const next = new Set([...current.checked].filter((id) => alive.has(id)))
      return next.size === current.checked.size ? current : withChecked(current, next)
    })
  }, [rows, checkKeys, checkKey])

  const selectable = useMemo(() => {
    const items = groups.flatMap((group) => group.rows)
    return checkIdOf ? [...selectableRows(items, checkIdOf).values()] : items
  }, [groups, checkIdOf])
  const checkedRows = useMemo(
    () => selectable.filter((row) => hasId(checked, selectionKey(row))),
    [selectable, checked, selectionKey],
  )
  const checkedIds = useMemo(() => checkKeys(checkedRows), [checkedRows, checkKeys])

  // 勾选清空或当前清单中已无已选项时立即派生关闭，不闪一帧空清单；同时同步复位内部开关，避免后续新勾选自动跳回“仅看已选”。
  const selectedOnly = selectedOnlyState && checked.size > 0 && (rows === null || checkedIds.length > 0)
  useEffect(() => {
    if (selectedOnlyState && (checked.size === 0 || (rows !== null && checkedIds.length === 0))) setSelectedOnly(false)
  }, [selectedOnlyState, checked.size, rows, checkedIds.length])

  /** 「折没折」的唯一判据：渲染、键盘行集与「全部折叠」读同一份，别在调用侧再抄一遍 `flat` 判断。 */
  const collapsedOf = useCallback(
    (group: ProjectGroup<R>): boolean => collapsibleGroup(group) && collapsedGroups.has(group.projectDir),
    [collapsedGroups],
  )
  const collapsibleCollapsedSet = useMemo(() => {
    const next = new Set<string>()
    for (const group of groups) {
      if (collapsedOf(group)) next.add(group.projectDir)
    }
    return next
  }, [groups, collapsedOf])
  const isCollapsed = useCallback(
    (projectDir: string): boolean => collapsibleCollapsedSet.has(projectDir),
    [collapsibleCollapsedSet],
  )
  const collapsibleCount = useMemo(() => groups.filter(collapsibleGroup).length, [groups])
  const allCollapsed = collapsibleCount > 0 && collapsibleCollapsedSet.size === collapsibleCount

  const visibleRowsOf = useCallback(
    (group: ProjectGroup<R>): readonly R[] => {
      if (selectedOnly) return group.rows
      const limit = groupLimits.get(group.projectDir) ?? pageSize
      return group.rows.length <= limit ? group.rows : group.rows.slice(0, limit)
    },
    [selectedOnly, groupLimits, pageSize],
  )

  const showMoreInGroup = useCallback(
    (projectDir: string): void => {
      setGroupLimits((current) => {
        const next = new Map(current)
        next.set(projectDir, (current.get(projectDir) ?? pageSize) + pageSize)
        return next
      })
    },
    [pageSize],
  )

  /** 若目标行所在的组被折叠则先展开，再把该组渲染窗口扩到覆盖该行，供检索跳转或选中时自动显现。 */
  /**
   * 行身份 → 所在组与组内位置：一份按组列表换版建一次。
   * 原先每帧 `for group → findIndex` 是 O(行)：选中 / 跳转落在窗口外时每条都扫一遍整张清单。
   */
  const rowPosition = useMemo(() => {
    const position = new Map<string, { readonly group: ProjectGroup<R>; readonly at: number }>()
    for (const group of groups) {
      group.rows.forEach((row, at) => {
        const id = keyOf(row)
        // 同一行重复出现在两个组时不改判据：仍认第一个组（与旧 `findIndex` 的扫描序一致）。
        if (!position.has(id)) position.set(id, { group, at })
      })
    }
    return position
  }, [groups, keyOf])

  const revealRow = useCallback(
    (id: string): void => {
      const found = rowPosition.get(id)
      if (found === undefined) return
      const { group, at: index } = found
      setCollapsedGroups((current) => {
        if (!current.has(group.projectDir)) return current
        const next = new Set(current)
        next.delete(group.projectDir)
        return next
      })
      if (index < pageSize) return
      const needed = Math.ceil((index + 1) / pageSize) * pageSize
      setGroupLimits((current) => {
        const existing = current.get(group.projectDir) ?? pageSize
        if (existing >= needed) return current
        const next = new Map(current)
        next.set(group.projectDir, needed)
        return next
      })
    },
    [rowPosition, pageSize],
  )

  const ordered = useMemo(() => {
    if (searchOrder !== null) return searchOrder
    const visible = groups.filter((group) => !collapsedOf(group)).flatMap((group) => visibleRowsOf(group))
    return selectedOnly ? visible.filter((row) => hasId(checked, selectionKey(row))) : visible
  }, [searchOrder, groups, collapsedOf, visibleRowsOf, selectedOnly, checked, selectionKey])
  const choices = useMemo(() => {
    if (!checkIdOf) return undefined
    // 长对话可能整页都是只读的历史段。用分页前、筛选后的第一条可操作行作标题锚点。
    const anchors = new Map(selectable.map((row) => [checkIdOf(row), row]))
    const inGroup = (items: readonly R[]) => {
      const visible = selectableRows(items, sectionIdOf ?? checkIdOf)
      const result: R[] = []
      for (const id of visible.keys()) {
        const anchor = anchors.get(id)
        if (anchor !== undefined) result.push(anchor)
      }
      return result
    }
    return { idOf: checkIdOf, visible: inGroup(ordered), inGroup }
  }, [ordered, checkIdOf, sectionIdOf, selectable])
  const visibleTargets = useMemo(() => choices?.visible ?? ordered, [choices, ordered])
  const hiddenCheckedIds = useMemo(() => {
    if (checkedIds.length === 0) return checkedIds
    const visible = new Set(checkKeys(visibleTargets))
    return checkedIds.filter((id) => !visible.has(id))
  }, [checkedIds, visibleTargets, checkKeys])

  const groupFullyChecked = useCallback(
    (group: { rows: readonly R[] }): boolean =>
      group.rows.length > 0 && group.rows.every((row) => hasId(checked, selectionKey(row))),
    [checked, selectionKey],
  )
  const groupPartiallyChecked = useCallback(
    (group: { rows: readonly R[] }): boolean =>
      !groupFullyChecked(group) && group.rows.some((row) => hasId(checked, selectionKey(row))),
    [groupFullyChecked, checked, selectionKey],
  )
  /** 组头和底栏只差行的范围。批量切换改掉锚点的勾选态时清锚。 */
  const toggleRows = useCallback(
    (rows: readonly R[]): void => {
      const ids = checkKeys(rows)
      if (ids.length === 0) return
      const clear = ids.every((id) => checked.has(id))
      const anchor = anchorRef.current === null ? null : checkKey(anchorRef.current)
      if (anchor !== null && ids.includes(anchor) && checked.has(anchor) === clear) anchorRef.current = null
      setSelectionState((current) => {
        const next = new Set(current.checked)
        for (const id of ids) {
          if (clear) next.delete(id)
          else next.add(id)
        }
        return withChecked(current, next)
      })
    },
    [checked, checkKeys, checkKey],
  )

  /** 单条翻转（`toggleCheck` 与 `rangeCheck` 的退化支共用）：翻哪条，锚点就落在哪条。 */
  const flipCheck = useCallback(
    (rowId: string): void => {
      const id = checkKey(rowId)
      if (id === null) return
      anchorRef.current = rowId
      setSelectionState((current) => {
        const next = new Set(current.checked)
        if (next.delete(id)) return withChecked(current, next)
        next.add(id)
        return { checked: next, imported: current.imported }
      })
    },
    [checkKey],
  )

  // 范围与全选共用可见的勾选单位。标题可能在当前页，首个可迁成员却在下一页。
  const orderedLatest = useLatest(visibleTargets)

  /** 行组件是 memo 的：这条会被逐行传下去，身份必须恒稳（折叠组或扩页改变 ordered 时不触发全量重画）。 */
  const rangeCheck = useCallback(
    (id: string): void => {
      const target = checkKey(id)
      if (target === null) return
      const order = checkKeys(orderedLatest.current)
      const currentAnchor = anchorRef.current
      const anchorKey = currentAnchor === null ? null : checkKey(currentAnchor)
      const from = anchorKey === null ? -1 : order.indexOf(anchorKey)
      const to = order.indexOf(target)
      if (anchorKey === null || from === -1 || to === -1) {
        // 锚点缺失/不可见或目标不可见：范围无从谈起，退化单条（退化本身照旧立锚）。
        flipCheck(id)
        return
      }
      const [lo, hi] = from <= to ? [from, to] : [to, from]
      const slice = order.slice(lo, hi + 1)
      setSelectionState((current) => {
        const shouldSelect = current.checked.has(anchorKey)
        const next = new Set(current.checked)
        let changed = false
        for (const item of slice) {
          if (shouldSelect) {
            if (!next.has(item)) {
              next.add(item)
              changed = true
            }
          } else if (next.delete(item)) {
            changed = true
          }
        }
        return changed ? withChecked(current, next) : current
      })
    },
    [orderedLatest, flipCheck, checkKey, checkKeys],
  )

  const uncheckIds = useCallback(
    (ids: readonly string[]): void => {
      if (ids.length === 0) return
      const drop = new Set(ids)
      if (anchorRef.current !== null && hasId(drop, checkKey(anchorRef.current))) anchorRef.current = null
      setSelectionState((current) => {
        if (current.checked.size === 0) return current
        const next = new Set([...current.checked].filter((id) => !drop.has(id)))
        return next.size === current.checked.size ? current : withChecked(current, next)
      })
    },
    [checkKey],
  )

  const enterSelect = useCallback(
    (rowId?: string): void => {
      const seedId = rowId === undefined ? undefined : checkKey(rowId)
      if (seedId === null) return
      setSelectMode(true)
      if (seedId === undefined || rowId === undefined) return
      anchorRef.current = rowId
      setSelectionState((current) =>
        current.checked.has(seedId)
          ? current
          : { checked: new Set([...current.checked, seedId]), imported: current.imported },
      )
    },
    [checkKey],
  )

  const expandCheckedGroups = useCallback(
    (ids: ReadonlySet<string>) => {
      setCollapsedGroups((current) => {
        const expanded = new Set(current)
        for (const group of groups) {
          if (expanded.has(group.projectDir) && group.rows.some((row) => hasId(ids, selectionKey(row))))
            expanded.delete(group.projectDir)
        }
        return expanded
      })
    },
    [groups, selectionKey],
  )
  const replaceChecked = useCallback(
    (ids: readonly string[], code?: string): void => {
      if (!ids.length) return
      anchorRef.current = null
      setSelectMode(true)
      const next = new Set(ids)
      setSelectionState({ checked: next, imported: code === undefined ? null : { code, ids } })
      setSelectedOnly(true)
      expandCheckedGroups(next)
    },
    [expandCheckedGroups],
  )
  const toggleSelectedOnly = useCallback((): void => {
    if (selectedOnly) {
      setSelectedOnly(false)
      return
    }
    if (checked.size === 0) return
    expandCheckedGroups(checked)
    setSelectedOnly(true)
  }, [selectedOnly, checked, expandCheckedGroups])
  /** 退出模式并清空名单：多选态和选中集是同一次交互的两半，退出后不该留下看不见的名单。 */
  const exitSelect = useCallback((): void => {
    anchorRef.current = null
    setSelectMode(false)
    setSelectedOnly(false)
    setSelectionState(EMPTY_SELECTION)
  }, [])
  const toggleGroup = useCallback((projectDir: string): void => {
    setCollapsedGroups((current) => {
      const next = new Set(current)
      if (next.delete(projectDir)) return next
      next.add(projectDir)
      return next
    })
  }, [])
  const resetGroups = useCallback(() => {
    setCollapsedGroups((current) => (current.size ? new Set() : current))
    setGroupLimits((current) => (current.size ? new Map() : current))
  }, [])
  const toggleAllGroups = useCallback((): void => {
    setCollapsedGroups(
      allCollapsed ? new Set() : new Set(groups.filter(collapsibleGroup).map((group) => group.projectDir)),
    )
  }, [allCollapsed, groups])
  const toggleGroupCheck = useCallback(
    (group: { rows: readonly R[] }): void => {
      toggleRows(group.rows)
    },
    [toggleRows],
  )

  return useMemo<ListSelection<R>>(
    () => ({
      choices,
      selectMode,
      checked,
      checkedRows,
      checkedIds,
      hiddenCheckedIds,
      ordered,
      visibleTargets,
      allCollapsed,
      selectedOnly,
      isCollapsed,
      visibleRowsOf,
      showMoreInGroup,
      revealRow,
      enterSelect,
      selectionCode: imported?.code,
      replaceChecked,
      toggleSelectedOnly,
      exitSelect,
      toggleGroup,
      toggleAllGroups,
      resetGroups,
      toggleCheck: flipCheck,
      rangeCheck,
      uncheckIds,
      toggleGroupCheck,
      toggleVisible: toggleRows,
      setSearchOrder,
      groupFullyChecked,
      groupPartiallyChecked,
    }),
    [
      choices,
      selectMode,
      checked,
      checkedRows,
      checkedIds,
      hiddenCheckedIds,
      ordered,
      visibleTargets,
      allCollapsed,
      selectedOnly,
      isCollapsed,
      visibleRowsOf,
      showMoreInGroup,
      revealRow,
      enterSelect,
      imported,
      replaceChecked,
      toggleSelectedOnly,
      exitSelect,
      toggleGroup,
      toggleAllGroups,
      resetGroups,
      flipCheck,
      rangeCheck,
      uncheckIds,
      toggleGroupCheck,
      toggleRows,
      setSearchOrder,
      groupFullyChecked,
      groupPartiallyChecked,
    ],
  )
}
