/**
 * 两档共用的**详情栏外壳**：固定标题区槽位 + 正文滚动列 + 右缘提问目录。
 * 样稿 v2 的 reading 结构：headline 不滚（标题与元信息行的目录开关位置不随目录开合变化），
 * 正文与目录同在下方 article 里各自滚动。几何只有一个来源：正文列宽住 `DETAIL_TEXT_MAX_WIDTH`，
 * 目录列宽由 `QuestionOutline` 按详情栏宽度算（`OUTLINE_WIDTH` 为上限）。
 */
import { useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import type { Translate } from '../../lib/copy.js'
import {
  DetailChromeContext,
  outlineIsNarrow,
  QuestionOutline,
  type DetailChrome,
  type DetailOutline,
  type OutlineControl,
  type OutlineControlHandle,
} from '../detail/index.js'
import type { ListDom } from './session-list.js'
import { usePanelWidth } from './use-panel-width.js'

/** 详情正文的收口宽度：中央列再宽也不把文字拉成长线。 */
export const DETAIL_TEXT_MAX_WIDTH = 860

const DETAIL_INNER: CSSProperties = {
  minWidth: 0,
  maxWidth: DETAIL_TEXT_MAX_WIDTH,
  width: '100%',
  boxSizing: 'border-box',
}

/** 详情栏外壳：竖排（固定标题区 + 下方正文/目录行）。 */
const DETAIL_PANE: CSSProperties = {
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  minWidth: 0,
  minHeight: 0,
}

/** 正文列与目录列那一行；窄档抽屉与遮罩绝对定位到这一行，标题区与元信息行不被盖住。 */
const DETAIL_ROW: CSSProperties = {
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
  // 自定义属性不在 csstype 的属性表里，走断言（与 `BULK_DANGER` 同一处写法）
  '--dsh-scrollbar-thumb': 'var(--sd-scrollbar-bg-l2)',
  '--dsh-scrollbar-thumb-hover': 'var(--sd-scrollbar-hover-l2)',
} as CSSProperties

const DETAIL_COLUMN: CSSProperties = {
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
  /** 目录开合状态由壳持有；`QuestionOutline` 上报当前形态，元信息行的开关与它共享同一份。 */
  const [outlineOpen, setOutlineOpen] = useState(false)
  /** 标题区槽位：挂载后由 `SessionDetail` 把 headline 与返回条 portal 进来（不随正文滚走）。 */
  const [headSlot, setHeadSlot] = useState<HTMLDivElement | null>(null)
  const controlRef = useRef<OutlineControlHandle | null>(null)
  const toggleRef = useRef<HTMLButtonElement | null>(null)
  const narrow = outlineIsNarrow(paneWidth)
  const control = useMemo<OutlineControl | null>(
    () =>
      outline.hasOutline
        ? {
            open: outlineOpen,
            count: outline.prompts.length,
            toggleRef,
            onToggle: () => {
              controlRef.current?.toggle()
            },
          }
        : null,
    [outline.hasOutline, outline.prompts.length, outlineOpen],
  )
  const chrome = useMemo<DetailChrome>(() => ({ headSlot, outline: control, narrow }), [headSlot, control, narrow])
  return (
    <DetailChromeContext.Provider value={chrome}>
      <div ref={paneRef} className="sd-detail-pane" style={DETAIL_PANE}>
        {/* 标题区槽位在滚动容器之外：目录开合只改下方正文列宽，元信息行的开关位置不动。 */}
        <div ref={setHeadSlot} className="sd-detail-headline" />
        <div style={DETAIL_ROW}>
          <div
            ref={scrollRef}
            className="sd-stable-scroll"
            data-dsh-session-delete={`${kind}-detail`}
            style={DETAIL_COLUMN}
          >
            <div style={DETAIL_INNER}>{children}</div>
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
              hideOwnToggle
              onShownChange={setOutlineOpen}
              controlRef={controlRef}
              focusFallbackRef={toggleRef}
              t={t}
            />
          ) : null}
        </div>
      </div>
    </DetailChromeContext.Provider>
  )
}
