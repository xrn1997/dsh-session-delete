/**
 * 维护段共用的失败提示块：原位显示原文并提供重试按钮。
 */
import type { ReactElement } from 'react'
import type { Translate } from '../../lib/copy.js'
import { CARD } from '../../ui/trash-view.js'
import { Button } from '../../ui/Button.js'
import { IconWarningOutlineRegular } from '../../ui/icons.js'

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
