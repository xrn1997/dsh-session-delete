/**
 * 内容档共用检索框、排序或筛选、折叠和多选开关。检索框在多选态也
 * 留着——筛选是清单的一种读法，不是另一套「批量心智」，用户要能边搜边勾；「全选」三态框住底部批量条。
 * 回收站的「仅看已选 / 显示全部」也是清单读法的开关，与「退出多选」同住工具行右侧，不混进底部批量动作。
 *
 * 容器不在这里：工具行是 `PanelTabFrame` 的槽位，包一层自宽 flex 会按内容宽收缩、检索框拿不到 240px
 * basis（2026-12-02 真机反馈的「走形」）。这里只交内容片段。
 */
import type { ReactElement, ReactNode } from 'react'
import type { Translate } from '../../lib/copy.js'
import { SearchBox } from '../search/index.js'
import type { SearchInputRef } from '../search/index.js'
import { SortSwitch, ViewSwitches } from './view-switches.js'
import type { ListSortMode } from '../../ui/trash-view.js'

/** 工具行只接收需要的选择状态和操作。 */
export interface PanelToolbarSelection {
  readonly selectMode: boolean
  readonly allCollapsed: boolean
  enterSelect(): void
  exitSelect(): void
  toggleAllGroups(): void
}

export interface PanelToolbarProps {
  /** 档内独有的动作，例如导入清单或刷新。 */
  readonly action?: ReactNode
  /** 回收站档的「仅看已选 / 显示全部」；只在多选态与检索框下方的工具行一起画。归档档不传。 */
  readonly reviewAction?: ReactNode
  readonly selection: PanelToolbarSelection
  readonly tools: { sortMode: ListSortMode; onSelectSort: (mode: ListSortMode) => void } | { filters: ReactNode }
  readonly searchLabel?: string
  readonly searchQuery: string
  readonly onSearchQuery: (next: string) => void
  readonly searchInputRef: SearchInputRef
  /** 各档根据行集和分组方式决定能否折叠。 */
  readonly collapseDisabled: boolean
  /** 没东西可选时不进多选，但已经进来的要能自己退出去。 */
  readonly selectDisabled: boolean
  readonly showSelect?: boolean
  readonly t: Translate
}

export function PanelToolbar({
  action,
  reviewAction,
  selection,
  tools,
  searchLabel,
  searchQuery,
  onSearchQuery,
  searchInputRef,
  collapseDisabled,
  selectDisabled,
  showSelect = true,
  t,
}: PanelToolbarProps): ReactElement {
  return (
    <>
      {/* 检索行：搜索框在货架最上面；多选态也保留，筛选是当前清单的一种读法。 */}
      <div className="sd-shelf-search">
        <SearchBox query={searchQuery} onQuery={onSearchQuery} inputRef={searchInputRef} label={searchLabel} t={t} />
      </div>
      {/* 多选时仍可修改本地筛选，排序入口由多选提示替代。 */}
      <div className="sd-shelf-tools">
        {'filters' in tools ? (
          tools.filters
        ) : selection.selectMode ? (
          <span className="sd-shelf-select-label">{t('list.select.active')}</span>
        ) : searchQuery.trim() !== '' ? (
          <span className="sd-shelf-select-label">{t('search.results.label')}</span>
        ) : (
          <SortSwitch mode={tools.sortMode} onSelect={tools.onSelectSort} t={t} />
        )}
        <div className="sd-shelf-tools-end">
          {action}
          {selection.selectMode ? reviewAction : null}
          <ViewSwitches
            allCollapsed={selection.allCollapsed}
            selectMode={selection.selectMode}
            showCollapse={'filters' in tools || (tools.sortMode === 'folder' && searchQuery.trim() === '')}
            collapseDisabled={collapseDisabled}
            selectDisabled={selectDisabled}
            showSelect={showSelect}
            onToggleAll={() => {
              selection.toggleAllGroups()
            }}
            onToggleSelect={() => {
              if (selection.selectMode) {
                selection.exitSelect()
                return
              }
              // 进多选不清检索：搜索框留在原位，结果区继续显示并在结果行上勾选命中的会话。
              selection.enterSelect()
            }}
            t={t}
          />
        </div>
      </div>
    </>
  )
}
