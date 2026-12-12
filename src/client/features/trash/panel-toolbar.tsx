/**
 * 两档工具行的**唯一内容**：检索框、排序开关、折叠/多选开关，以及「进多选先清检索」这条两套批量心智
 * 不并存的行为。回收站与归档此前各拼一遍同一串（顺序、禁用判据与清检索动作都各写一份）。
 *
 * 容器不在这里：工具行是 `PanelTabFrame` 的槽位，包一层自宽 flex 会按内容宽收缩、检索框拿不到 240px
 * basis（2026-12-02 真机反馈的「走形」）。这里只交内容片段。
 */
import type { ReactElement } from 'react'
import type { Translate } from '../../lib/copy.js'
import { SearchBox } from '../search/index.js'
import type { SearchInputRef } from '../search/index.js'
import { SortSwitch, ViewSwitches } from './view-switches.js'
import type { ListSortMode } from '../../ui/trash-view.js'

/** 工具行要的选择面几格（两档的 `ListSelection` 都满足；不整份传，保持这一层的面窄）。 */
export interface PanelToolbarSelection {
  readonly selectMode: boolean
  readonly allCollapsed: boolean
  enterSelect(): void
  exitSelect(): void
  toggleAllGroups(): void
}

export interface PanelToolbarProps {
  readonly selection: PanelToolbarSelection
  readonly sortMode: ListSortMode
  readonly onCycleSort: () => void
  readonly searchQuery: string
  readonly onSearchQuery: (next: string) => void
  readonly searchInputRef: SearchInputRef
  /** 平铺方式没有组可折叠；两档按自己的行集与排序方式给。 */
  readonly collapseDisabled: boolean
  /** 没东西可选时不进多选，但已经进来的要能自己退出去。 */
  readonly selectDisabled: boolean
  readonly t: Translate
}

export function PanelToolbar({
  selection,
  sortMode,
  onCycleSort,
  searchQuery,
  onSearchQuery,
  searchInputRef,
  collapseDisabled,
  selectDisabled,
  t,
}: PanelToolbarProps): ReactElement {
  return (
    <>
      {selection.selectMode ? null : (
        <SearchBox query={searchQuery} onQuery={onSearchQuery} inputRef={searchInputRef} t={t} />
      )}
      {/* 排序方式：紧挨检索框右侧，两档共用一颗（状态按档各记一份）；多选态随检索框一起退场。 */}
      {selection.selectMode ? null : <SortSwitch mode={sortMode} onCycle={onCycleSort} t={t} />}
      <ViewSwitches
        allCollapsed={selection.allCollapsed}
        selectMode={selection.selectMode}
        collapseDisabled={collapseDisabled}
        selectDisabled={selectDisabled}
        onToggleAll={() => {
          selection.toggleAllGroups()
        }}
        onToggleSelect={() => {
          if (selection.selectMode) {
            selection.exitSelect()
            return
          }
          // 两套批量心智不并存：进多选先清检索（否则结果视图留在原地、检索框已退场，界面成死状态）。
          onSearchQuery('')
          selection.enterSelect()
        }}
        t={t}
      />
    </>
  )
}
