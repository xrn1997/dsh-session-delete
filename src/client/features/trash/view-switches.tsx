/**
 * 两档工具行的**视图开关**（全部折叠 / 展开、多选，以及多选态的「全选 / 取消全选」）与**排序菜单**——唯一实现。
 * 两档各写一份就是「归档档工具行走形」那类漂移的温床；这里只收状态与回调。
 *
 * 图标语义：
 * - 折叠 / 展开：样稿的折叠按钮只在「按项目」且未检索时出现；
 * - 多选：非多选态只画叠层勾选框入口；已经进来后换「全选 / 取消全选 + 退出多选」两颗文字钮，折叠入口退场。
 * - 排序：触发钮显示当前方式，点开菜单选三种排序之一（与样稿的菜单形态一致）。
 */
import type { ReactElement } from 'react'
import type { Translate } from '../../lib/copy.js'
import { Tooltip } from '../../ui/Tooltip.js'
import { PopupMenu } from '../../ui/PopupMenu.js'
import {
  IconChevronDownOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconMultiSelectStack,
  IconSortAscOutlineRegular,
  IconSortDescOutlineRegular,
  IconSortFolderOutlineRegular,
} from '../../ui/icons.js'
import type { ListSortMode } from '../../ui/trash-view.js'

export interface ViewSwitchesProps {
  readonly allCollapsed: boolean
  readonly selectMode: boolean
  /** 折叠按钮出场：样稿只在按项目分组且没有检索词时画它。 */
  readonly showCollapse: boolean
  readonly collapseDisabled: boolean
  /** 没东西可选时不可进多选；**已经进来的**仍能退出（面板按 `!selectMode` 放行，与既有判据同一条）。 */
  readonly selectDisabled: boolean
  readonly onToggleAll: () => void
  readonly onToggleSelect: () => void
  /** 多选态「全选 / 取消全选」：只作用于调用方给的当前可见行；没可见行时禁用。 */
  readonly selectAllDisabled: boolean
  readonly selectAllChecked: boolean
  readonly onSelectAll: () => void
  readonly t: Translate
}

export function ViewSwitches({
  allCollapsed,
  selectMode,
  showCollapse,
  collapseDisabled,
  selectDisabled,
  onToggleAll,
  onToggleSelect,
  selectAllDisabled,
  selectAllChecked,
  onSelectAll,
  t,
}: ViewSwitchesProps): ReactElement {
  const collapseLabel = allCollapsed ? t('list.group.expandAll') : t('list.group.collapseAll')
  const selectLabel = t('list.select.enter')
  if (selectMode) {
    return (
      <>
        <button
          type="button"
          className="sd-tool-text"
          style={{ marginLeft: 'auto' }}
          disabled={selectAllDisabled}
          onClick={onSelectAll}
        >
          {selectAllChecked ? t('list.select.unselectAll') : t('list.select.all')}
        </button>
        <button type="button" className="sd-tool-btn" onClick={onToggleSelect}>
          {t('list.select.exit')}
        </button>
      </>
    )
  }
  return (
    <>
      {showCollapse ? (
        <Tooltip label={collapseLabel} side="bottom">
          <button
            type="button"
            className="sd-icon-btn"
            style={{ marginLeft: 'auto' }}
            aria-label={collapseLabel}
            disabled={collapseDisabled}
            onClick={onToggleAll}
          >
            {allCollapsed ? <IconFolderCloseRegular size={14} /> : <IconFolderOpenRegular size={14} />}
          </button>
        </Tooltip>
      ) : null}
      <Tooltip label={selectLabel} side="bottom">
        <button
          type="button"
          className="sd-tool-text"
          style={showCollapse ? undefined : { marginLeft: 'auto' }}
          aria-label={selectLabel}
          disabled={selectDisabled}
          onClick={onToggleSelect}
        >
          <IconMultiSelectStack size={14} aria-hidden="true" />
          <span>{selectLabel}</span>
        </button>
      </Tooltip>
    </>
  )
}

export interface SortSwitchProps {
  readonly mode: ListSortMode
  readonly onSelect: (mode: ListSortMode) => void
  readonly t: Translate
}

/** 清单工具排左侧的排序菜单（两档共用一颗）：触发钮显示当前方式，点开是三选一菜单。 */
export function SortSwitch({ mode, onSelect, t }: SortSwitchProps): ReactElement {
  const currentLabel =
    mode === 'folder' ? t('list.sort.folder') : mode === 'time-desc' ? t('list.sort.timeDesc') : t('list.sort.timeAsc')
  const options = [
    { value: 'folder', label: t('list.sort.folder') },
    { value: 'time-desc', label: t('list.sort.timeDesc') },
    { value: 'time-asc', label: t('list.sort.timeAsc') },
  ] as const
  return (
    <PopupMenu
      className="sd-sort-switch"
      menuLabel={t('list.sort.menu')}
      options={options.map((option) => ({
        value: option.value,
        label: option.label,
        selected: option.value === mode,
        onSelect: () => {
          onSelect(option.value)
        },
      }))}
    >
      {mode === 'folder' ? (
        <IconSortFolderOutlineRegular size={14} aria-hidden="true" />
      ) : mode === 'time-desc' ? (
        <IconSortDescOutlineRegular size={14} aria-hidden="true" />
      ) : (
        <IconSortAscOutlineRegular size={14} aria-hidden="true" />
      )}
      <span>{currentLabel}</span>
      <IconChevronDownOutlineRegular size={12} aria-hidden="true" />
    </PopupMenu>
  )
}
