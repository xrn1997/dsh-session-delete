/**
 * 会话详情的通用视图（只画状态，不取数）：状态壳、元信息行、工作步骤、提问目录、附件与分页；
 * 完整属性表与计量收在「会话信息」弹层里。
 *
 * 档差只在三个投影口里：`head`（与选中行配对）、`infoRows`（两档各自的行集，弹层内容）、`subagents`（子会话列表）。
 * 两档共用的接线（读路状态 + 分页读面 + 提问目录）由 `use-detail-frame.ts` 拼成详情帧，这里只消费 `state` / `pager`。
 *
 * 两档同守：动作留在清单行；正文是块（用户/助手常显，其余默认折叠；注入也铺进正文——对宿主 Chat 的有意偏离，删之前看全）；助手/思考走 Markdown，提问保持原话。
 *
 * 版式（ADR-0119 / 0120）：标题与元信息行固定在详情栏顶部槽位（不随正文滚），正文与提问目录在下方各自滚动；
 * 用户提问是编号标题，助手回复左对齐、带「助手 + 时间」信息行；完整属性与计量收进右缘「会话信息」弹层。
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { assertNever } from '../../../shared/assert-never.js'
import { localeProbe, stepsText, type Translate } from '../../lib/copy.js'
import {
  HEAD,
  HEAD_META,
  HEAD_META_FACT,
  HEAD_TITLE_ROW,
  HOLD_NOTICE,
  HOLD_NOTICE_DELAY_MS,
  JUMP_MISSING,
  META_CODE,
  META_LABEL,
  META_LINE,
  META_VALUE,
  METRIC_LABEL,
  METRIC_VALUE,
  SHELL,
  STATUS_BLOCK,
  THREAD,
  TITLE_LINE,
  TOOLBAR,
} from './detail-style.js'
import { renderBlock, VIEW_MODES, type ViewMode } from './block-render.js'
import { spanText } from './detail-text.js'
import { hasDialogue, isDisclosureBlock, threadItems } from './detail-blocks.js'
import { QUIET_DANGER } from '../../ui/recipe.js'
import { inertProps } from '../../ui/inert.js'
import {
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconFolderOutlineRegular,
  IconListOutlineRegular,
  IconMultiSelectStack,
  IconWarningOutlineRegular,
} from '../../ui/icons.js'
import { Button } from '../../ui/Button.js'
import { Modal } from '../../ui/Modal.js'
import { PopupMenu } from '../../ui/PopupMenu.js'
import { useDetailFramePager, type DetailFrame, type DetailFrameView } from './use-detail-frame.js'
import { SubagentSection, type SubagentList } from './subagent-section.js'
import { useDetailChrome } from './detail-chrome.js'
import { type SessionDetailWire, type TrashDetailPromptWire } from '../../../shared/wire.js'

/** 详情的导航面（孩子视图的开与回）：类型定义在这里（控制器 `import type` 避免环）；孩子一律按 id 交接（ADR-0055）。 */
export interface DetailNav {
  /** 只在主体是清单选中那条时交出（ADR-0055 沿用的单级判据，唯一实现）。 */
  readonly onOpenChild?: (childId: string) => void
  /** 与 `onOpenChild` 同进同出的意图预取：hover/focus 子会话行时先把它的详情读进来。 */
  readonly onPrefetchChild?: (childId: string) => void
  /** 孩子视图的返回目标；title 是原文（未命名兜底由视图按 t 处理）。 */
  readonly parentContext?: { readonly title: string; readonly onBack: () => void }
}

/** 信息表的一行：标签 + 值（`title` 只在原文值得展开时给，不给就没有悬停提示；`code` 走等宽样式）。 */
export interface DetailInfoRow {
  readonly label: string
  readonly value: string
  readonly title?: string
  readonly code?: boolean
}

/**
 * 「在完整详情中打开」的目标：命中的那条消息的时间戳（块上带同一个 `time`）与查询串（同一毫秒里有多块时按文字挑）。
 * 命中的块不在已加载的这一页 ⇒ 组件出「命中在更早一页 · 加载更早」，不静默放弃。
 */
export interface DetailJump {
  readonly time: number
  readonly query: string
  /** 期望对齐的主体（条目 id / sessionId）：给了就只在详情正画着它时尝试，避免用上一条详情的块误命中。 */
  readonly subjectId?: string
}

export interface SessionDetailProps<S, D extends SessionDetailWire> {
  /** 详情帧：正文读路、分页读面与提问索引（目录槽由栏外壳另管）。 */
  frame: DetailFrame<S, D>
  /** 主体身份（换条复位滚动、body 重挂载的 key、保持提示的判据都按它）。 */
  subjectId: string
  /** 标题与大小与**选中行**配对：列表行给 display name 与大小，详情不重算。 */
  head: { readonly displayName: string; readonly sizeText: string | null }
  /** 元信息行的定位读数（项目 / 模型）：由来源投影从已就绪的详情里折出；缺席 = 这条详情没有可展示的元信息。 */
  facts?: { readonly project: string; readonly models?: string }
  /** 完整属性表（七行 / 五行），在「会话信息」弹层里渲染；首屏只保留元信息行。 */
  infoRows: readonly DetailInfoRow[]
  subagents?: SubagentList
  busy: boolean
  wide: boolean
  onRetry: () => void
  onBack: () => void
  detailNav: DetailNav
  /** 检索跳转目标：给了就在这一帧就绪后对齐到命中块（只对齐、不画落地框）；`undefined` = 普通打开。 */
  jump?: DetailJump | undefined
  /** 跳转落地（滚到了或确认找不到）后回调：调用方据此清掉目标，后续重读不再滚。 */
  onJumpDone?: (() => void) | undefined
  /** 详情头的一条明确提示（例：命中所在的子会话不在摘要里）：不静默把失败当成功。 */
  notice?: string | null
  /** 多选态下的阅读页：标题旁挂一颗「多选预览」pill。 */
  previewing?: boolean | undefined
  t: Translate
}

/** 工作步骤的档位和展开项决定正文高度，返回父会话时须先还原它们，再恢复滚动位置。 */
interface ReadingState {
  readonly subjectId: string
  readonly mode: ViewMode
  readonly openGroups: ReadonlySet<string>
  readonly open: ReadonlySet<string>
}

function initialReading(subjectId: string): ReadingState {
  return { subjectId, mode: 'standard', openGroups: new Set(), open: new Set() }
}

export function SessionDetail<S, D extends SessionDetailWire>({
  frame,
  subjectId,
  head,
  facts,
  infoRows,
  subagents,
  busy,
  wide,
  onRetry,
  onBack,
  detailNav,
  jump,
  onJumpDone,
  notice,
  previewing = false,
  t,
}: SessionDetailProps<S, D>) {
  const { state, pager } = frame
  const { scrollRef } = pager
  const holding = state.kind === 'holding'
  const shownId = state.kind === 'idle' ? null : subjectId
  const [holdNotice, setHoldNotice] = useState(false)
  /** 「会话信息」弹层：完整属性表与计量收在这里，正文首屏不再被它们占住。 */
  const [infoOpen, setInfoOpen] = useState(false)
  const [reading, setReading] = useState(() => initialReading(subjectId))
  const [parent, setParent] = useState<{ reading: ReadingState; top: number } | null>(null)
  // 单级导航只保留一个父会话。换主体时在正文挂载前切换，避免子会话里同名的块沿用父会话的展开状态。
  if (reading.subjectId !== subjectId) {
    setReading(parent?.reading.subjectId === subjectId ? parent.reading : initialReading(subjectId))
  }
  const viewMode = reading.mode
  const setViewMode = (mode: ViewMode): void => {
    if (mode === viewMode || (state.kind !== 'ready' && state.kind !== 'holding')) return
    let open = reading.open
    if (mode === 'verbose') open = new Set(state.detail.blocks.filter(isDisclosureBlock).map((block) => block.id))
    else if (viewMode === 'verbose') open = new Set()
    setReading({ ...reading, mode, open })
  }
  const chrome = useDetailChrome()
  const outlineControl = chrome?.outline ?? null
  useEffect(() => {
    setInfoOpen(false)
  }, [subjectId])

  // 从列表打开孩子前只记一次父会话的位置。返回时等父正文就绪再还原，切到其他会话仍从头读。
  const { onOpenChild, parentContext } = detailNav
  const viewingChild = parentContext !== undefined
  const previousShownId = useRef<string | null | undefined>(undefined)
  useLayoutEffect(() => {
    const previous = previousShownId.current
    previousShownId.current = shownId
    const element = scrollRef?.current
    if (!viewingChild && parent !== null) {
      if (parent.reading.subjectId === shownId && state.kind === 'ready') {
        if (element) element.scrollTop = parent.top
        setParent(null)
        return
      }
      if (parent.reading.subjectId !== shownId) setParent(null)
    }
    if (element && previous !== undefined && previous !== shownId) element.scrollTop = 0
  }, [shownId, scrollRef, viewingChild, state.kind, parent])

  // 提示只在保持超过静默窗口后出现；`holdId` 从 A 换 B 时先收掉上一条的提示，从 B 自己的窗口重新计时。
  const holdId = holding ? subjectId : null
  useEffect(() => {
    setHoldNotice(false)
    if (holdId === null) return
    const timer = setTimeout(() => {
      setHoldNotice(true)
    }, HOLD_NOTICE_DELAY_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [holdId])

  /**
   * 检索跳转：详情一就绪就滚到命中的那块。块上带 `data-block-time`（毫秒时间戳，与命中消息同一个 `time`），
   * 同一毫秒里有多块时按查询串挑第一块文字对得上的。**找不到不等于失败**：命中可能在更早的页里，
   * 那就出「命中在更早一页 · 加载更早」；目标**不在这里作废**，补页后详情再就绪时会重试对齐
   * （与服务端"不做按命中定位分页"的裁决一致）。
   */
  const [jumpMissing, setJumpMissing] = useState(false)
  const jumpKey = jump === undefined ? null : `${subjectId}:${jump.subjectId ?? ''}:${String(jump.time)}:${jump.query}`
  /** 目标只按跳转键认（同一目标 + 同一主体只滚一次）；`jump` 对象本身每次都是新的，不进依赖。 */
  const jumpRef = useRef(jump)
  jumpRef.current = jump
  const jumpOlderCursor = state.kind === 'ready' ? (state.detail.olderCursor ?? null) : null
  useEffect(() => {
    const target = jumpRef.current
    if (jumpKey === null || target === undefined) {
      // 目标作废 / 已落地：别把上一条的「命中在更早一页」提示留在下一条详情上。
      setJumpMissing(false)
      return
    }
    // 只对齐目标主体；换到别的会话时既不滚、也不给提示（提示条也不许串台；目标还在，切回来仍可对齐）。
    if (target.subjectId !== undefined && target.subjectId !== subjectId) {
      setJumpMissing(false)
      return
    }
    if (state.kind !== 'ready') return
    // `scrollRef` 是可选 prop（没有外壳的单测不交它）：缺席就什么都不做，不猜容器。
    const container = scrollRef?.current
    if (container === null || container === undefined) return
    const blocks = [...container.querySelectorAll<HTMLElement>('[data-sd-msg][data-block-time]')]
    const sameTime = blocks.filter((node) => node.dataset['blockTime'] === String(target.time))
    const matched =
      sameTime.find((node) => node.textContent.toLowerCase().includes(target.query.toLowerCase())) ?? sameTime[0]
    if (matched === undefined) {
      if (jumpOlderCursor !== null) {
        // 还有更早的页可补：留着目标，补页落地后本 effect 重跑再试。
        setJumpMissing(true)
        return
      }
      // 页已到底还是没有：那是本会话里确实找不到这段文字（压缩 / 改写），收掉提示并放弃目标。
      setJumpMissing(false)
      onJumpDone?.()
      return
    }
    setJumpMissing(false)
    // 只对齐、不画落地框（宿主 `scrollToTurn` 也只对齐，样式表钉着不写落地框）。
    // jsdom 没有实现 `scrollIntoView`：缺席就跳过滚动，判据本身仍成立（真机由浏览器滚）。
    if (typeof matched.scrollIntoView === 'function') matched.scrollIntoView({ block: 'center' })
    onJumpDone?.()
  }, [jumpKey, state.kind, jumpOlderCursor, scrollRef, onJumpDone, subjectId])

  if (state.kind === 'idle') {
    return (
      <div
        className="sd-detail-empty"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100%',
          padding: 24,
          textAlign: 'center',
          fontSize: 13,
          lineHeight: '20px',
          color: 'var(--sd-label-tertiary)',
        }}
      >
        {t('detail.notSelected')}
      </div>
    )
  }

  const detail = state.kind === 'ready' || state.kind === 'holding' ? state.detail : undefined
  const body =
    detail === undefined ? null : (
      <ReadyBody
        key={subjectId}
        frame={frame}
        detail={detail}
        reading={reading}
        setReading={setReading}
        prompts={frame.outline.prompts}
        t={t}
      />
    )

  const currentMode = VIEW_MODES.find(({ key }) => key === viewMode) ?? VIEW_MODES[1]
  const currentModeLabel = currentMode === undefined ? '' : t(currentMode.label)

  /** 标题区右上角的视图档位菜单与目录开关：同一颗节点不随目录开合换位置。 */
  const headerControls = (
    <>
      <PopupMenu
        className="sd-sub-btn sd-view-mode-btn"
        menuLabel={t('detail.viewMode.label')}
        ariaLabel={t('detail.viewMode.label')}
        align="end"
        options={VIEW_MODES.map(({ key, label }) => ({
          value: key,
          label: t(label),
          selected: key === viewMode,
          onSelect: () => {
            setViewMode(key)
          },
        }))}
      >
        <span>{currentModeLabel}</span>
        <IconChevronDownOutlineRegular size={12} aria-hidden="true" />
      </PopupMenu>
      {outlineControl === null ? null : (
        <button
          type="button"
          ref={outlineControl.toggleRef}
          className="sd-sub-btn sd-outline-opener"
          data-dsh-session-delete="detail-outline-toggle"
          title={t('detail.outline.label')}
          aria-expanded={outlineControl.open}
          onClick={outlineControl.onToggle}
        >
          <IconListOutlineRegular size={15} aria-hidden="true" />
          <span className="sd-outline-opener-label">{t('detail.outline.label')}</span>
          <span className="sd-outline-opener-count">{outlineControl.count}</span>
        </button>
      )}
    </>
  )

  const backbar =
    !wide && parentContext === undefined ? (
      <div data-dsh-session-delete="session-detail-backbar" className="sd-headline-back">
        <button type="button" className="sd-sub-btn" style={{ fontSize: 13 }} onClick={onBack}>
          {t('detail.back')}
        </button>
      </div>
    ) : null
  const childbar =
    parentContext === undefined ? null : (
      <div data-dsh-session-delete="session-detail-childbar" className="sd-headline-back">
        <button
          type="button"
          className="sd-sub-btn"
          style={{ fontSize: 13 }}
          onClick={parentContext.onBack}
          title={parentContext.title === '' ? t('common.untitled') : parentContext.title}
        >
          {t('detail.backToParent')}
        </button>
      </div>
    )

  const header = (
    <div data-dsh-session-delete="session-detail-head" className="sd-headline" style={HEAD}>
      {backbar}
      {childbar}
      <div className="sd-headline-title-row" style={HEAD_TITLE_ROW}>
        <div className="sd-detail-title" style={TITLE_LINE}>
          <span title={head.displayName}>{head.displayName}</span>
        </div>
        {previewing ? (
          <span className="sd-preview-pill">
            <IconMultiSelectStack size={13} aria-hidden="true" />
            {t('detail.preview.pill')}
          </span>
        ) : null}
        {holding && holdNotice ? (
          <span data-dsh-session-delete="session-detail-hold" style={HOLD_NOTICE}>
            {t('detail.loading')}
          </span>
        ) : null}
      </div>
      {/* 元信息与视图工具同进退，独立布局。完整信息表与计量收进「会话信息」。 */}
      {detail !== undefined && facts !== undefined ? (
        <div data-dsh-session-delete="session-detail-meta" className="sd-metadata">
          <div style={HEAD_META}>
            <span
              className="sd-meta-project"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0, maxWidth: '38%' }}
            >
              <IconFolderOutlineRegular size={14} aria-hidden="true" />
              <span style={HEAD_META_FACT} title={facts.project}>
                {facts.project}
              </span>
            </span>
            {facts.models === undefined || facts.models === '' ? null : (
              <>
                <span aria-hidden="true">·</span>
                <span className="sd-meta-model" style={HEAD_META_FACT} title={facts.models}>
                  {facts.models}
                </span>
              </>
            )}
            <div className="sd-meta-actions">
              <button
                type="button"
                className="sd-sub-btn sd-info-btn"
                data-dsh-session-delete="detail-info-open"
                aria-haspopup="dialog"
                onClick={() => {
                  setInfoOpen(true)
                }}
              >
                {t('detail.info')}
                <IconChevronDownOutlineRegular size={12} aria-hidden="true" />
              </button>
              {subagents !== undefined && subagents.rows.length > 0 && onOpenChild !== undefined ? (
                <SubagentSection
                  key={subjectId}
                  list={subagents}
                  parentTitle={head.displayName}
                  onPrefetchChild={detailNav.onPrefetchChild}
                  onOpenChild={(id) => {
                    setParent({ reading, top: scrollRef?.current?.scrollTop ?? 0 })
                    onOpenChild(id)
                  }}
                  t={t}
                />
              ) : null}
            </div>
          </div>
          <span className="sd-view-tools">{headerControls}</span>
        </div>
      ) : null}
      {notice !== undefined && notice !== null && notice !== '' ? (
        <div data-dsh-session-delete="detail-notice" role="status" style={JUMP_MISSING}>
          {notice}
        </div>
      ) : null}
      {jumpMissing && detail !== undefined && (detail.olderCursor ?? null) !== null ? (
        <div data-dsh-session-delete="detail-jump-missing" style={JUMP_MISSING}>
          <span>{t('detail.jump.missing')}</span>
          <Button variant="ghost" size="sm" disabled={frame.pager.loadingOlder} onClick={frame.pager.onLoadOlder}>
            {t('detail.loadOlder')}
          </Button>
        </div>
      ) : null}
    </div>
  )

  const bodyNode = (
    <div className="sd-detail-body" style={SHELL}>
      {(() => {
        switch (state.kind) {
          case 'loading':
            return <LoadingBody t={t} />
          case 'failed':
            return (
              <div role="status" style={STATUS_BLOCK}>
                <span
                  style={{ display: 'inline-flex', flex: 'none', paddingTop: 2, ...QUIET_DANGER }}
                  aria-hidden="true"
                >
                  <IconWarningOutlineRegular size={16} />
                </span>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flex: '1 1 auto', minWidth: 0 }}>
                  <div style={{ fontSize: 13, lineHeight: '19px' }}>{t('detail.readFailed')}</div>
                  <div
                    style={{
                      fontSize: 12,
                      lineHeight: '17px',
                      color: 'var(--sd-label-tertiary)',
                      wordBreak: 'break-word',
                    }}
                  >
                    {state.message}
                  </div>
                </div>
                <Button variant="outline" size="sm" style={{ flex: 'none' }} disabled={busy} onClick={onRetry}>
                  {t('common.retry')}
                </Button>
              </div>
            )
          case 'holding':
            // 保持期：正文按上一条画，但整块 inert + aria-busy，不能把 A 的分页读到 B 上。
            return (
              <div data-dsh-session-delete="session-detail-hold-body" aria-busy="true" {...inertProps(true)}>
                {body}
              </div>
            )
          case 'ready':
            return body
          default:
            return assertNever(state, 'DetailState')
        }
      })()}
    </div>
  )

  const headSlot = chrome === null ? null : chrome.headSlot
  return (
    <>
      {headSlot === null ? header : createPortal(header, headSlot)}
      {bodyNode}
      {detail !== undefined && facts !== undefined ? (
        <SessionInfoModal
          open={infoOpen}
          onClose={() => {
            setInfoOpen(false)
          }}
          head={head}
          infoRows={infoRows}
          detail={detail}
          t={t}
        />
      ) : null}
    </>
  )
}

/** 读数中：没有上一条可保持时才会走到这里（首次）。骨架按内容形状画，不给百分比（本机一条 135ms，进度是假话）。 */
function LoadingBody({ t }: { t: Translate }) {
  return (
    <>
      <div style={{ fontSize: 12, lineHeight: '18px', color: 'var(--sd-label-tertiary)' }}>{t('detail.loading')}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }} aria-hidden="true">
        {(
          [
            ['48px', '72%'],
            ['40px', '58%'],
            ['56px', '66%'],
            ['44px', '50%'],
          ] as const
        ).map(([label, value]) => (
          <div key={label} style={{ display: 'flex', gap: 12 }}>
            <div className="sd-skeleton-bar" style={{ height: 11, width: label, borderRadius: 6 }} />
            <div className="sd-skeleton-bar" style={{ height: 11, width: value, borderRadius: 6 }} />
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }} aria-hidden="true">
        {([70, 96, 52, 88, 34] as const).map((percent) => (
          <div
            key={percent}
            className="sd-skeleton-bar"
            style={{ height: 11, width: `${percent}%`, borderRadius: 6 }}
          />
        ))}
      </div>
    </>
  )
}

function Meta({
  label,
  title,
  code,
  children,
}: {
  label: string
  title?: string | undefined
  code?: boolean
  children: string
}) {
  return (
    <>
      <dt style={META_LABEL}>{label}</dt>
      <dd style={META_VALUE} title={title}>
        {code === true ? <code style={META_CODE}>{children}</code> : children}
      </dd>
    </>
  )
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <>
      <span style={METRIC_LABEL}>{label}</span>
      <span style={METRIC_VALUE}>{value}</span>
    </>
  )
}

interface ReadyBodyProps<S, D extends SessionDetailWire> {
  /** 详情帧：这里只消费 `pager` 那一格（翻页入口与分页失败面挂在它上面）；正文由上层拆成 `detail`。 */
  frame: DetailFrameView<S, D>
  detail: D
  reading: ReadingState
  setReading: (next: ReadingState) => void
  /** 整条会话的提问索引：用户块编号按它定（补入更早页后仍指同一句）。 */
  prompts?: readonly TrashDetailPromptWire[] | undefined
  t: Translate
}

/** 有内容：正文与工作步骤。两本账分开读：会话信息的计数是整条日志的，正文是分页取回的块
 *  （更早页由读者点「加载更早」，跳转走提问目录，ADR-0057）；切条目靠 `key={subjectId}` 重挂载分页状态。 */
function ReadyBodyInner<S, D extends SessionDetailWire>({
  frame,
  detail,
  reading,
  setReading,
  prompts,
  t,
}: ReadyBodyProps<S, D>) {
  const { loadingOlder, olderFailure } = frame.pager
  const { mode, openGroups, open } = reading
  /** 手动「加载更早」、简洁档自动连翻与 prepend 后的滚动锚点整块住在 hook 里。 */
  const { loadOlder } = useDetailFramePager(frame, detail, mode === 'compact')

  // memo 的语言探针：渲染时算好交给 MarkdownBody，切语言这一拍它跟着变（借哪句住 copy.ts 的 localeProbe）。
  const probe = localeProbe(t)
  const items = useMemo(() => threadItems(detail.blocks), [detail.blocks])
  /** 用户块 → 提问序号（01 / 02 …）：有整本提问索引时按索引定号（索引外的附件-only 块不编号，
   *  不拿补计数撞已索引的号）；索引缺席时退回按已加载用户块顺序编号。 */
  const turnOf = useMemo(() => {
    const map = new Map<string, number>()
    const list = prompts ?? []
    if (list.length === 0) {
      let next = 0
      for (const block of detail.blocks) {
        if (block.kind !== 'user') continue
        next += 1
        map.set(block.id, next)
      }
      return map
    }
    const byId = new Map(list.map((prompt, index) => [prompt.id, index + 1]))
    for (const block of detail.blocks) {
      if (block.kind !== 'user') continue
      const turn = byId.get(block.id)
      if (turn !== undefined) map.set(block.id, turn)
    }
    return map
  }, [prompts, detail.blocks])

  const toggleItem = (key: 'open' | 'openGroups', id: string): void => {
    const next = new Set(reading[key])
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setReading({ ...reading, [key]: next })
  }
  const toggle = (id: string) => toggleItem('open', id)

  /** 切进简洁档且当前页全是过程块时先自动前翻，不留白。 */
  const previousMode = useRef<ViewMode>(mode)
  useEffect(() => {
    const previous = previousMode.current
    if (previous === mode) return
    previousMode.current = mode
    if (mode === 'compact' && detail.blocks.length > 0 && !hasDialogue(detail.blocks) && detail.olderCursor !== null)
      loadOlder()
  }, [mode, detail, loadOlder])

  return (
    <>
      {detail.olderCursor !== null || olderFailure !== null ? (
        <div style={TOOLBAR}>
          {/* 分页只由读者点这里发起（ADR-0057）：滚到顶不替人取数；在飞禁用，失败原文落同一行状态格。 */}
          {detail.olderCursor === null ? null : (
            <Button variant="outline" size="sm" disabled={loadingOlder} onClick={loadOlder}>
              {loadingOlder ? t('detail.loadOlder.loading') : t('detail.loadOlder')}
            </Button>
          )}
          {olderFailure === null ? null : (
            <span role="status" style={{ ...META_LINE, minWidth: 0, wordBreak: 'break-word' }}>
              {olderFailure}
            </span>
          )}
        </div>
      ) : null}

      {detail.blocks.length === 0 ? (
        <div style={META_LINE}>{t('detail.noBody')}</div>
      ) : (
        <div className="sd-detail-thread" style={THREAD}>
          {mode === 'standard'
            ? items.map((item) =>
                item.kind === 'block' ? (
                  renderBlock(item.block, { open, toggle, probe, t, turn: turnOf.get(item.block.id) })
                ) : (
                  <div key={item.id} className="sd-process-group">
                    <button
                      type="button"
                      className="sd-process-toggle"
                      data-dsh-session-delete="session-process-head"
                      aria-expanded={openGroups.has(item.id)}
                      onClick={() => toggleItem('openGroups', item.id)}
                    >
                      <span className="sd-process-icon" aria-hidden="true">
                        <IconListOutlineRegular size={16} />
                      </span>
                      <span>{t('detail.process.header')}</span>
                      <span className="sd-process-count">{stepsText(item.blocks.length, t)}</span>
                      {openGroups.has(item.id) ? (
                        <IconChevronDownOutlineRegular size={14} />
                      ) : (
                        <IconChevronRightOutlineRegular size={14} />
                      )}
                    </button>
                    {openGroups.has(item.id)
                      ? item.blocks.map((block) => renderBlock(block, { open, toggle, probe, t }))
                      : null}
                  </div>
                ),
              )
            : detail.blocks
                .filter((block) => mode !== 'compact' || !isDisclosureBlock(block))
                .map((block) => renderBlock(block, { open, toggle, probe, t, turn: turnOf.get(block.id) }))}
          {/* 简洁档只画对话；当前页全是过程内容时按有无更早页改口，自动连翻在飞时不挂（按钮正停在「正在加载更早…」）。 */}
          {mode === 'compact' && detail.blocks.length > 0 && !hasDialogue(detail.blocks) && !loadingOlder ? (
            <div style={META_LINE}>
              {t(detail.olderCursor === null ? 'detail.compact.empty' : 'detail.compact.pageOnly')}
            </div>
          ) : null}
        </div>
      )}
    </>
  )
}

/** 「会话信息」弹层：把七行属性与计量从正文首屏收进来；右缘 sheet（标题 + 属性 + 计量）。 */
function SessionInfoModal({
  open,
  onClose,
  head,
  infoRows,
  detail,
  t,
}: {
  readonly open: boolean
  readonly onClose: () => void
  readonly head: { readonly displayName: string; readonly sizeText: string | null }
  readonly infoRows: readonly DetailInfoRow[]
  readonly detail: SessionDetailWire
  readonly t: Translate
}): ReactElement {
  const span = spanText(detail.createdAt, detail.lastActivity, t) ?? '—'
  const stats: readonly { readonly label: string; readonly value: string }[] = [
    ...(head.sizeText === null ? [] : [{ label: t('detail.field.size'), value: head.sizeText }]),
    { label: t('detail.field.span'), value: span },
    { label: t('detail.field.turns'), value: String(detail.turnCount) },
    { label: t('detail.field.userMessages'), value: String(detail.userMessageCount) },
    { label: t('detail.field.assistantMessages'), value: String(detail.assistantMessageCount) },
    { label: t('detail.field.toolCalls'), value: String(detail.toolCallCount) },
    { label: t('detail.field.injections'), value: String(detail.injectedCount) },
  ]
  return (
    <Modal open={open} onClose={onClose} title={t('detail.info')} closeLabel={t('common.close')}>
      <div className="sd-session-info-sheet">
        {head.displayName === '' ? null : <h2 className="sd-sheet-title">{head.displayName}</h2>}
        <dl className="sd-sheet-dl">
          {infoRows.map((row) => (
            <Meta key={row.label} label={row.label} title={row.title} code={row.code === true}>
              {row.value}
            </Meta>
          ))}
        </dl>
        <div className="sd-sheet-hr" />
        <div className="sd-sheet-stats">
          {stats.map((row) => (
            <Metric key={row.label} label={row.label} value={row.value} />
          ))}
        </div>
      </div>
    </Modal>
  )
}

const ReadyBody = memo(ReadyBodyInner) as typeof ReadyBodyInner
