/** 确认范围在开框时固定。单组的实测字节仅在组版本一致时展示。 */
import { useClientScene } from '../../scene.js'
import { useEffect, useMemo, useState } from 'react'
import { assertNever } from '../../../shared/assert-never.js'
import { ConfirmDialog } from '../../ui/confirm-dialog.js'
import { absoluteText, splitOn, type Translate } from '../../lib/copy.js'
import { applyFitsRequest, type OneShotDeps, type SessionDeleteRemote, type TrashEntryLike } from '../../api/remote.js'
import { useWriteProgress, WriteProgressLine } from '../write/index.js'
import { fileSizeText } from '../../lib/format.js'
import { CARD, CARD_LIST, projectLabel } from '../../ui/trash-view.js'
import type { PendingAction } from './use-trash-panel-controller.js'

/** 导入预览和最终确认展示相同的标题、项目和随行范围。 */
export function TrashEntryCards({
  entries,
  restore = false,
  releaseSize,
  t,
}: {
  entries: readonly TrashEntryLike[]
  restore?: boolean
  releaseSize?: string | undefined
  t: Translate
}) {
  if (!entries.length) return null
  return (
    <div style={CARD_LIST}>
      {entries.map((entry) => (
        <div
          key={entry.id}
          style={{ ...CARD, flexDirection: 'column', alignItems: 'stretch', gap: 2, padding: '9px 12px' }}
          className="sd-selection-row"
        >
          <bdi>{entry.title || t('common.untitled')}</bdi>
          <small>
            {releaseSize === undefined
              ? `${projectLabel(entry.projectDir, t)} · ${absoluteText(entry.deletedAt)}`
              : t('trash.confirm.one.meta', {
                  project: projectLabel(entry.projectDir, t),
                  at: absoluteText(entry.deletedAt),
                  size: releaseSize,
                })}
            {entry.subagentCount ? ' · ' + t('trash.row.subagents', { n: entry.subagentCount }) : ''}
            {!restore && entry.strandedSubagents
              ? ' · ' + t('trash.row.strandedSubagents', { n: entry.strandedSubagents })
              : ''}
          </small>
          {restore && entry.workspaceMissing === true ? <small>{t('trash.row.workspaceGone')}</small> : null}
        </div>
      ))}
    </div>
  )
}

/** 清单码须整批复核。多组带盘上后代时可能共用目录，拆开会让前一批使后一批的确认失效。 */
function needsSmallerSelection(pending: PendingAction) {
  if (pending.kind === 'all' || pending.kind === 'entry') return false
  const { entries, selectionCode } = pending
  const selection = selectionCode ? { selectionCode } : undefined
  const ids = entries.map((entry) => entry.id)
  if (pending.kind === 'restore') return !applyFitsRequest('restore', ids, selection)
  if (!selection && entries.filter((entry) => entry.strandedSubagents).length < 2) return false
  const purgeRevisions = entries.map((entry) => entry.purgeRevision)
  return (
    !purgeRevisions.every((revision) => revision !== null) ||
    !applyFitsRequest('purge', ids, { ...selection, purgeRevisions })
  )
}

/** 批量确认展示完整勾选名单，包括当前检索词未命中的条目。 */
export function TrashConfirm({
  deps,
  pending,
  busy,
  t,
  onCancel,
  onConfirm,
}: {
  deps: OneShotDeps & Pick<SessionDeleteRemote, 'releasePreview'>
  pending: PendingAction
  busy: boolean
  t: Translate
  onCancel: () => void
  onConfirm: () => void
}) {
  const ids = pending.entries.map((entry) => entry.id)
  const action = pending.kind === 'restore' ? 'restore' : pending.kind === 'all' ? 'empty' : 'purge'
  const face = useWriteProgress(deps, { action, ids }, busy)
  const scene = useClientScene()
  const entry = pending.kind === 'entry' ? pending.entries[0] : undefined
  const [release, setRelease] = useState<
    | { readonly kind: 'measuring' }
    | { readonly kind: 'ok'; readonly bytes: number }
    | { readonly kind: 'unknown' | 'changed' }
  >({ kind: entry === undefined ? 'unknown' : 'measuring' })
  useEffect(() => {
    if (!entry || busy) return
    const controller = new AbortController()
    let alive = true
    setRelease({ kind: 'measuring' })
    deps.releasePreview([entry.id], controller.signal).then(
      (outcome) => {
        if (!alive) return
        if (!outcome.ok) {
          setRelease({ kind: 'unknown' })
          return
        }
        const group = outcome.value.groups.find((row) => row.id === entry.id)
        if (!group || group.purgeRevision !== entry.purgeRevision) {
          setRelease({ kind: 'changed' })
          scene.trashRevisions.invalidate()
          return
        }
        setRelease({ kind: 'ok', bytes: group.bytes })
      },
      () => {
        if (alive) setRelease({ kind: 'unknown' })
      },
    )
    return () => {
      alive = false
      controller.abort()
    }
  }, [deps, entry, scene, busy])

  const tooLarge = useMemo(() => needsSmallerSelection(pending), [pending])
  const sizeWarning = tooLarge ? <p role="alert">{t('trash.selectionTooLarge')}</p> : null
  const count = pending.entries.length
  if (pending.kind === 'restore') {
    return (
      <ConfirmDialog
        title={t('trash.confirm.restore', { count })}
        closeLabel={t('common.close')}
        cancelLabel={t('common.cancel')}
        confirmLabel={t('trash.confirm.restoreNow')}
        confirmDisabled={tooLarge}
        busy={busy}
        busyLabel={t('progress.action.restore')}
        onCancel={onCancel}
        onConfirm={onConfirm}
      >
        {sizeWarning}
        <TrashEntryCards entries={pending.entries} restore t={t} />
        <p>{t('trash.confirm.restore.body')}</p>
        <WriteProgressLine face={face} t={t} />
      </ConfirmDialog>
    )
  }

  const hasChildren = pending.entries.some((row) => row.subagentCount || row.strandedSubagents)
  const title =
    pending.kind === 'all'
      ? t('trash.confirm.all')
      : hasChildren
        ? t('trash.confirm.groups')
        : pending.kind === 'entries'
          ? t('trash.confirm.bulk', { count })
          : t('trash.confirm.one')
  const releaseSize = () => {
    if (pending.kind !== 'entry') return undefined
    switch (release.kind) {
      case 'ok':
        return fileSizeText(release.bytes)
      case 'measuring':
        return t('trash.confirm.one.measuring')
      case 'changed':
        return t('failure.purge-changed')
      case 'unknown':
        return t('trash.confirm.one.unmeasurable')
      default:
        return assertNever(release, 'ReleasePreviewState')
    }
  }
  const strong = t('trash.confirm.body.strong')
  const body = splitOn(t('trash.confirm.body', { strong }), strong)
  return (
    <ConfirmDialog
      title={title}
      closeLabel={t('common.close')}
      cancelLabel={t('common.cancel')}
      confirmLabel={t('trash.confirm.purge')}
      confirmDisabled={tooLarge || release.kind === 'changed'}
      busy={busy}
      busyLabel={pending.kind === 'all' ? t('progress.action.empty') : t('progress.action.purge')}
      onCancel={onCancel}
      onConfirm={onConfirm}
      danger
    >
      {sizeWarning}
      {pending.kind === 'all' ? (
        <div className="sd-purge-meta">{t('trash.confirm.all.scope', { count })}</div>
      ) : (
        <TrashEntryCards entries={pending.entries} releaseSize={releaseSize()} t={t} />
      )}
      <div className="sd-purge-warning">
        {body[0]}
        <strong>{body[1]}</strong>
        {body[2]}
      </div>
      <div className="sd-purge-scope">{t('trash.confirm.scope')}</div>
      <WriteProgressLine face={face} t={t} />
    </ConfirmDialog>
  )
}
