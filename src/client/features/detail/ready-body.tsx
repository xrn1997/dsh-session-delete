/** 详情正文块渲染（从 session-detail.tsx 拆出）：分页工具条、工作步骤分组、块渲染与提问序号。 */
import { memo, useEffect, useMemo, useRef } from 'react'
import { localeProbe, stepsText, type Translate } from '../../lib/copy.js'
import { META_LINE, THREAD, TOOLBAR } from './detail-style.js'
import { renderBlock, type ViewMode } from './block-render.js'
import { hasDialogue, isDisclosureBlock, threadItems } from './detail-blocks.js'
import {
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconListOutlineRegular,
} from '../../ui/icons.js'
import { Button } from '../../ui/Button.js'
import type { DetailFrameView } from './use-detail-frame.js'
import { useDetailPager } from './use-detail-pager.js'
import type { SessionDetailWire, TrashDetailPromptWire } from '../../../shared/wire.js'

/** 工作步骤的档位和展开项决定正文高度，返回父会话时须先还原它们，再恢复滚动位置。 */
export interface ReadingState {
  readonly subjectId: string
  readonly mode: ViewMode
  readonly openGroups: ReadonlySet<string>
  readonly open: ReadonlySet<string>
  /** 完全展开档（`verbose`）中被读者手动折叠的块：补入更早页时新块默认保持展开，不再掉回折叠。 */
  readonly closed: ReadonlySet<string>
}

export function initialReading(subjectId: string): ReadingState {
  return { subjectId, mode: 'standard', openGroups: new Set(), open: new Set(), closed: new Set() }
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
 *  （更早页由读者点「加载更早」，跳转走提问目录）；切条目靠 `key={subjectId}` 重挂载分页状态。 */
function ReadyBodyInner<S, D extends SessionDetailWire>({
  frame,
  detail,
  reading,
  setReading,
  prompts,
  t,
}: ReadyBodyProps<S, D>) {
  const { loadingOlder, olderFailure } = frame.pager
  const { mode, openGroups, open, closed } = reading
  /** 手动「加载更早」、简洁档自动连翻与 prepend 后的滚动锚点整块住在 hook 里。 */
  const { loadOlder } = useDetailPager({
    blocks: detail.blocks,
    olderCursor: detail.olderCursor,
    loadingOlder: frame.pager.loadingOlder,
    olderFailure: frame.pager.olderFailure,
    compact: mode === 'compact',
    onLoadOlder: frame.pager.onLoadOlder,
    scrollRef: frame.pager.scrollRef,
  })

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

  const toggleItem = (key: 'open' | 'openGroups' | 'closed', id: string): void => {
    const next = new Set(reading[key])
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setReading({ ...reading, [key]: next })
  }
  const effectiveOpen = useMemo(() => {
    if (mode !== 'verbose') return open
    const next = new Set<string>()
    for (const block of detail.blocks) {
      if (isDisclosureBlock(block) && !closed.has(block.id)) next.add(block.id)
    }
    return next
  }, [mode, open, closed, detail.blocks])
  const toggle = (id: string) => toggleItem(mode === 'verbose' ? 'closed' : 'open', id)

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
          {/* 分页只由读者点这里发起：滚到顶不替人取数；在飞禁用，失败原文落同一行状态格。 */}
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
                .map((block) =>
                  renderBlock(block, { open: effectiveOpen, toggle, probe, t, turn: turnOf.get(block.id) }),
                )}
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

export const ReadyBody = memo(ReadyBodyInner) as typeof ReadyBodyInner
