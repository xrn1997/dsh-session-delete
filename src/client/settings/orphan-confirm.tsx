/**
 * 无主子会话的清理确认框（从 `trash-confirm.tsx` 拆出来）：载荷是刚扫出来的那份报告，界面不重算。
 *
 * 归设置页的维护卡：它只服务「干净清理」那一段，与回收站的两张确认框不同——`TrashConfirm` 说
 * 「这一批去哪」，这里说的是「没有去处」。页脚壳与进度行仍共用（`widgets/confirm-dialog.tsx`、
 * `write/write-progress.tsx`）。
 */
import { ConfirmDialog } from '../widgets/confirm-dialog.js'
import { CARD, CARD_LIST, projectLabel } from '../widgets/trash-view.js'
import { fileSizeText } from '../ui/format.js'
import { ELLIPSIS } from '../ui/recipe.js'
import type { OrphanReportWire } from '../../shared/wire.js'
import type { OneShotDeps } from '../core/remote.js'
import type { Translate } from '../core/copy.js'
import {
  useWriteProgress,
  WriteProgressLine,
} from '../write/index.js'

/** 无主子会话的清理确认框。载荷是刚扫出来的那份报告，界面不重算。 */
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
      {report.groups.length === 0 ? null : (
        <div style={CARD_LIST}>
          {report.groups.map((group) => {
            const text = t('trash.orphans.group', {
              project: projectLabel(group.projectDir, t),
              count: group.sessions,
              size: fileSizeText(group.bytes),
            })
            return (
              <div
                key={group.projectDir}
                title={text}
                style={{ ...CARD, padding: '9px 12px', fontSize: 13, lineHeight: '19px' }}
              >
                <span style={{ ...ELLIPSIS, minWidth: 0, flex: '1 1 auto' }}>{text}</span>
              </div>
            )
          })}
        </div>
      )}
      <p>{t('trash.orphans.body')}</p>
      <p style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
        {t('trash.orphans.cacheNote')}
      </p>
      <WriteProgressLine face={face} t={t} />
    </ConfirmDialog>
  )
}
