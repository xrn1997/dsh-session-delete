/**
 * 回收站的**两张确认框**（从 `trash-panel.tsx` 拆出的 seam）。两张只共页脚壳（`widgets/confirm-dialog.tsx`，ADR-0052）：
 * 说"这一批去哪"。`busy` 期间取消与关闭都拦住：一次批量在飞时关掉框，用户会以为没动。
 * 孤儿会话清理框不在这里——它只服务设置页的维护卡，住 `settings/orphan-confirm.tsx`。
 */
import { ConfirmDialog } from '../widgets/confirm-dialog.js'
import { absoluteText, splitOn, type Translate } from '../core/copy.js'
import type { OneShotDeps, TrashEntryLike } from '../core/remote.js'
import {
  useWriteProgress,
  WriteProgressLine,
} from '../write/index.js'
import { fileSizeText } from '../ui/format.js'
import { ELLIPSIS } from '../ui/recipe.js'
import { CARD, CARD_LIST, projectLabel } from '../widgets/trash-view.js'
import type { PendingAction } from './use-trash-panel-controller.js'

/** 两种批量动作共用确认框壳：批量恢复把条目列成卡片（去向是每条各自的旧项目目录）；批量彻底删除
 *  只给条数——"不可恢复"那句警告才是要读的。 */
export function TrashConfirm({
  deps,
  pending,
  restoreEntries,
  busy,
  t,
  onCancel,
  onConfirmPurge,
  onConfirmRestore,
}: {
  deps: OneShotDeps
  pending: PendingAction
  restoreEntries: readonly TrashEntryLike[]
  busy: boolean
  t: Translate
  onCancel: () => void
  onConfirmPurge: () => void
  onConfirmRestore: (ids: readonly string[]) => void
}) {
  // 写身份认领（ADR-0069 决定 4）：k/N 只认这一趟在写的；清空用 pending 冻结的发起时行名单。
  // 冻结到的是空名单（空回收站上触发清空）时与「在场行没读到」同走不出进度行的那条守卫：
  // 按钮上的兜底忙碌文案接住，这是既定口径，不是漏接。
  const own = pending.kind === 'restore' ? { action: 'restore' as const, ids: pending.ids }
    : pending.kind === 'all' ? { action: 'empty' as const, ids: pending.ids }
    : pending.kind === 'entries' ? { action: 'purge' as const, ids: pending.ids }
    : { action: 'purge' as const, ids: [pending.entry.id] }
  const face = useWriteProgress(deps, own, busy)

  if (pending.kind === 'restore') {
    return (
      <ConfirmDialog
        title={t('trash.confirm.restore', { count: pending.ids.length })}
        closeLabel={t('common.close')}
        cancelLabel={t('common.cancel')}
        confirmLabel={t('trash.confirm.restoreNow')}
        busy={busy}
        busyLabel={t('progress.action.restore')}
        onCancel={onCancel}
        onConfirm={() => onConfirmRestore(pending.ids)}
      >
        {restoreEntries.length === 0 ? null : (
          <div style={CARD_LIST}>
            {restoreEntries.map((entry) => (
              <div key={entry.id} style={{ ...CARD, flexDirection: 'column', alignItems: 'stretch', gap: 2, padding: '9px 12px' }}>
                <div style={{ ...ELLIPSIS, fontSize: 13.5, lineHeight: '19px' }}>
                  {entry.title === '' ? t('common.untitled') : entry.title}
                </div>
                <div style={{ ...ELLIPSIS, fontSize: 12, lineHeight: '16px', color: 'var(--sd-label-tertiary)' }}>
                  {projectLabel(entry.projectDir, t)}
                </div>
                {/* 逐条说清去向：这一条的原工作区不存在，回去后会在「未分组」。 */}
                {entry.workspaceMissing === true ? (
                  <div style={{ fontSize: 12, lineHeight: '16px', color: 'var(--sd-label-tertiary)' }}>
                    {t('trash.row.workspaceGone')}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
        <p>{t('trash.confirm.restore.body')}</p>
        <WriteProgressLine face={face} t={t} />
      </ConfirmDialog>
    )
  }

  const title =
    pending.kind === 'all' ? t('trash.confirm.all')
    : pending.kind === 'entries' ? t('trash.confirm.bulk', { count: pending.ids.length })
    : t('trash.confirm.one')
  const strong = t('trash.confirm.body.strong')
  const body = splitOn(t('trash.confirm.body', { strong }), strong)
  return (
    <ConfirmDialog
      title={title}
      closeLabel={t('common.close')}
      cancelLabel={t('common.cancel')}
      confirmLabel={t('trash.confirm.purge')}
      busy={busy}
      busyLabel={pending.kind === 'all' ? t('progress.action.empty') : t('progress.action.purge')}
      onCancel={onCancel}
      onConfirm={onConfirmPurge}
      danger
    >
      {pending.kind === 'entry' ? (
        <div
          style={{
            ...CARD,
            flexDirection: 'column',
            alignItems: 'stretch',
            gap: 2,
            padding: '10px 12px',
            marginBlockEnd: 10,
          }}
        >
          <div style={{ ...ELLIPSIS, fontSize: 13.5, lineHeight: '19px' }}>
            {pending.entry.title === '' ? t('common.untitled') : pending.entry.title}
          </div>
          <div
            style={{ ...ELLIPSIS, fontSize: 12, lineHeight: '16px', color: 'var(--sd-label-tertiary)' }}
          >
            {t('trash.confirm.one.meta', {
              project: projectLabel(pending.entry.projectDir, t),
              at: absoluteText(pending.entry.deletedAt),
              // 「我即将失去多少」= 整组，读的是 Node 半算好的 `releaseBytes`（与头部合计同一个数）
              size: fileSizeText(pending.entry.releaseBytes),
            })}
          </div>
        </div>
      ) : null}
      <p>
        {body[0]}
        <b style={{ color: 'var(--dsw-alias-state-error-primary)' }}>{body[1]}</b>
        {body[2]}
      </p>
      <WriteProgressLine face={face} t={t} />
    </ConfirmDialog>
  )
}
