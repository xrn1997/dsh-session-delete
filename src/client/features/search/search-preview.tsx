/**
 * 命中预览（右栏）：以命中为中心的三格窗口 + 命中导航。
 *
 * 只读服务端返回的命中窗口。组级操作与普通详情共用面板的动作栏。
 */
import type { ReactElement } from 'react'
import { Button } from '../../ui/Button.js'
import { IconSearchOutlineRegular, IconSparkOutlineRegular } from '../../ui/icons.js'
import { highlight } from './search-text.js'
import { agoText } from '../../lib/copy.js'
import type { SearchPreviewMessageWire, SearchPreviewWire } from '../../../shared/wire.js'
import type { Translate } from '../../lib/copy.js'

function roleLabel(role: SearchPreviewMessageWire['role'], t: Translate): string {
  return role === 'user' ? t('search.preview.roleUser') : t('search.preview.roleAssistant')
}

export interface SearchPreviewProps {
  readonly preview: SearchPreviewWire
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
  readonly busy: boolean
  readonly t: Translate
}

export function SearchPreview({
  preview,
  fromChild,
  hitIndex,
  hitCount,
  canPrev,
  canNext,
  onPrev,
  onNext,
  busy,
  t,
}: SearchPreviewProps): ReactElement {
  const now = Date.now()
  return (
    <div data-dsh-session-delete="search-preview">
      {fromChild ? (
        <div className="sd-search-meta" data-dsh-session-delete="search-preview-child">
          {t('search.preview.fromChild')}
        </div>
      ) : null}

      <div className="sd-search-nav">
        <span className="sd-search-position">
          <IconSearchOutlineRegular size={15} />
          {t('search.preview.position', { index: hitIndex + 1, count: hitCount })}
        </span>
        <div className="sd-search-pager">
          <Button variant="ghost" size="sm" disabled={busy || !canPrev} onClick={onPrev}>
            {t('search.preview.prev')}
          </Button>
          <Button variant="ghost" size="sm" disabled={busy || !canNext} onClick={onNext}>
            {t('search.preview.next')}
          </Button>
        </div>
      </div>

      {preview.messages.map((message) => (
        <div
          key={message.messageIndex}
          className="sd-search-message"
          data-dsh-session-delete={message.isHit ? 'search-preview-hit' : 'search-preview-neighbor'}
        >
          <div className="sd-search-meta">
            <span className="sd-search-role">
              {message.role === 'assistant' ? <IconSparkOutlineRegular size={15} /> : null}
              {roleLabel(message.role, t)}
            </span>
            {agoText(message.time, now, t)}
            {message.truncated ? ` · ${t('search.preview.truncated')}` : ''}
          </div>
          <div className="sd-search-body" data-role={message.role}>
            {highlight(message.text, message.ranges)}
          </div>
        </div>
      ))}
    </div>
  )
}
