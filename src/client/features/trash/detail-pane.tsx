/**
 * 两档共用的**栏外壳**：详情栏（滚动容器 + 右缘提问目录）与清单栏（滚动容器）。几何只有一个来源：
 * 正文列宽住 `DETAIL_TEXT_MAX_WIDTH`、目录列宽住 `OUTLINE_WIDTH`；样式表再抄一份列宽
 * 就是第二份事实，迟早漂开（样式表不许抄第二份，改它要连带过 `ui.css` 文件头的逐属性核对）。
 * 目录的形态（常驻列 / 药丸 + 抽屉）按**详情栏自己量到的宽度**定：窄面板不压正文。
 */
import { useRef, type CSSProperties, type ReactNode, type RefObject } from 'react'
import type { Translate } from '../../lib/copy.js'
import { outlineIsNarrow, QuestionOutline, type DetailOutline } from '../detail/index.js'
import type { ListDom } from './session-list.js'
import { usePanelWidth } from './use-panel-width.js'

/** 详情正文的收口宽度：中央列再宽也不把文字拉成长线。 */
export const DETAIL_TEXT_MAX_WIDTH = 860

/** 窄面板里药丸占的右槽：药丸 32 + 右距 6 ×2。只在这一形态下留，正文不从药丸底下穿过去；
 *  宽面板的目录是独立列、不吃这条内距（与旧轨道「无条件留右槽」的版面稳定判据同源，ADR-0050）。 */
const OUTLINE_GUTTER = 44

const DETAIL_INNER: CSSProperties = {
  minWidth: 0,
  maxWidth: DETAIL_TEXT_MAX_WIDTH,
  width: '100%',
  boxSizing: 'border-box',
}

/** 详情栏的外壳：滚动容器 + 右缘提问目录。宽面板里目录是 flex 兄弟（占位、不盖正文）；
 *  窄面板里由目录自己换成绝对定位的药丸 / 抽屉。 */
const DETAIL_PANE: CSSProperties = {
  position: 'relative',
  display: 'flex',
  flex: '1 1 auto',
  minWidth: 0,
  minHeight: 0,
}

/**
 * 两栏共用的滚动配方。**滚动条不用注入任何 CSS 就已经是宿主的**：宿主在 `body` 上给出一组量
 * （`--dsh-scrollbar-width` 等）并用全局 `::-webkit-scrollbar*` 规则消费 ⇒ 这两栏的滚动容器
 * 不写 `scrollbar-color` / `scrollbar-width`，拿到的就是 5px 圆角 token 条。这里把 thumb 提到 `-l2` 那档，与宿主自己的长滚动面同档。
 */
const SCROLL_COLUMN = {
  overflow: 'auto',
  paddingRight: 10,
  paddingBottom: 8,
  // 自定义属性不在 csstype 的属性表里，走断言（与 `BULK_DANGER` 同一处写法）
  '--dsh-scrollbar-thumb': 'var(--sd-scrollbar-bg-l2)',
  '--dsh-scrollbar-thumb-hover': 'var(--sd-scrollbar-hover-l2)',
} as CSSProperties

const DETAIL_COLUMN: CSSProperties = {
  display: 'flex',
  flex: '1 1 auto',
  minWidth: 0,
  minHeight: 0,
  ...SCROLL_COLUMN,
}

export interface DetailPaneProps {
  /** 这一档的 DOM 身份：详情容器标成 `<kind>-detail`。 */
  kind: ListDom['kind']
  /** 详情栏的滚动容器：分页 prepend 后按高度差补偿滚动位置，提问目录也按它算当前那句。 */
  scrollRef: RefObject<HTMLDivElement | null>
  /** 这一档的提问目录接线（`useDetailOutline`）：没有提问那一拍只画正文。 */
  outline: DetailOutline
  children: ReactNode
  t: Translate
}

export function DetailPane({ kind, scrollRef, outline, children, t }: DetailPaneProps) {
  /** 量详情栏自己（不是 window）：侧栏折叠、拖分栏都改它，而 window 不动。 */
  const paneRef = useRef<HTMLDivElement | null>(null)
  const paneWidth = usePanelWidth(paneRef)
  return (
    <div ref={paneRef} style={DETAIL_PANE}>
      <div
        ref={scrollRef}
        className="sd-stable-scroll"
        data-dsh-session-delete={`${kind}-detail`}
        style={DETAIL_COLUMN}
      >
        <div
          style={
            outline.hasOutline && outlineIsNarrow(paneWidth)
              ? { ...DETAIL_INNER, paddingRight: OUTLINE_GUTTER }
              : DETAIL_INNER
          }
        >
          {children}
        </div>
      </div>
      {outline.hasOutline ? (
        <QuestionOutline
          prompts={outline.prompts}
          loadedIds={outline.loadedIds}
          activeId={outline.handle.activeId}
          busyId={outline.handle.busyId}
          notice={outline.handle.notice}
          onJump={outline.handle.jump}
          paneWidth={paneWidth}
          disabled={outline.disabled}
          t={t}
        />
      ) : null}
    </div>
  )
}

/** 清单那一栏的滚动外壳：宽与 `flex` 由调用点现给，滚动配方与详情栏同一份（`SCROLL_COLUMN`）；
 *  两档都无条件预留滚动条槽（`layout.css` 的 `.sd-stable-scroll`）。 */
export function ListPane({ style, children }: { style: CSSProperties; children: ReactNode }) {
  return (
    <div className="sd-stable-scroll" style={{ ...SCROLL_COLUMN, ...style }}>
      {children}
    </div>
  )
}
