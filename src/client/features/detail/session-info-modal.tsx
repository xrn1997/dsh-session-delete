/** 「会话信息」弹层：整条日志的读数和当前会话的属性。 */
import type { ReactElement } from 'react'
import { spanText, timeText } from './detail-text.js'
import { CopyAction } from './copy-action.js'
import { Modal } from '../../ui/Modal.js'
import {
  IconClockOutlineRegular,
  IconConversationOutlineRegular,
  IconDriveOutlineRegular,
  IconFeedbackOutlineRegular,
  IconFileOutlineRegular,
  IconSparkOutlineRegular,
  IconToolsOutlineRegular,
} from '../../ui/icons.js'
import { formatNumber } from '../../lib/format.js'
import type { Translate } from '../../lib/copy.js'
import type { SessionDetailWire } from '../../../shared/wire.js'

/** 默认归入基本信息。标识与存储字段由各详情指定，不依赖翻译后的标签与行序。 */
export interface DetailInfoRow {
  readonly group?: 'basic' | 'storage'
  readonly label: string
  readonly value: string
  readonly title?: string
  readonly code?: boolean
  readonly copyable?: boolean
}

/** 会话日志本身提供的字段。存储位置与操作状态由各自的详情补充。 */
export function sessionInfoRows(sessionId: string, detail: SessionDetailWire, t: Translate): DetailInfoRow[] {
  const project = detail.cwd || t('trash.project.unknown')
  const models = detail.models.join(', ') || '—'
  return [
    { label: t('detail.field.project'), value: project, title: project, copyable: detail.cwd !== '' },
    { label: t('detail.field.models'), value: models, title: models, copyable: detail.models.length > 0 },
    { label: t('detail.field.created'), value: timeText(detail.createdAt) },
    { label: t('detail.field.lastActivity'), value: timeText(detail.lastActivity) },
    {
      group: 'storage',
      label: t('detail.field.sessionId'),
      value: sessionId,
      title: sessionId,
      code: true,
      copyable: true,
    },
  ]
}

function InfoGroup({ title, rows, t }: { title: string; rows: readonly DetailInfoRow[]; t: Translate }) {
  if (!rows.length) return null
  return (
    <section className="sd-info-section">
      <h3>{title}</h3>
      <dl className="sd-info-fields">
        {rows.map((row) => (
          <div key={row.label} className={row.code ? 'sd-info-code' : undefined}>
            <dt>{row.label}</dt>
            <dd>
              {row.code ? <code title={row.title}>{row.value}</code> : <span title={row.title}>{row.value}</span>}
              {row.copyable && row.value !== '' ? (
                <CopyAction text={row.value} label={t('detail.copy.field', { field: row.label })} t={t} />
              ) : null}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

function ConversationStats({ detail, t }: { detail: SessionDetailWire; t: Translate }) {
  const counts = [
    { label: t('detail.field.userMessages'), count: detail.userMessageCount, icon: IconFeedbackOutlineRegular },
    { label: t('detail.field.assistantMessages'), count: detail.assistantMessageCount, icon: IconSparkOutlineRegular },
    { label: t('detail.field.toolCalls'), count: detail.toolCallCount, icon: IconToolsOutlineRegular },
    { label: t('detail.field.injections'), count: detail.injectedCount, icon: IconFileOutlineRegular },
  ]
  // 四类计数不是同一个总量的分项。横条按最大值比较，全部为零时留空轨。
  const max = Math.max(1, ...counts.map(({ count }) => count))
  return (
    <section className="sd-info-section">
      <h3>{t('detail.info.stats')}</h3>
      <ul className="sd-info-chart">
        {counts.map(({ label, count, icon: Icon }) => (
          <li key={label}>
            <span>
              <Icon />
              {label}
            </span>
            <span className="sd-info-track" aria-hidden="true">
              <span style={{ inlineSize: `${(count / max) * 100}%` }} />
            </span>
            <strong>{formatNumber(count)}</strong>
          </li>
        ))}
      </ul>
    </section>
  )
}

export function SessionInfoModal({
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
  return (
    <Modal open={open} onClose={onClose} title={t('detail.info')} closeLabel={t('common.close')}>
      <div className="sd-session-info-sheet">
        {head.displayName === '' ? null : <h2>{head.displayName}</h2>}
        <ul className="sd-info-summary">
          <li>
            <span>
              <IconConversationOutlineRegular />
              {t('detail.field.turns')}
            </span>
            <strong>{formatNumber(detail.turnCount)}</strong>
          </li>
          <li>
            <span>
              <IconClockOutlineRegular />
              {t('detail.field.span')}
            </span>
            <strong>{span}</strong>
          </li>
          {head.sizeText !== null && (
            <li>
              <span>
                <IconDriveOutlineRegular />
                {t('detail.field.size')}
              </span>
              <strong>{head.sizeText}</strong>
            </li>
          )}
        </ul>
        <ConversationStats detail={detail} t={t} />
        <InfoGroup title={t('detail.info.basic')} rows={infoRows.filter((row) => row.group !== 'storage')} t={t} />
        <InfoGroup title={t('detail.info.storage')} rows={infoRows.filter((row) => row.group === 'storage')} t={t} />
      </div>
    </Modal>
  )
}
