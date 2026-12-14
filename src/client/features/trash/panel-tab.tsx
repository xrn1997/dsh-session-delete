/**
 * 一档的**四格版面**：工具行 / 清单 / 详情 / 页脚。两档共用容器与分栏/下钻分支，视图件只交四个槽位与
 * 三格布局事实。版面事实：工具行住在 body **之外**（长清单滚到底也不滚走）；
 * 两栏成立时清单可拖定宽、详情吃余下，否则铺满。工具行**不是常驻格**：清单没有行时整条不画
 * （{@link toolbarVisible}），视图交 `null`，本组件连容器一起不渲染。返回 **fragment**（不新增 DOM 容器）。
 */
import type { CSSProperties, ReactNode, RefObject } from 'react'
import type { Translate } from '../../lib/copy.js'
import { DetailPane, ListPane } from './detail-pane.js'
import type { ListDom } from './session-list.js'
import type { ColumnResizeHandleProps } from './use-column-resize.js'
import type { DetailOutline } from '../detail/index.js'

/** 页脚条的唯一版式：两档的清空/批量/解除归档/移入都落在这一条上（高度与分隔线同源）。 */
export const PANEL_FOOTER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 12,
  padding: '12px 2px',
  borderTop: '0.5px solid var(--dsw-alias-border-l2)',
}

/** 两栏/下钻那一行（页脚之上，自收滚动）。 */
const BODY: CSSProperties = {
  display: 'flex',
  flex: '1 1 auto',
  gap: 16,
  minHeight: 0,
  minWidth: 0,
}

/**
 * 清单那一栏的**布局**（宽与 `flex` 由本组件按 `split` 现给）。两栏不成立时同一个配方直接铺满：
 * **不再限宽 760 居中**（那条只适用于正文，见 `DETAIL_TEXT_MAX_WIDTH`）；滚动配方住 `SCROLL_COLUMN`。
 */
const LIST_COLUMN: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  boxSizing: 'border-box',
  gap: 7,
  minWidth: 0,
  minHeight: 0,
}

/**
 * 视图开关（全部折叠 / 全部展开、多选）的容器：住面板体顶端、不进滚动容器，长清单滚到底也不滚走；
 * 宽度上限由 `split` 现给（两栏时跟清单列宽，单列时不设上限）。
 */
const TOOLBAR: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  flex: 'none',
  minWidth: 0,
  width: '100%',
  paddingBottom: 8,
}

/** 工具行出场判据的三个事实：清单这一帧有没有行、是否在多选态、有没有检索词。 */
export interface ToolbarVisibility {
  /** 清单这一帧有行（`ready` 且非空）——空表 / 读失败 / 语料不可见 / 首读在飞都没有可操作的东西。 */
  readonly hasRows: boolean
  readonly selectMode: boolean
  readonly searchQuery: string
}

/**
 * 工具行的出场判据（两档共用，视图在交槽位前先问一次）：清单**没有行**时整条工具行退场——
 * 检索框、折叠与多选一起，连容器都不画。清单没有行还摆出整行，只会让宽档（此时不分栏）的
 * 检索框按整块面板铺开，而折叠与多选本来也无事可做。
 *
 * 两个例外，各是一条出口：
 * - **多选态**：清单被清空或读失败后「退出多选」仍要能点——退出入口只在工具行里（回收站档页脚此时也已退场）；
 * - **带检索词**：切档保留检索词，检索在填词那一刻已经跑起来；检索框是唯一可见的清空入口
 *   （结果区只有焦点在里面时的 Esc），藏掉它会把「切档 + 新档首读」变成一个没有出口的结果页。
 */
export function toolbarVisible({ hasRows, selectMode, searchQuery }: ToolbarVisibility): boolean {
  return hasRows || selectMode || searchQuery !== ''
}

/** 详情格的槽位：外壳由帧统一画，调用方只交外壳要的四格（档位、滚动容器、目录接线、正文）。 */
export interface PanelTabDetail {
  readonly kind: ListDom['kind']
  readonly scrollRef: RefObject<HTMLDivElement | null>
  readonly outline: DetailOutline
  readonly children: ReactNode
}

/** 一档视图要的布局事实（几何住面板：断点与列宽拖拽不搬进档里；帧与视图只消费这两格）。 */
export interface PanelTabFrameLayout {
  readonly listWidth: number
  readonly handleProps: ColumnResizeHandleProps
}

export interface PanelTabFrameProps {
  /** 两栏成立（宽槽 + 清单有行）。 */
  readonly split: boolean
  /** 窄档下详情栏在 DOM 里（宽档恒真，本组件按 `split` 先用）。 */
  readonly detailMounted: boolean
  readonly listWidth: number
  readonly handleProps: ColumnResizeHandleProps
  /** 工具行的 DOM 身份（回收站档 `trash-toolbar`、归档档 `archive-toolbar`）：两档都交给帧这一层带，
   *  档自己的视图件只交内容——再包一层自宽 flex 会按内容宽收缩，把检索框与视图开关压窄。 */
  readonly toolbarAttr?: string
  /** 工具行内容；`null` = 这一帧不画工具行（{@link toolbarVisible} 判为退场）——容器一并省掉，
   *  不留一条空行。 */
  readonly toolbar: ReactNode | null
  readonly list: ReactNode
  readonly detail: PanelTabDetail
  readonly footer: ReactNode
  readonly t: Translate
}

/** 四格版面本体。`split` 时清单定宽 + 把手 + 详情；否则 `detailMounted` 时详情铺满，其余清单铺满。 */
export function PanelTabFrame({
  split,
  detailMounted,
  listWidth,
  handleProps,
  toolbarAttr,
  toolbar,
  list,
  detail,
  footer,
  t,
}: PanelTabFrameProps) {
  const detailNode = (
    <DetailPane kind={detail.kind} scrollRef={detail.scrollRef} outline={detail.outline} t={t}>
      {detail.children}
    </DetailPane>
  )
  return (
    <>
      {toolbar === null ? null : (
        <div
          className="sd-toolbar"
          style={{ ...TOOLBAR, maxWidth: split ? listWidth : 'none' }}
          {...(toolbarAttr === undefined ? {} : { 'data-dsh-session-delete': toolbarAttr })}
        >
          {toolbar}
        </div>
      )}
      <div style={BODY}>
        {split ? (
          <>
            <ListPane style={{ ...LIST_COLUMN, flex: `0 0 ${listWidth}px`, width: listWidth }}>{list}</ListPane>
            <span className="sd-width-handle" {...handleProps} />
            {detailNode}
          </>
        ) : detailMounted ? (
          detailNode
        ) : (
          // 单列时铺满 BODY：不给 flex，这一栏会按内容宽缩在行的左边（空态时约 390px）
          <ListPane style={{ ...LIST_COLUMN, flex: '1 1 auto' }}>{list}</ListPane>
        )}
      </div>
      {footer}
    </>
  )
}
