import type { Translate } from '../../lib/copy.js'
import { Button } from '../../ui/Button.js'
import { IconRestoreOutlineRegular, IconTrashOutlineRegular, IconUnarchiveOutlineRegular } from '../../ui/icons.js'
import { QUIET_DANGER } from '../../ui/recipe.js'

/** 清单、检索行、右栏共用同一个组根动作和失败落点。 */
export interface SessionActions {
  readonly scope: 'trash' | 'archive'
  readonly title: string
  readonly busy: boolean
  readonly failure: string | null
  readonly restore: () => void
  readonly remove: (() => void) | undefined
}

interface Props {
  actions: SessionActions
  t: Translate
}

export function RowActions({ actions, t }: Props) {
  const trash = actions.scope === 'trash'
  const restoreLabel = trash ? t('trash.row.restore') : t('archive.row.unarchive')
  const Icon = trash ? IconRestoreOutlineRegular : IconUnarchiveOutlineRegular
  return (
    <>
      <button
        type="button"
        className="sd-icon-btn sd-row-action sd-icon-btn-danger"
        title={trash ? t('trash.row.purge') : t('archive.row.deleteHint')}
        aria-label={trash ? t('trash.row.purgeOne', { title: actions.title }) : t('archive.row.delete')}
        disabled={actions.busy || !actions.remove}
        onClick={(event) => {
          event.stopPropagation()
          actions.remove?.()
        }}
      >
        <IconTrashOutlineRegular size={14} />
      </button>
      <button
        type="button"
        className="sd-icon-btn sd-row-action"
        title={restoreLabel}
        aria-label={restoreLabel}
        disabled={actions.busy}
        onClick={(event) => {
          event.stopPropagation()
          actions.restore()
        }}
      >
        <Icon size={14} />
      </button>
    </>
  )
}

export function SearchDetailActions({
  actions,
  t,
  onOpenDetail,
  fromChild,
}: Props & { onOpenDetail: (() => void) | undefined; fromChild: boolean }) {
  const trash = actions.scope === 'trash'
  const Icon = trash ? IconRestoreOutlineRegular : IconUnarchiveOutlineRegular
  return (
    <>
      {fromChild ? <span className="sd-search-meta">{t('search.groupScope')}</span> : null}
      {actions.failure ? (
        <p role="status" data-dsh-session-delete="search-preview-failure" className="sd-result-failure">
          {actions.failure}
        </p>
      ) : null}
      <div className="sd-search-actions">
        <Button variant="primary" size="sm" disabled={actions.busy || !onOpenDetail} onClick={onOpenDetail}>
          {t('search.preview.openDetail')}
        </Button>
        <Button variant="outline" size="sm" disabled={actions.busy} onClick={actions.restore} icon={<Icon size={13} />}>
          {trash ? t('search.preview.restore') : t('search.preview.unarchive')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className={trash ? 'sd-danger-ghost' : undefined}
          {...(trash ? { style: QUIET_DANGER } : {})}
          disabled={actions.busy || !actions.remove}
          onClick={actions.remove}
        >
          {trash ? t('search.preview.purge') : t('search.preview.moveToTrash')}
        </Button>
      </div>
    </>
  )
}
