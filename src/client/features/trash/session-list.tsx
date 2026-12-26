/**
 * 会话清单的分组 / 平铺列。各档提供行视图，共用 grid 容器与 ARIA、组头、行壳和状态卡。
 *
 * 只有真有行才挂 grid 与它的 aria（ADR-0028）：失败/加载/空是一块普通内容；`aria-busy` 在容器上（刷新不是第四态）。
 * 底色（详情正画这一条）与 `aria-selected`（勾选集）是两套判据，互不冒充；行 id 在这侧编码，原始身份留 `dom.idAttr`。
 */
import { Fragment, memo, useCallback, useMemo, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { CARD, ROW, type ProjectGroup } from '../../ui/trash-view.js'
import type { ListSelection } from './use-list-selection.js'
import type { TrashNav } from './trash-nav.js'
import type { DelayedPrefetch } from '../../state/use-prefetch.js'
import { intentPrefetchHandlers } from '../../state/use-prefetch.js'
import { Button } from '../../ui/Button.js'
import { Checkbox } from '../../ui/Checkbox.js'
import { Tooltip } from '../../ui/Tooltip.js'
import {
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconFolderOutlineRegular,
  IconWarningOutlineRegular,
} from '../../ui/icons.js'
import { ELLIPSIS, TABULAR_NUMS } from '../../ui/recipe.js'
import type { Translate } from '../../lib/copy.js'

const GROUP_ROW: CSSProperties = { display: 'flex', alignItems: 'center', minWidth: 0, marginBottom: 2 }
const GROUP_CELL: CSSProperties = { display: 'flex', alignItems: 'center', gap: 6, flex: '1 1 auto', minWidth: 0 }
const GROUP_HEAD: CSSProperties = {
  background: 'none',
  border: 'none',
  padding: '6px 8px',
  font: 'inherit',
  height: 'auto',
  textAlign: 'start',
  flex: '1 1 auto',
  gap: 6,
  borderRadius: 6,
  color: 'var(--dsw-alias-label-secondary)',
}
const GROUP_TITLE: CSSProperties = {
  ...ELLIPSIS,
  minWidth: 0,
  flex: '1 1 auto',
  fontWeight: 600,
  fontSize: 12.5,
  lineHeight: '19px',
}
const GROUP_COUNT: CSSProperties = {
  ...TABULAR_NUMS,
  marginLeft: 'auto',
  flex: 'none',
  fontSize: 11.5,
  fontWeight: 400,
  color: 'var(--sd-label-tertiary)',
}
const GROUP_LEAD: CSSProperties = {
  display: 'inline-flex',
  flex: 'none',
  alignItems: 'center',
  color: 'var(--sd-label-tertiary)',
}
const ROW_CELL: CSSProperties = { display: 'flex', alignItems: 'center', gap: 6, flex: '1 1 auto', minWidth: 0 }
const ROW_TEXT: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 1, flex: '1 1 auto', minWidth: 0 }
const ROW_TITLE: CSSProperties = { ...ELLIPSIS, fontSize: 13.5, lineHeight: '20px' }
const ROW_META: CSSProperties = {
  ...ELLIPSIS,
  ...TABULAR_NUMS,
  fontSize: 11.5,
  lineHeight: '17px',
  color: 'var(--sd-label-tertiary)',
}
const CHECK_CELL: CSSProperties = { display: 'flex', alignItems: 'center' }
/** 清单行的纵向叠放（分组 section 与平铺壳共用）：行间距只由这一列的 gap 与行自身边距承担。 */
const GROUP_STACK: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }
/** 容器不留 gap：组间距归 `.sd-session-group + .sd-session-group`，叠在容器 gap 上会把组间空隙撑大。 */
const LIST_COLUMN: CSSProperties = { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0 }
const FAILURE_ICON: CSSProperties = {
  display: 'inline-flex',
  flex: 'none',
  paddingTop: 2,
  color: 'var(--dsw-alias-state-error-primary)',
}
const ROW_FAILURE: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 6,
  paddingTop: 3,
  fontSize: 12,
  lineHeight: '16px',
  color: 'var(--dsw-alias-state-error-primary)',
}

/** 清单 grid 的列数：行恒为两格，组头用 colspan 横跨；各行列数一致是 grid 的播报契约。 */
const COLUMN_COUNT = 2

/** 一档清单进 DOM 的身份：档位名与行身份属性成对出现（`useRowFocus` 也读它）。 */
export interface ListDom {
  /** 档位名前缀用于拼容器、行、组头的 `data-dsh-session-delete` 与 DOM id。 */
  readonly kind: 'trash' | 'archive' | 'integrations'
  /** 行键的 DOM 属性，各档独立命名。 */
  readonly idAttr: string
}

/** 把焦点交还清单某一行：按属性值自己比，不把行 id 拼进选择器——宿主目录名带引号时选择器直接抛。 */
export function useRowFocus(listRef: RefObject<HTMLDivElement | null>, idAttr: string): (rowId: string) => void {
  return useCallback(
    (rowId: string): void => {
      const rows = listRef.current?.querySelectorAll<HTMLElement>(`[${idAttr}]`)
      if (rows === undefined) return
      for (const row of rows) {
        if (row.getAttribute(idAttr) === rowId) {
          row.focus()
          return
        }
      }
    },
    [listRef, idAttr],
  )
}

/** 一行的可见读数；勾选 / 活动行 / tab 落点是清单态，由本模块自己算。 */
export interface SessionRowView {
  /** 回收站按条目、归档按会话、其他按插件与会话定位。多选可另用勾选键。 */
  readonly id: string
  readonly title: string
  /** 标题悬停的全文；`null` ⇒ 不挂 `title`（未命名行没有可展开的原文）。 */
  readonly titleTip: string | null
  readonly meta: string
  readonly metaTip: string
  /** 勾选框由分段标题统一提供时为 null，此时不再绘制逐行勾选框。 */
  readonly checkLabel: string | null
  readonly failure: string | null
  readonly actions: ReactNode
  /** 多选态行内「预览」的可及名（含标题）：换详情，不改变勾选。 */
  readonly previewLabel: string
  /** 多选态行内「预览」的可见短文案。 */
  readonly previewText: string
  /** 多选态预览这一行（宽档更新右栏 / 窄档下钻），与勾选互不影响。 */
  readonly onPreview: () => void
  /** 点行 = 选中看详情；多选态由本模块先拦成「勾 / 取消这一条」。 */
  readonly onSelect: () => void
}

export interface SessionListProps<R> {
  listRef: RefObject<HTMLDivElement | null>
  dom: ListDom
  gridLabel: string
  /** 重读在飞 ⇒ 容器 `aria-busy`（不是第四态）。 */
  refreshing: boolean
  /** 非「有行」那一档的整块内容（加载 / 失败 / 语料缺席 / 空态）：在场就不挂 grid。 */
  notice: ReactNode
  groups: readonly ProjectGroup<R>[]
  groupBadge?: (group: ProjectGroup<R>) => ReactNode
  groupCheckLabel?: (label: string) => string
  /** 组内的分段标题。独立成行，段级操作不占用会话行的点击与键盘导航。 */
  sectionHeading?: (row: R, previous: R | undefined) => ReactNode
  selection: ListSelection<R>
  nav: TrashNav
  /** hover / focus 的延时预取：四件事的接线只在这一处。 */
  prefetch?: DelayedPrefetch<R>
  disabled?: boolean
  /** 清单过期时单独禁用勾选，预览仍按来源复核。 */
  selectionDisabled?: boolean
  /** 当前活动行（选中行，或窄档方向键的光标）：底色与 `aria-activedescendant` 读它。 */
  activeId: string | null
  rowOf: (row: R) => SessionRowView
  t: Translate
}

interface SessionRowProps<R> {
  readonly dom: ListDom
  readonly row: R
  readonly view: SessionRowView
  readonly checked: boolean
  readonly selected: boolean
  readonly selectMode: boolean
  readonly tabStop: boolean
  readonly prefetch: DelayedPrefetch<R> | undefined
  readonly checkDisabled: boolean
  readonly disabled: boolean
  /** 选择面的两条动作恒稳（否则整列 memo 失效）：一条行只重画自己的勾选 / 底色。 */
  readonly onToggleCheck: (id: string) => void
  readonly onRangeCheck: (id: string) => void
}

/**
 * 一行清单的**渲染模块**：读数（`view`）由视图算好交进来，行只负责把勾选 / 活动 / 多选态
 * 落到 DOM。拆出来是为了 memo——多选里点一行只该重画那两行，不该整列重算 `rowOf`（ADR-0084 不做虚拟滚动，
 * 渐进窗口之外还有键鼠两套判据要保住）。
 */
function SessionRowInner<R>({
  dom,
  row,
  view,
  checked,
  checkDisabled,
  disabled,
  selected,
  selectMode,
  tabStop,
  prefetch,
  onToggleCheck,
  onRangeCheck,
}: SessionRowProps<R>): ReactNode {
  // 档位名进 DOM、行 id 只编码——原始 entry id 是回收站目录名，不许改形（`trash/entry.ts` 往返契约）。
  const domId = `sd-${dom.kind}-${encodeURIComponent(view.id)}`
  // Shift 只在 click 上有、onChange 带不出来 ⇒ click 记一笔、change 分派。
  let rowShift = false
  return (
    <div
      id={domId}
      role="row"
      aria-selected={selectMode ? checked : selected}
      aria-disabled={disabled || undefined}
      tabIndex={tabStop ? 0 : -1}
      data-dsh-session-delete={`${dom.kind}-row`}
      className="sd-session-row"
      data-active={selected ? 'true' : undefined}
      data-checking={selectMode ? 'true' : undefined}
      data-checked={selectMode && checked ? 'true' : undefined}
      {...{ [dom.idAttr]: view.id }}
      style={selectMode ? { ...ROW, paddingLeft: 33, paddingRight: 12 } : ROW}
      {...(prefetch ? intentPrefetchHandlers(prefetch, row) : {})}
      onMouseDown={(event) => {
        // 浏览器原生 Shift+点选字发生在 mousedown；多选态拦住它以免拉出大面积文字选中。
        if (selectMode && event.shiftKey) event.preventDefault()
      }}
      onClick={(event) => {
        if (disabled) return
        // 多选态下点行是「勾上/取消这一条」，不再切详情。
        // Shift+点 = 范围勾选（锚点→本行整段对齐锚点勾选态）。
        if (selectMode) {
          if (checkDisabled) return
          if (event.shiftKey) {
            onRangeCheck(view.id)
            return
          }
          onToggleCheck(view.id)
          return
        }
        view.onSelect()
      }}
    >
      {selectMode && view.checkLabel !== null ? (
        <div role="gridcell" className="sd-row-check-cell" style={CHECK_CELL}>
          <Checkbox
            checked={checked}
            disabled={checkDisabled}
            label={view.checkLabel}
            onClick={(event) => {
              rowShift = event.shiftKey
            }}
            onChange={() => {
              if (rowShift) {
                rowShift = false
                onRangeCheck(view.id)
                return
              }
              onToggleCheck(view.id)
            }}
          />
        </div>
      ) : null}
      <div
        role="gridcell"
        aria-colspan={selectMode && view.checkLabel === null ? COLUMN_COUNT : undefined}
        style={ROW_CELL}
      >
        <div style={ROW_TEXT}>
          <div style={ROW_TITLE} className="sd-session-title" title={view.titleTip ?? undefined}>
            {view.title}
          </div>
          <div style={ROW_META} title={view.metaTip}>
            {view.meta}
          </div>
          {/* 动作与原因同一行：失败只坏这一行，不冻结清单。 */}
          {view.failure === null ? null : (
            <div role="status" style={ROW_FAILURE}>
              <span style={{ display: 'inline-flex', flex: 'none' }} aria-hidden="true">
                <IconWarningOutlineRegular size={13} />
              </span>
              <span>{view.failure}</span>
            </div>
          )}
        </div>
        {selectMode ? (
          <button
            type="button"
            className="sd-tool-text sd-row-preview"
            aria-label={view.previewLabel}
            disabled={disabled}
            title={view.previewLabel}
            onClick={(event) => {
              event.stopPropagation()
              view.onPreview()
            }}
          >
            {view.previewText}
          </button>
        ) : null}
      </div>
      {/* 动作浮在行右：桌面纵向（彻底删除在上、恢复/解除归档在下），悬停 / 聚焦 / 选中时露出；
          触屏横排在行尾（layout-*.css）。多选态整排退场。 */}
      {selectMode ? null : (
        <div role="gridcell" className="sd-row-actions">
          {view.actions}
        </div>
      )}
    </div>
  )
}

const SessionRow = memo(SessionRowInner) as typeof SessionRowInner

/** 分组列本体：`notice` 在场时容器仍渲染（焦点与滚动要它），但 grid 的 role 与 aria 不挂。 */
export function SessionList<R extends object>({
  listRef,
  dom,
  gridLabel,
  refreshing,
  notice,
  groups,
  groupBadge,
  groupCheckLabel,
  sectionHeading,
  selection,
  nav,
  disabled = false,
  selectionDisabled = false,
  prefetch,
  activeId,
  rowOf,
  t,
}: SessionListProps<R>) {
  // 只在渲染可见行时格式化。按行对象复用视图，筛选或重读换掉的旧行可随源对象一起释放。
  const viewOf = useMemo(() => {
    const cache = new WeakMap<R, SessionRowView>()
    return (row: R) => {
      const cached = cache.get(row)
      if (cached) return cached
      const view = rowOf(row)
      cache.set(row, view)
      return view
    }
  }, [rowOf])
  const domIdOf = (id: string): string => `sd-${dom.kind}-${encodeURIComponent(id)}`
  const gridActive = notice === null && groups.length > 0
  return (
    <div
      ref={listRef}
      data-dsh-session-delete={`${dom.kind}-list`}
      aria-busy={refreshing || undefined}
      role={gridActive ? 'grid' : undefined}
      aria-label={gridActive ? gridLabel : undefined}
      aria-colcount={gridActive ? COLUMN_COUNT : undefined}
      aria-activedescendant={
        gridActive && nav.activeDescendantId !== null ? domIdOf(nav.activeDescendantId) : undefined
      }
      aria-multiselectable={gridActive && selection.selectMode ? true : undefined}
      tabIndex={-1}
      onKeyDown={(event) => {
        const row = event.target instanceof Element ? event.target.closest(`[${dom.idAttr}]`) : null
        nav.onListKeyDown(event, row?.getAttribute(dom.idAttr) ?? null)
      }}
      style={LIST_COLUMN}
    >
      {notice}
      {gridActive
        ? groups.map((group) => {
            // 平铺组没有组头，折叠与组勾选都不适用：行只住 presentation 壳（见下），不冒充 rowgroup。
            const flat = group.flat === true
            // 「折没折」只问选择面（平铺组恒不折，判据住 `use-list-selection.ts`）：这里不再抄一遍 flat 判断。
            const collapsed = selection.isCollapsed(group.projectDir)
            const visibleRows = collapsed ? [] : selection.visibleRowsOf(group)
            const remaining = group.rows.length - visibleRows.length
            const targets =
              selection.choices && selection.selectMode ? { rows: selection.choices.inGroup(visibleRows) } : group
            const groupLabel =
              groupCheckLabel?.(group.label) ??
              t('list.select.group', { project: group.label, count: targets.rows.length })
            const rowsNode = collapsed
              ? null
              : visibleRows.map((row, index) => {
                  // 读数命中缓存（同一个行对象只在 `rowOf` 换版时重算）；行组件再按读数 + 勾选/活动 memo。
                  const view = viewOf(row)
                  const checkId = selection.choices ? selection.choices.idOf(row) : view.id
                  const heading = sectionHeading?.(row, visibleRows[index - 1])
                  return (
                    <Fragment key={view.id}>
                      {heading && (
                        <div role="row">
                          <div role="gridcell" aria-colspan={COLUMN_COUNT}>
                            {heading}
                          </div>
                        </div>
                      )}
                      <SessionRow
                        dom={dom}
                        row={row}
                        view={view}
                        checked={checkId !== null && selection.checked.has(checkId)}
                        disabled={disabled}
                        checkDisabled={disabled || selectionDisabled || checkId === null}
                        selected={view.id === activeId}
                        selectMode={selection.selectMode}
                        tabStop={view.id === nav.tabStopId}
                        prefetch={prefetch}
                        onToggleCheck={selection.toggleCheck}
                        onRangeCheck={selection.rangeCheck}
                      />
                    </Fragment>
                  )
                })
            const moreNode =
              !collapsed && remaining > 0 ? (
                <div
                  role="row"
                  data-dsh-session-delete={`${dom.kind}-group-more`}
                  style={{ display: 'flex', alignItems: 'center', padding: '4px 8px 2px' }}
                >
                  <div role="gridcell" aria-colspan={COLUMN_COUNT} style={{ display: 'flex', alignItems: 'center' }}>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        selection.showMoreInGroup(group.projectDir)
                      }}
                    >
                      {t('list.group.showMore', {
                        shown: visibleRows.length,
                        total: group.rows.length,
                        remaining,
                      })}
                    </Button>
                  </div>
                </div>
              ) : null
            if (flat) {
              // 不包无名 rowgroup：平铺组本来就不是一个工作区。presentation 壳只为共用分组内的行间距，
              // 不进可访问性树，行与「显示更多」仍是 grid 的 row。
              return (
                <div key={group.projectDir} role="presentation" style={GROUP_STACK}>
                  {rowsNode}
                  {moreNode}
                </div>
              )
            }
            return (
              <section
                key={group.projectDir}
                role="rowgroup"
                data-dsh-session-delete={`${dom.kind}-group`}
                className="sd-session-group"
                aria-label={group.label}
                style={GROUP_STACK}
              >
                <div
                  role="row"
                  data-dsh-session-delete={`${dom.kind}-group-row`}
                  className="sd-session-group-row"
                  style={GROUP_ROW}
                >
                  {/* 组头一格收勾选框与折叠钮：row 的直接子代必须是 cell，colspan 与条目行对齐。 */}
                  <div role="gridcell" aria-colspan={COLUMN_COUNT} style={GROUP_CELL}>
                    {selection.selectMode && targets.rows.length > 0 ? (
                      <Tooltip
                        label={
                          selection.choices ? groupLabel : t('list.select.groupHint', { count: targets.rows.length })
                        }
                        side="right"
                        portal
                      >
                        <span style={{ display: 'inline-flex', alignItems: 'center' }}>
                          <Checkbox
                            checked={selection.groupFullyChecked(targets)}
                            disabled={disabled || selectionDisabled}
                            indeterminate={selection.groupPartiallyChecked(targets)}
                            label={groupLabel}
                            onChange={() => {
                              selection.toggleGroupCheck(targets)
                            }}
                          />
                        </span>
                      </Tooltip>
                    ) : null}
                    {/* 折叠头抄宿主 `DisclosureRow`（文件夹图标 + 悬停三角，条件住 `layout-list.css`）：差异① 可点部分是 `<button>`，显式 `text-align:start`；
                      ② 多选勾选框住在按钮外（`<input>` 不能嵌进 `<button>`）。组头不跟着收掉，计数仍可见。 */}
                    <button
                      type="button"
                      className="sd-disclosure-row sd-group-head"
                      data-dsh-session-delete={`${dom.kind}-group-head`}
                      data-expandable=""
                      aria-expanded={!collapsed}
                      onClick={() => {
                        selection.toggleGroup(group.projectDir)
                      }}
                      style={GROUP_HEAD}
                    >
                      <span style={GROUP_LEAD} aria-hidden="true">
                        {collapsed ? (
                          <IconChevronRightOutlineRegular size={13} />
                        ) : (
                          <IconChevronDownOutlineRegular size={13} />
                        )}
                      </span>
                      <span style={{ ...GROUP_LEAD, color: 'var(--sd-label-tertiary)' }} aria-hidden="true">
                        <IconFolderOutlineRegular size={15} />
                      </span>
                      <span className="sd-disclosure-title" style={GROUP_TITLE} title={group.title}>
                        {group.label}
                      </span>
                      {groupBadge?.(group)}
                      <span style={GROUP_COUNT}>{group.rows.length}</span>
                    </button>
                  </div>
                </div>
                {rowsNode}
                {moreNode}
              </section>
            )
          })
        : null}
    </div>
  )
}

/** 加载那一拍：一句轻读数，不画骨架（清单还不知道有几条）。 */
export function ListLoading({ label }: { label: string }) {
  return <div style={{ padding: '20px 2px', fontSize: 12, color: 'var(--sd-label-tertiary)' }}>{label}</div>
}

export interface ListNoticeProps {
  title: string
  /** 标题下面那句：失败原文或语料缺席的提示。 */
  detail: string
  /** 读数是失败来的 ⇒ 红色警告图标；只是「看不见」⇒ 低调灰（看不见 ≠ 没有）。 */
  tone: 'error' | 'muted'
  onRetry: () => void
  retryLabel: string
}

/** 打断块：图标 + 标题 + 原文/提示 + 重试；`CARD` 那一族带底色边框，与清单行不是一套长相。 */
export function ListNotice({ title, detail, tone, onRetry, retryLabel }: ListNoticeProps) {
  return (
    <div role="status" style={{ ...CARD, alignItems: 'flex-start', gap: 12, padding: '14px' }}>
      <span
        style={
          tone === 'error'
            ? FAILURE_ICON
            : { display: 'inline-flex', flex: 'none', paddingTop: 2, color: 'var(--sd-label-tertiary)' }
        }
        aria-hidden="true"
      >
        <IconWarningOutlineRegular size={16} />
      </span>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flex: '1 1 auto', minWidth: 0 }}>
        <div style={{ fontSize: 13, lineHeight: '19px' }}>{title}</div>
        <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)', wordBreak: 'break-word' }}>
          {detail}
        </div>
      </div>
      <Button variant="outline" size="sm" style={{ flex: 'none' }} onClick={onRetry}>
        {retryLabel}
      </Button>
    </div>
  )
}

export interface ListEmptyProps {
  icon: ReactNode
  title: string
  hint: string
}

/** 空态：居中一块，图标 + 标题 + 一句提示。空清单是读数，不是失败。 */
export function ListEmpty({ icon, title, hint }: ListEmptyProps) {
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 10,
        flex: '1 1 auto',
        minHeight: 180,
        padding: '26px',
        textAlign: 'center',
        color: 'var(--sd-label-tertiary)',
        fontSize: 13,
        lineHeight: '20px',
      }}
    >
      <span
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 'none' }}
        aria-hidden="true"
      >
        {icon}
      </span>
      <strong style={{ fontSize: 15, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>{title}</strong>
      <span style={{ maxWidth: 340 }}>{hint}</span>
    </div>
  )
}
