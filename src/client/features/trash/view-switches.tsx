/**
 * 两档工具行的**视图开关**（全部折叠 / 展开、多选）与检索框右侧的**排序开关**——唯一实现。
 * 两档各写一份就是「归档档工具行走形」那类漂移的温床（上一笔 `dbad2be` 的根因）；这里只收状态与回调，
 * 「进多选先清检索」归面板（只有它知道查询串）。
 *
 * 图标语义：
 * - 折叠 / 展开：字形跟**当前状态**（与分组头同一规则：展开=开盖、全折叠=闭盒），文案跟**动作**；
 * - 多选：字形跟**模式**（叠层勾选框 / 框+叉），按下态由 `.sd-toolbar` 的规则给（`aria-pressed`）。
 * - 排序（{@link SortSwitch}）：三态字形跟**当前方式**（三横线 + 文件夹 / 下箭头 / 上箭头），文案跟
 *   **动作**（循环到下一态）；不钉行尾，紧挨检索框右侧——它是「清单怎么排」，不是行尾那两颗
 *   「清单怎么显示」。
 *
 * 视图开关两颗钮都钉行尾：`marginLeft: auto` 在检索框退场（多选态）时才起作用；检索框在场时它吃满余量。
 *
 * **禁用态**（例外帧：工具行因多选态或检索词仍在场，而清单没有行）：被禁用的那颗走
 * `.sd-toolbar .sd-icon-btn:disabled` 压暗到 0.4 且 `not-allowed`（多选态下「退出多选」保持可点）
 * （与旧文字钮同档）。原生 disabled 按钮不吃 hover / focus，所以这时 tooltip 不出现，名字仍由
 * `aria-label` 交给读屏——不为提示再包一层锚点（上一笔 `dbad2be` 的教训）。
 */
import type { ReactElement } from 'react'
import type { Translate } from '../../lib/copy.js'
import { Tooltip } from '../../ui/Tooltip.js'
import {
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconMultiSelectExit,
  IconMultiSelectStack,
  IconSortAscOutlineRegular,
  IconSortDescOutlineRegular,
  IconSortFolderOutlineRegular,
} from '../../ui/icons.js'
import type { ListSortMode } from '../../ui/trash-view.js'

export interface ViewSwitchesProps {
  readonly allCollapsed: boolean
  readonly selectMode: boolean
  readonly collapseDisabled: boolean
  /** 没东西可选时不可进多选；**已经进来的**仍能退出（面板按 `!selectMode` 放行，与既有判据同一条）。 */
  readonly selectDisabled: boolean
  readonly onToggleAll: () => void
  readonly onToggleSelect: () => void
  readonly t: Translate
}

export function ViewSwitches({
  allCollapsed,
  selectMode,
  collapseDisabled,
  selectDisabled,
  onToggleAll,
  onToggleSelect,
  t,
}: ViewSwitchesProps): ReactElement {
  const collapseLabel = allCollapsed ? t('list.group.expandAll') : t('list.group.collapseAll')
  const selectLabel = selectMode ? t('list.select.exit') : t('list.select.enter')
  return (
    <>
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
      <Tooltip label={selectLabel} side="bottom">
        <button
          type="button"
          className="sd-icon-btn"
          aria-label={selectLabel}
          aria-pressed={selectMode}
          disabled={selectDisabled}
          onClick={onToggleSelect}
        >
          {selectMode ? <IconMultiSelectExit size={14} /> : <IconMultiSelectStack size={14} />}
        </button>
      </Tooltip>
    </>
  )
}

export interface SortSwitchProps {
  readonly mode: ListSortMode
  readonly onCycle: () => void
  readonly t: Translate
}

/** 检索框右侧的排序开关（两档共用一颗）：文件夹 → 时间倒序 → 时间正序 → 文件夹。 */
export function SortSwitch({ mode, onCycle, t }: SortSwitchProps): ReactElement {
  const label =
    mode === 'folder'
      ? t('list.sort.byTimeDesc')
      : mode === 'time-desc'
        ? t('list.sort.byTimeAsc')
        : t('list.sort.byFolder')
  return (
    <Tooltip label={label} side="bottom">
      <button type="button" className="sd-icon-btn" aria-label={label} onClick={onCycle}>
        {mode === 'folder' ? (
          <IconSortFolderOutlineRegular size={14} />
        ) : mode === 'time-desc' ? (
          <IconSortDescOutlineRegular size={14} />
        ) : (
          <IconSortAscOutlineRegular size={14} />
        )}
      </button>
    </Tooltip>
  )
}
