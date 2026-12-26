/** 「会话信息」弹层（从 session-detail.tsx 拆出）：属性表与计量读数。 */
import type { ReactElement } from 'react'
import { spanText, timeText } from './detail-text.js'
import { META_CODE, META_LABEL, META_ROW, META_VALUE, METRIC_LABEL, METRIC_VALUE } from './detail-style.js'
import { CopyAction } from './copy-action.js'
import { Modal } from '../../ui/Modal.js'
import type { Translate } from '../../lib/copy.js'
import type { SessionDetailWire } from '../../../shared/wire.js'

/** 信息表的一行：标签 + 值（`title` 只在原文值得展开时给，不给就没有悬停提示；`code` 走等宽样式；
 *  `copyable` 的行在值尾挂一颗按字段命名的复制钮，复制完整值）。 */
export interface DetailInfoRow {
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
    { label: t('detail.field.sessionId'), value: sessionId, title: sessionId, code: true, copyable: true },
  ]
}

function Meta({
  label,
  title,
  code,
  copyable,
  t,
  children,
}: {
  label: string
  title?: string | undefined
  code?: boolean
  copyable?: boolean
  t: Translate
  children: string
}) {
  return (
    <>
      <dt style={META_LABEL}>{label}</dt>
      <dd style={META_ROW}>
        <span style={META_VALUE} title={title}>
          {code === true ? <code style={META_CODE}>{children}</code> : children}
        </span>
        {copyable === true && children !== '' ? (
          <CopyAction text={children} label={t('detail.copy.field', { field: label })} t={t} />
        ) : null}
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

/** 「会话信息」弹层：把七行属性与计量从正文首屏收进来；右缘 sheet（标题 + 属性 + 计量）。 */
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
            <Meta
              key={row.label}
              label={row.label}
              title={row.title}
              code={row.code === true}
              copyable={row.copyable === true}
              t={t}
            >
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
