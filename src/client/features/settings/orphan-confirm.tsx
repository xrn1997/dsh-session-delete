/**
 * 无主子会话的紧凑最终确认框（按项目分组清单已内联展示在右区工作台里，框内只留摘要说明与实时写入进度）。
 */
import { ConfirmDialog } from '../../ui/confirm-dialog.js'
import type { OrphanReportWire } from '../../../shared/wire.js'
import type { OneShotDeps } from '../../api/remote.js'
import type { Translate } from '../../lib/copy.js'
import { useWriteProgress, WriteProgressLine } from '../write/index.js'

/** 无主子会话的清理确认框。 */
export function OrphanConfirm({
  deps,
  report,
  busy,
  t,
  onCancel,
  onConfirm,
}: {
  deps: OneShotDeps
  report: OrphanReportWire
  busy: boolean
  t: Translate
  onCancel: () => void
  onConfirm: () => void
}) {
  // 进度认领按根 id（`orphan-clean` 的记录就是这些根）：k/N 是这一趟在清的。
  const face = useWriteProgress(deps, { action: 'orphan-clean', ids: report.roots }, busy)
  return (
    <ConfirmDialog
      title={t('trash.orphans.confirm', { count: report.totalSessions })}
      closeLabel={t('common.close')}
      cancelLabel={t('common.cancel')}
      confirmLabel={t('trash.orphans.clean')}
      busy={busy}
      busyLabel={t('progress.action.orphanClean')}
      onCancel={onCancel}
      onConfirm={onConfirm}
      danger
    >
      <p>{t('trash.orphans.body')}</p>
      <p style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
        {t('trash.confirm.scope')} {t('trash.orphans.cacheNote')}
      </p>
      <WriteProgressLine face={face} t={t} />
    </ConfirmDialog>
  )
}
