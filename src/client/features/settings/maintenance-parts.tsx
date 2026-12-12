/**
 * 维护段共用块：失败提示、结果横幅与底部操作条。
 * 维护项只提供文案与子节点，外壳、图标尺寸与间距住这里，改一次各处同步。
 */
import type { ReactElement, ReactNode } from 'react'
import type { Translate } from '../../lib/copy.js'
import { TABULAR_NUMS } from '../../ui/recipe.js'
import { BULK_DANGER, CARD } from '../../ui/trash-view.js'
import { Button } from '../../ui/Button.js'
import { IconWarningOutlineRegular } from '../../ui/icons.js'

/** 维护项的结果横幅：警示图标 + 两行说明，可选一个行内动作。 */
export function MaintenanceBanner({
  slot,
  action,
  children,
}: {
  slot?: string
  action?: ReactNode
  children: ReactNode
}): ReactElement {
  return (
    <div data-dsh-session-delete={slot} style={{ ...CARD, alignItems: 'flex-start', gap: 12 }}>
      <span
        style={{ display: 'inline-flex', flex: 'none', paddingTop: 2, color: 'var(--dsw-alias-state-warn-primary)' }}
        aria-hidden="true"
      >
        <IconWarningOutlineRegular size={16} />
      </span>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 }}>{children}</div>
      {action}
    </div>
  )
}

/** 维护项的底部操作条：左侧汇总、右侧唯一动作。 */
export function MaintenanceActionBar({
  summary,
  label,
  busy,
  onClick,
}: {
  summary: string
  label: string
  busy: boolean
  onClick: () => void
}): ReactElement {
  return (
    <div data-dsh-session-delete="maintenance-actionbar" className="sd-maint-actionbar">
      <span
        style={{
          flex: '1 1 auto',
          minWidth: 0,
          fontSize: 12.5,
          lineHeight: '18px',
          color: 'var(--dsw-alias-label-secondary)',
          ...TABULAR_NUMS,
        }}
      >
        {summary}
      </span>
      <Button variant="primary" size="sm" style={BULK_DANGER} disabled={busy} onClick={onClick}>
        {label}
      </Button>
    </div>
  )
}

export function MaintenanceFailure({
  slot,
  message,
  busy,
  t,
  gapBelow = false,
  onRetry,
}: {
  slot?: string
  message: string
  busy: boolean
  t: Translate
  gapBelow?: boolean
  onRetry: () => void
}): ReactElement {
  return (
    <div
      data-dsh-session-delete={slot}
      role="status"
      style={{
        ...CARD,
        alignItems: 'flex-start',
        gap: 10,
        padding: '10px 12px',
        ...(gapBelow ? { marginBottom: 10 } : {}),
      }}
    >
      <span
        style={{ display: 'inline-flex', flex: 'none', color: 'var(--dsw-alias-state-error-primary)' }}
        aria-hidden="true"
      >
        <IconWarningOutlineRegular size={15} />
      </span>
      <span
        style={{
          flex: '1 1 auto',
          minWidth: 0,
          wordBreak: 'break-word',
          fontSize: 12,
          lineHeight: '17px',
          color: 'var(--dsw-alias-state-error-primary)',
        }}
      >
        {message}
      </span>
      <Button variant="outline" size="sm" style={{ flex: 'none' }} disabled={busy} onClick={onRetry}>
        {t('common.retry')}
      </Button>
    </div>
  )
}
