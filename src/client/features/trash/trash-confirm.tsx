/**
 * 回收站的**两张确认框**（从 `trash-panel.tsx` 拆出的 seam）。两张只共页脚壳（`ui/confirm-dialog.tsx`，ADR-0052）：
 * 说"这一批去哪"。`busy` 期间取消与关闭都拦住：一次批量在飞时关掉框，用户会以为没动。
 * 孤儿会话清理框不在这里——它只服务面板的「孤儿会话」档，住 `settings/orphan-confirm.tsx`。
 */
import { useEffect, useState } from 'react'
import { assertNever } from '../../../shared/assert-never.js'
import { ConfirmDialog } from '../../ui/confirm-dialog.js'
import { absoluteText, splitOn, type Translate } from '../../lib/copy.js'
import type { OneShotDeps, SessionDeleteRemote, TrashEntryLike } from '../../api/remote.js'
import { useWriteProgress, WriteProgressLine } from '../write/index.js'
import { fileSizeText } from '../../lib/format.js'
import { ELLIPSIS } from '../../ui/recipe.js'
import { CARD, CARD_LIST, projectLabel } from '../../ui/trash-view.js'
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
  deps: OneShotDeps & Pick<SessionDeleteRemote, 'releasePreview'>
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
  const own = (() => {
    switch (pending.kind) {
      case 'restore':
        return { action: 'restore' as const, ids: pending.ids }
      case 'all':
        return { action: 'empty' as const, ids: pending.ids }
      case 'entries':
        return { action: 'purge' as const, ids: pending.ids }
      case 'entry':
        return { action: 'purge' as const, ids: [pending.entry.id] }
      default:
        return assertNever(pending, 'PendingAction')
    }
  })()
  const face = useWriteProgress(deps, own, busy)

  // 确认框打开那一刻现测「本次将释放」（ADR-0094）：列表行只有移入时的清册合计，实测归这里。
  // 三态：measuring → ok / unknown；失败不阻断删除，关闭 / 取消即 abort。
  const entryId = pending.kind === 'entry' ? pending.entry.id : undefined
  const [release, setRelease] = useState<
    { readonly kind: 'measuring' } | { readonly kind: 'ok'; readonly bytes: number } | { readonly kind: 'unknown' }
  >({ kind: entryId === undefined ? 'unknown' : 'measuring' })
  useEffect(() => {
    if (entryId === undefined) return
    const controller = new AbortController()
    let alive = true
    setRelease({ kind: 'measuring' })
    deps.releasePreview([entryId], controller.signal).then(
      (outcome) => {
        if (!alive) return
        const groups = outcome.ok ? outcome.value.groups : []
        // 服务端把子会话 id 映射到组根并回组根 id：单条命中就认它，不因 id 写法不同显示「无法测量」。
        const group =
          groups.find((candidate) => candidate.id === entryId) ?? (groups.length === 1 ? groups[0] : undefined)
        setRelease(group === undefined ? { kind: 'unknown' } : { kind: 'ok', bytes: group.bytes })
      },
      () => {
        if (alive) setRelease({ kind: 'unknown' })
      },
    )
    return () => {
      alive = false
      controller.abort()
    }
  }, [deps, entryId])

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
              <div
                key={entry.id}
                style={{ ...CARD, flexDirection: 'column', alignItems: 'stretch', gap: 2, padding: '9px 12px' }}
              >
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
    pending.kind === 'all'
      ? t('trash.confirm.all')
      : pending.kind === 'entries'
        ? t('trash.confirm.bulk', { count: pending.ids.length })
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
          <div style={{ ...ELLIPSIS, fontSize: 12, lineHeight: '16px', color: 'var(--sd-label-tertiary)' }}>
            {t('trash.confirm.one.meta', {
              project: projectLabel(pending.entry.projectDir, t),
              at: absoluteText(pending.entry.deletedAt),
              // 「我即将失去多少」= 整组；确认时现测（ADR-0094），测不到只说「无法测量」，删除照走。
              size: (() => {
                switch (release.kind) {
                  case 'ok':
                    return fileSizeText(release.bytes)
                  case 'measuring':
                    return t('trash.confirm.one.measuring')
                  case 'unknown':
                    return t('trash.confirm.one.unmeasurable')
                  default:
                    return assertNever(release, 'ReleasePreviewState')
                }
              })(),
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
