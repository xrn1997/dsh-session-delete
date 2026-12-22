/**
 * 详情右缘每条提问都显示文字预览。只有刻度时，读者得逐个悬停才能找到目标，
 * 跳转超过补页上限时也很难挑出更近的一句。
 * 宽面板用常驻右列，避免反复打开抽屉遮住正文。窄面板收成覆盖抽屉，
 * 从标题区下方开始。生产详情由外壳（`DetailPane`）在标题区放同一颗开关（`hideOwnToggle`），
 * 收起后不留窄列；独立组件不传 `hideOwnToggle` 时保留药丸 / 44px 窄列形态。三种外壳共用同一份列表。
 *
 * 判据三条：**没有提问就不画目录**（也不留药丸）；**当前那句跟着正文走**（`aria-current` + 目录自己滚到
 * 可见，不带动正文）；**保持期条目禁用、外壳仍可开合**（跳转会把别人的游标补进这一页）。
 * 当前哪句、补页循环与「太远」的账都在 `use-question-outline.ts`；这里只管画与开合。
 *
 * 几何只有一个来源：列宽上限住 `OUTLINE_WIDTH` / `OUTLINE_WIDTH_MIN`，详情栏宽度由面板量好传进来（`paneWidth`）；样式表不抄第二份。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import { formatDateTime } from '../../lib/format.js'
import { absoluteText, type Translate } from '../../lib/copy.js'
import { IconChevronDownOutlineRegular, IconCloseOutlineRegular, IconListOutlineRegular } from '../../ui/icons.js'
import { cssEscape } from '../../ui/css-escape.js'
import type { OutlineNotice } from './use-question-outline.js'
import type { TrashDetailPromptWire } from '../../../shared/wire.js'

/** 目录列宽上限（px）：按详情栏宽度的 20% 流式取值，夹在 198–236px。 */
export const OUTLINE_WIDTH = 236
export const OUTLINE_WIDTH_MIN = 198

/** 详情栏至少这么宽才放得下常驻列：目录列（198–236）+ 正文可读宽。再窄就收成抽屉，不压正文。
 *  760 这一档是 1280px 窗口分栏后详情栏的实测宽度（770），再高一级就把常见笔记本挡在常驻列之外。 */
export const OUTLINE_MIN_PANE_WIDTH = 760

/** 详情栏这一刻是否放不下常驻列。外壳与目录都问这一个判据，别各写一份比较。 */
export function outlineIsNarrow(paneWidth: number): boolean {
  return paneWidth < OUTLINE_MIN_PANE_WIDTH
}

/** 开合状态记本地；写不进 localStorage 时退回同一页面内的内存（重开面板仍生效，刷新后才回到默认）。 */
const OUTLINE_STORAGE_KEY = 'xrn1997-session-delete.outline'

/** 宿主 webview 的 origin 是不透明 `null`，`localStorage` 那条路在真机上可能直接抛：这一格兜住同一页面的重挂。 */
let memoryColumnOpen: boolean | null = null

function readColumnOpen(): boolean {
  try {
    const open = window.localStorage.getItem(OUTLINE_STORAGE_KEY) !== 'closed'
    // 读得到就以存储为准，顺手同步内存兜底（同一页面里存储恢复/被清掉后不沿用旧值）。
    memoryColumnOpen = open
    return open
  } catch {
    return memoryColumnOpen ?? true
  }
}

function writeColumnOpen(open: boolean): void {
  memoryColumnOpen = open
  try {
    window.localStorage.setItem(OUTLINE_STORAGE_KEY, open ? 'open' : 'closed')
  } catch {
    // 写不了 localStorage：靠上面的内存兜底，本次页面内仍然生效，不提示
  }
}

/** 目录壳（`DetailPane`）借给标题区按钮的切换手柄：只做开 / 收，不复制目录状态。 */
export interface OutlineControlHandle {
  readonly toggle: () => void
}

export interface QuestionOutlineProps {
  /** 整本会话的提问索引（首次读就过线，翻页不重复搬）。 */
  readonly prompts: readonly TrashDetailPromptWire[]
  /** 已加载的块 id：未加载的那条更淡，点它要先补页。 */
  readonly loadedIds: ReadonlySet<string>
  readonly activeId: string | null
  readonly busyId: string | null
  /** 跳转收手时的说明（目前只有「太远」一种）。 */
  readonly notice: OutlineNotice | null
  readonly onJump: (id: string) => void
  /** 详情栏这一刻的盒子宽（面板量好传进来）：决定常驻列还是药丸 + 抽屉。 */
  readonly paneWidth: number
  /** 详情保持期：目录跟着上一条的帧顶住；条目不接受跳转，但目录仍可开合。 */
  readonly disabled?: boolean
  /** 生产详情：开关由外壳（`DetailPane`）摆在标题区，这里不再画自己的药丸 / 浮动开关，
   *  关掉后也不留 44px 窄列（正文直接铺满）。独立单测不传，保留药丸形态。 */
  readonly hideOwnToggle?: boolean
  /** 当前是否展开（常驻列或抽屉）：外壳据此更新标题区按钮的 aria-expanded。 */
  readonly onShownChange?: (shown: boolean) => void
  /** 外壳取切换手柄的槽；与 `hideOwnToggle` 配套。 */
  readonly controlRef?: RefObject<OutlineControlHandle | null>
  /** 关闭后焦点归还的兜底（生产里是标题区的「提问目录」按钮）；无药丸时不掉进 body。 */
  readonly focusFallbackRef?: RefObject<HTMLButtonElement | null>
  readonly t: Translate
}

export function QuestionOutline({
  prompts,
  loadedIds,
  activeId,
  busyId,
  notice,
  onJump,
  paneWidth,
  disabled = false,
  hideOwnToggle = false,
  onShownChange,
  controlRef,
  focusFallbackRef,
  t,
}: QuestionOutlineProps) {
  const [columnOpen, setColumnOpen] = useState(readColumnOpen)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [focusId, setFocusId] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const pillRef = useRef<HTMLButtonElement | null>(null)
  const closeRef = useRef<HTMLButtonElement | null>(null)
  /** 目录一收起，焦点交还药丸：触发的节点已卸载，不还原就会掉进 body。 */
  const refocusPill = useRef(false)
  /** 焦点这一刻在不在目录里：换形态（宽列↔药丸、抽屉→药丸）会把目录整块卸载，先记下来才知道该不该还原。 */
  const focusInside = useRef(false)
  /** 窄档点了一条还没加载的：抽屉留到补页落定再收。
   *  补页是异步的，点完就收会把「补页中 / 太远」一起藏掉；「太远」要读，所以留在抽屉里让读者自己关。 */
  const closeAfterJump = useRef(false)
  /** 从药丸展开时把焦点交给当前句；尺寸变化换形态不算「读者打开了它」，不抢焦点。 */
  const focusListOnOpen = useRef(false)
  const indexes = useMemo(() => new Map(prompts.map((prompt, index) => [prompt.id, index])), [prompts])
  const activeIndex = activeId === null ? -1 : (indexes.get(activeId) ?? -1)
  const focusIndex = focusId === null ? -1 : (indexes.get(focusId) ?? -1)
  /** 一个 Tab 停点：聚焦过的那条，否则当前那句，再否则第一条。方向键在目录内移动。 */
  const tabIndex = focusIndex >= 0 ? focusIndex : Math.max(0, activeIndex)

  const narrow = outlineIsNarrow(paneWidth)
  /** 泳道列宽按详情栏宽度的 20% 流式取值，夹在 [198, 236]。 */
  const columnWidth = Math.max(OUTLINE_WIDTH_MIN, Math.min(OUTLINE_WIDTH, Math.round(paneWidth * 0.2)))
  /** 窄面板不自动撑开抽屉（会盖住刚打开的正文）；宽面板的开合按本地记忆。 */
  const drawerShown = narrow && drawerOpen
  const columnShown = !narrow && columnOpen
  const shown = drawerShown || columnShown

  const close = useCallback((): void => {
    closeAfterJump.current = false
    refocusPill.current = true
    if (narrow) {
      setDrawerOpen(false)
      return
    }
    setColumnOpen(false)
    writeColumnOpen(false)
  }, [narrow])

  const open = useCallback((): void => {
    // 读者自己又打开了：之前那一跳留下的「落定后再收」不再作数，不能替他关。
    closeAfterJump.current = false
    focusListOnOpen.current = true
    if (narrow) {
      setDrawerOpen(true)
      return
    }
    setColumnOpen(true)
    writeColumnOpen(true)
  }, [narrow])

  /** 跳转并收抽屉：已加载的直接收起，没加载的等补页落定再收，别把反馈一起藏掉。 */
  const jumpTo = useCallback(
    (id: string): void => {
      if (disabled) return
      onJump(id)
      if (!narrow) return
      if (loadedIds.has(id)) close()
      else closeAfterJump.current = true
    },
    [disabled, onJump, narrow, loadedIds, close],
  )

  // 外壳（DetailPane）要的当前开合：标题区按钮的 aria-expanded、同名快捷入口显隐跟着走。
  // layout 阶段同步：抽屉已画而顶栏按钮还没收的那一拍不画出来（一帧里两颗同名按钮也不给读屏）。
  useLayoutEffect(() => {
    onShownChange?.(shown)
  }, [shown, onShownChange])

  // 把开合手柄交给外壳：标题区按钮点击时开 / 收当前这一形态（宽列或抽屉）。
  useEffect(() => {
    if (controlRef === undefined) return
    controlRef.current = { toggle: shown ? close : open }
    return () => {
      controlRef.current = null
    }
  }, [controlRef, shown, close, open])

  // 目录整块卸载时把焦点交还药丸：关闭钮、Esc、点条目、点抽屉外，以及宽窄形态切换都走这里。
  // 只有「读者刚刚还在目录里」或「确实按了收起」才接焦点，别处的一律不抢。
  useEffect(() => {
    if (shown || (!refocusPill.current && !focusInside.current)) return
    refocusPill.current = false
    focusInside.current = false
    const target = pillRef.current ?? focusFallbackRef?.current
    target?.focus()
  }, [shown, focusFallbackRef])

  // 换主体（prompts 换身份）时收起抽屉、忘掉上一条聚焦的条目：落点不该留到新的一条上。
  useEffect(() => {
    setDrawerOpen(false)
    setFocusId(null)
  }, [prompts])

  // 窄档开着的抽屉跟着形态走：拉宽后抽屉形态不成立，不能让它在下一次变窄时自己盖回来。
  useEffect(() => {
    if (!narrow) setDrawerOpen(false)
  }, [narrow])

  // 窄档点过未加载的那条后，等补页落定再收起抽屉（落地或失败都收）；「太远」留在抽屉里让人读完自己关。
  // 补页途中被拉宽时抽屉已经不在：只清待收标记，别把常驻列也顺手关了。
  useEffect(() => {
    if (!closeAfterJump.current || busyId !== null) return
    closeAfterJump.current = false
    if (notice === null && narrow) close()
  }, [busyId, close, narrow, notice])

  // 从药丸展开时把焦点交给当前那句（没有就第一条）；键盘用户不必先 Tab 一圈。
  useEffect(() => {
    if (!shown || !focusListOnOpen.current) return
    focusListOnOpen.current = false
    // 保持期条目全是禁用的：焦点交给人能操作的开关（窄档是抽屉关闭钮，宽档是常驻药丸），不落在不可用节点上。
    if (disabled) {
      const target = narrow ? closeRef.current : pillRef.current
      target?.focus()
      return
    }
    const list = listRef.current
    if (list === null) return
    const target = list.querySelector<HTMLElement>(`[data-prompt-id="${cssEscape(prompts[tabIndex]?.id ?? '')}"]`)
    target?.focus()
    // 只在开合这一拍交焦点：之后正文滚动导致当前句变化时不该抢焦点。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tabIndex / disabled 是这一拍的快照，列进依赖会每次滚动抢焦点
  }, [shown])

  // 当前那句滚进目录视野：只滚目录自己，不带动正文。
  useEffect(() => {
    if (!shown || activeId === null) return
    const list = listRef.current
    const item = list?.querySelector<HTMLElement>(`[data-prompt-id="${cssEscape(activeId)}"]`)
    if (list === null || item === null || item === undefined) return
    const box = list.getBoundingClientRect()
    const rect = item.getBoundingClientRect()
    const top = rect.top - box.top + list.scrollTop
    const bottom = top + rect.height
    if (top < list.scrollTop) list.scrollTop = top
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
  }, [activeId, shown])

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (disabled) return
    const from = focusIndex >= 0 ? focusIndex : Math.max(0, activeIndex)
    let next: number | null = null
    if (event.key === 'ArrowDown') next = Math.min(prompts.length - 1, from + 1)
    else if (event.key === 'ArrowUp') next = Math.max(0, from - 1)
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = prompts.length - 1
    if (next === null) return
    event.preventDefault()
    const mark = listRef.current?.querySelector<HTMLElement>(`[data-prompt-id="${cssEscape(prompts[next]?.id ?? '')}"]`)
    mark?.focus()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (!drawerShown || event.key !== 'Escape') return
    event.preventDefault()
    refocusPill.current = true
    close()
  }

  if (prompts.length === 0) return null

  const list = (
    <div className="sd-outline-list" ref={listRef} onKeyDown={onListKeyDown}>
      {prompts.map((prompt, index) => {
        const previous = prompts[index - 1]
        const sameDay =
          previous !== undefined && new Date(previous.at).toDateString() === new Date(prompt.at).toDateString()
        const timestamp = absoluteText(prompt.at)
        const loaded = loadedIds.has(prompt.id)
        const busy = prompt.id === busyId
        const label =
          prompt.preview === ''
            ? t('detail.outline.jumpUntitled', { n: index + 1 })
            : t('detail.outline.jump', { n: index + 1, preview: prompt.preview })
        return (
          <button
            key={prompt.id}
            type="button"
            className="sd-outline-item"
            data-prompt-id={prompt.id}
            data-loaded={loaded ? undefined : 'false'}
            data-loading={busy ? 'true' : undefined}
            aria-current={prompt.id === activeId ? 'true' : undefined}
            aria-busy={busy ? 'true' : undefined}
            aria-label={label}
            aria-description={timestamp}
            // 悬停给整句：未加载时说明点下去要先补页，别让人以为坏了。
            title={loaded ? (prompt.preview === '' ? undefined : prompt.preview) : t('detail.outline.unloaded')}
            disabled={disabled}
            tabIndex={index === tabIndex ? 0 : -1}
            onFocus={() => {
              setFocusId(prompt.id)
            }}
            onClick={() => {
              jumpTo(prompt.id)
            }}
          >
            <span className="sd-outline-preview">
              {prompt.preview === '' ? t('detail.outline.noPreview') : prompt.preview}
            </span>
            <span className="sd-outline-meta" title={timestamp}>
              {sameDay ? formatDateTime(prompt.at, 'clock') : timestamp}
            </span>
          </button>
        )
      })}
    </div>
  )

  const head = (
    <div className="sd-outline-head">
      <span className="sd-outline-title">{t('detail.outline.label')}</span>
      <span className="sd-outline-count">{prompts.length}</span>
      {/* 宽面板开关浮在列头右侧（wideToggle）或详情标题区（hideOwnToggle），框内不另放按钮，避免被浮层盖住。 */}
      {narrow ? (
        <span className="sd-outline-head-actions">
          <button
            type="button"
            className="sd-outline-close sd-outline-latest-head"
            data-dsh-session-delete="outline-latest"
            aria-label={t('detail.outline.jumpLatest')}
            title={t('detail.outline.jumpLatest')}
            disabled={disabled}
            onClick={() => {
              const latest = prompts[prompts.length - 1]
              if (latest !== undefined) jumpTo(latest.id)
            }}
          >
            <IconChevronDownOutlineRegular size={13} />
          </button>
          <button
            ref={closeRef}
            type="button"
            className="sd-outline-close"
            aria-label={t('detail.outline.close')}
            onClick={close}
          >
            <IconCloseOutlineRegular size={12} />
          </button>
        </span>
      ) : null}
    </div>
  )

  const status =
    notice === null ? null : (
      <div className="sd-outline-notice" role="status">
        {t('detail.outline.tooFar')}
      </div>
    )

  const pill = (
    <button
      ref={pillRef}
      type="button"
      className="sd-outline-pill"
      data-floating={narrow ? 'true' : undefined}
      aria-label={t('detail.outline.open')}
      title={t('detail.outline.open')}
      onClick={open}
    >
      <IconListOutlineRegular size={14} />
      <span className="sd-outline-pill-count">{prompts.length}</span>
    </button>
  )

  /** 宽面板唯一的目录开关：展开时它浮在目录列头右侧，收起时回到 44px 窄列的同一位置；
   *  不再用「列头一个关闭钮 + 窄列一个药丸」两颗控件，位置与名字都不再跳。 */
  const wideToggle = (
    <button
      ref={pillRef}
      type="button"
      className="sd-outline-pill sd-outline-toggle-wide"
      aria-expanded={columnShown}
      aria-label={columnShown ? t('detail.outline.close') : t('detail.outline.open')}
      title={columnShown ? t('detail.outline.close') : t('detail.outline.open')}
      onClick={columnShown ? close : open}
    >
      <IconListOutlineRegular size={14} />
      <span className="sd-outline-pill-count">{prompts.length}</span>
    </button>
  )

  return (
    <>
      {drawerShown ? (
        <div className="sd-outline-backdrop" data-testid="outline-backdrop" aria-hidden="true" onClick={close} />
      ) : null}
      {shown ? (
        <nav
          className={drawerShown ? 'sd-outline sd-outline-drawer' : 'sd-outline'}
          aria-label={t('detail.outline.label')}
          data-variant={drawerShown ? 'drawer' : undefined}
          data-disabled={disabled ? 'true' : undefined}
          style={drawerShown ? undefined : { width: columnWidth }}
          onFocusCapture={() => {
            focusInside.current = true
          }}
          onBlurCapture={(event: ReactFocusEvent<HTMLElement>) => {
            const next = event.relatedTarget
            focusInside.current = next instanceof Node && event.currentTarget.contains(next)
          }}
          onKeyDown={onKeyDown}
        >
          {drawerShown || !hideOwnToggle ? head : null}
          {list}
          {status}
        </nav>
      ) : hideOwnToggle ? null : narrow ? (
        pill
      ) : (
        // 宽面板收起：留一条 44px 窄列给正文让位；药丸本身固定浮在详情栏右上角。
        <div className="sd-outline sd-outline-stub" />
      )}
      {narrow || hideOwnToggle ? null : wideToggle}
    </>
  )
}
