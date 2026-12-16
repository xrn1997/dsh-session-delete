/**
 * 两档工具行的**唯一内容**：检索框、排序开关、折叠/多选开关与多选态的「全选」。检索框在多选态也
 * 留着——筛选是清单的一种读法，不是另一套「批量心智」，用户要能边搜边勾。回收站与归档此前各拼一遍
 * 同一串（顺序与禁用判据各写一份）。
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
  readonly onSelectSort: (mode: ListSortMode) => void
  readonly searchQuery: string
  readonly onSearchQuery: (next: string) => void
  readonly searchInputRef: SearchInputRef
  /** 平铺方式没有组可折叠；两档按自己的行集与排序方式给。 */
  readonly collapseDisabled: boolean
  /** 没东西可选时不进多选，但已经进来的要能自己退出去。 */
  readonly selectDisabled: boolean
  /** 多选态「全选」：只作用于当前可见行，没可见行时禁用。 */
  readonly selectAllDisabled: boolean
  readonly selectAllChecked: boolean
  readonly onSelectAll: () => void
  readonly t: Translate
}

export function PanelToolbar({
  selection,
  sortMode,
  onSelectSort,
  searchQuery,
  onSearchQuery,
  searchInputRef,
  collapseDisabled,
  selectDisabled,
  selectAllDisabled,
  selectAllChecked,
  onSelectAll,
  t,
}: PanelToolbarProps): ReactElement {
  return (
    <>
      {/* 检索行：搜索框在货架最上面；多选态也保留，筛选是当前清单的一种读法。 */}
      <div className="sd-shelf-search">
        <SearchBox query={searchQuery} onQuery={onSearchQuery} inputRef={searchInputRef} t={t} />
      </div>
      {/* 工具行：非多选态是「当前排序 + 折叠/多选」，多选态是「多选中 + 全选 + 退出多选」。 */}
      <div className="sd-shelf-tools">
        {selection.selectMode ? (
          <span className="sd-shelf-select-label">{t('list.select.active')}</span>
        ) : (
          <SortSwitch mode={sortMode} onSelect={onSelectSort} t={t} />
        )}
        <ViewSwitches
          allCollapsed={selection.allCollapsed}
          selectMode={selection.selectMode}
          showCollapse={sortMode === 'folder' && searchQuery.trim() === ''}
          collapseDisabled={collapseDisabled}
          selectDisabled={selectDisabled}
          selectAllDisabled={selectAllDisabled}
          selectAllChecked={selectAllChecked}
          onSelectAll={onSelectAll}
          onToggleAll={() => {
            selection.toggleAllGroups()
          }}
          onToggleSelect={() => {
            if (selection.selectMode) {
              selection.exitSelect()
              return
            }
            // 进多选不清检索：搜索框留在原位，结果区收成可按检索命中的清单视图继续勾选。
            selection.enterSelect()
          }}
          t={t}
        />
      </div>
    </>
  )
}
