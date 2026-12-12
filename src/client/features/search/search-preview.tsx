/**
 * 命中预览（右栏）：以命中为中心的三格窗口 + 命中导航 + 动作。
 *
 * 三条口径：
 * ① **只画窗口，不画整本**：命中消息是开窗文本（Node 半以命中为中心切好），邻句是截断文本。这里不做二次裁剪——
 *    裁剪口径住在 `src/server/services/trash/search-text.ts` 一处，界面照画。
 * ② **动作按组根**：恢复 / 彻底删除作用于**整组**（与清单行一致，见 `src/server/services/trash/groups.ts` 的 `groupOf`），
 *    所以页头说明这条命中属于哪个会话；命中在子会话时另起一行说明「正文取自子会话日志」。
 * ③ **危险档不用实心红**：整页唯一那块实心红留给页脚的不可恢复动作，
 *    这里的「彻底删除…」是安静的红（`QUIET_DANGER`），与行内动作同一档。
 */
import type { CSSProperties, ReactElement, ReactNode } from 'react'
import { Button } from '../../ui/Button.js'
import { ELLIPSIS, QUIET_DANGER, TABULAR_NUMS } from '../../ui/recipe.js'
import { IconRestoreOutlineRegular } from '../../ui/icons.js'
import { highlight } from './search-text.js'
import { agoText } from '../../lib/copy.js'
import type { SearchPreviewMessageWire, SearchPreviewWire } from '../../../shared/wire.js'
import type { Translate } from '../../lib/copy.js'

const HEADER: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 3,
  paddingBottom: 10,
  borderBottom: '0.5px solid var(--dsw-alias-border-l2)',
}

const TITLE: CSSProperties = { ...ELLIPSIS, fontSize: 16, lineHeight: '22px', fontWeight: 600 }

const META: CSSProperties = {
  ...ELLIPSIS,
  fontSize: 12,
  lineHeight: '17px',
  color: 'var(--sd-label-tertiary)',
}

const NAV: CSSProperties = { display: 'flex', alignItems: 'center', gap: 6, padding: '10px 0 4px' }

const POSITION: CSSProperties = {
  ...TABULAR_NUMS,
  marginLeft: 'auto',
  fontSize: 11,
  lineHeight: '16px',
  color: 'var(--sd-label-tertiary)',
}

const MESSAGE: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 0' }

const ROLE: CSSProperties = { ...TABULAR_NUMS, fontSize: 11, lineHeight: '16px', color: 'var(--sd-label-tertiary)' }

const BODY: CSSProperties = { fontSize: 13.5, lineHeight: '21px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }

const HIT_BODY: CSSProperties = {
  ...BODY,
  padding: '8px 10px',
  borderRadius: 'var(--sd-radius-md)',
  background: 'var(--sd-button-ghost-active-fill)',
}

const ACTIONS: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, paddingTop: 12 }

function roleLabel(role: SearchPreviewMessageWire['role'], t: Translate): string {
  return role === 'user' ? t('search.preview.roleUser') : t('search.preview.roleAssistant')
}

export interface SearchPreviewProps {
  readonly preview: SearchPreviewWire
  /** 组根显示名（面板清单给的）。 */
  readonly groupTitle: string
  /** 命中来自子会话（同组）：头部已经画了组根名，这里只说明"正文取自子会话日志"。 */
  readonly fromChild: boolean
  /** **整条会话**内的命中序号（0 起）与总数（不是搜索结果页已加载的那几条）。 */
  readonly hitIndex: number
  readonly hitCount: number
  /** 由服务端给的相邻命中是否存在：导航是会话域事实，不拿「本页加载了几条」冒充到底。 */
  readonly canPrev: boolean
  readonly canNext: boolean
  readonly onPrev: () => void
  readonly onNext: () => void
  readonly onOpenDetail: () => void
  readonly onRestore: () => void
  readonly onPurge: () => void
  /** 两颗动作的文案由调用方给：回收站档是恢复 / 彻底删除，归档档是解除归档 / 移入回收站。 */
  readonly restoreLabel: string
  /** 主动作图标：缺省是回收站的「恢复」箭头；归档档换官方 `unarchive-outline`（与行内解除归档同一枚）。 */
  readonly restoreIcon?: ReactNode
  readonly purgeLabel: string
  /** 危险档：只有**不可恢复**的动作才染红（回收站的彻底删除）；归档的移入回收站可恢复，不染。 */
  readonly purgeDanger: boolean
  readonly busy: boolean
  /** 这颗动作的失败原文（检索态替换了清单行这一落点：预览自己得像行一样把原文摆出来）。 */
  readonly failure?: string | null
  /** 窄档下面板只剩这一页：给一颗「返回清单」（宽档没有这个入口）。 */
  readonly onBack?: (() => void) | undefined
  readonly t: Translate
}

export function SearchPreview({
  preview,
  groupTitle,
  fromChild,
  hitIndex,
  hitCount,
  canPrev,
  canNext,
  onPrev,
  onNext,
  onOpenDetail,
  onRestore,
  onPurge,
  restoreLabel,
  restoreIcon,
  purgeLabel,
  purgeDanger,
  busy,
  failure,
  onBack,
  t,
}: SearchPreviewProps): ReactElement {
  const now = Date.now()
  return (
    <div data-dsh-session-delete="search-preview" style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
      {onBack === undefined ? null : (
        <div style={{ paddingBottom: 6 }}>
          <Button variant="ghost" size="sm" onClick={onBack}>
            {t('detail.back')}
          </Button>
        </div>
      )}
      <div style={HEADER}>
        <span style={TITLE}>{groupTitle}</span>
        {fromChild ? (
          <span style={META} data-dsh-session-delete="search-preview-child">
            {t('search.preview.fromChild')}
          </span>
        ) : null}
      </div>

      <div style={NAV}>
        <Button variant="ghost" size="sm" disabled={busy || !canPrev} onClick={onPrev}>
          {t('search.preview.prev')}
        </Button>
        <Button variant="ghost" size="sm" disabled={busy || !canNext} onClick={onNext}>
          {t('search.preview.next')}
        </Button>
        <span style={POSITION}>{t('search.preview.position', { index: hitIndex + 1, count: hitCount })}</span>
      </div>

      {preview.messages.map((message) => (
        <div
          key={message.messageIndex}
          style={MESSAGE}
          data-dsh-session-delete={message.isHit ? 'search-preview-hit' : 'search-preview-neighbor'}
        >
          <span style={ROLE}>
            {roleLabel(message.role, t)}
            {' · '}
            {agoText(message.time, now, t)}
            {message.truncated ? ` · ${t('search.preview.truncated')}` : ''}
          </span>
          <span style={message.isHit ? HIT_BODY : BODY}>{highlight(message.text, message.ranges)}</span>
        </div>
      ))}

      {failure === undefined || failure === null ? null : (
        <p
          role="status"
          data-dsh-session-delete="search-preview-failure"
          style={{ margin: 0, fontSize: 12, lineHeight: '17px', color: 'var(--dsw-alias-state-error-primary)' }}
        >
          {failure}
        </p>
      )}

      <div style={ACTIONS}>
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={onRestore}
          icon={restoreIcon ?? <IconRestoreOutlineRegular size={13} />}
        >
          {restoreLabel}
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={onOpenDetail}>
          {t('search.preview.openDetail')}
        </Button>
        <span style={{ marginLeft: 'auto' }}>
          <Button
            variant="ghost"
            size="sm"
            {...(purgeDanger ? { style: QUIET_DANGER } : {})}
            disabled={busy}
            onClick={onPurge}
          >
            {purgeLabel}
          </Button>
        </span>
      </div>
    </div>
  )
}
