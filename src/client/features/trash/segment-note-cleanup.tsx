/** 回收站只提示一次，历史残留从「其他」重新发起。两处都要再确认一次，不复用会话删除的授权。 */
import { useEffect, useRef, useState } from 'react'
import type { SegmentNotesWire } from '../../../shared/wire.js'
import type { SessionDeleteRemote } from '../../api/remote.js'
import type { Translate } from '../../lib/copy.js'
import { fileSizeText } from '../../lib/format.js'
import { useClientScene } from '../../scene.js'
import { ConfirmDialog } from '../../ui/confirm-dialog.js'
import { Notice, type NoticeProps } from '../../ui/notice.js'
import type { BusyGate } from '../write/index.js'

export function useSegmentNoteCleanup(
  deps: Pick<SessionDeleteRemote, 'cleanSegmentNotes'>,
  gate: BusyGate,
  t: Translate,
) {
  const scene = useClientScene()
  const archive = scene.archiveRevisions.use()
  const trash = scene.trashRevisions.use()
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  const [pending, setPending] = useState<{
    preview: SegmentNotesWire
    refresh: (() => void) | undefined
    archive: number
    trash: number
  } | null>(null)
  const stale = pending !== null && (archive !== pending.archive || trash !== pending.trash)
  const [receipt, setReceipt] = useState<NoticeProps | null>(null)
  function review(preview: SegmentNotesWire, refresh?: () => void) {
    setReceipt(null)
    setPending({ preview, refresh, archive: scene.archiveRevisions.read(), trash: scene.trashRevisions.read() })
  }
  function confirm() {
    if (!pending || stale) return
    const { preview, refresh } = pending
    void gate.around(async () => {
      const outcome = await deps.cleanSegmentNotes(preview.groupId, preview.revision)
      if (!aliveRef.current) return
      if (!outcome.ok) setReceipt({ tone: 'error', message: outcome.failure.message })
      else {
        const { removed, freedBytes } = outcome.value
        const count = preview.count
        setReceipt(
          removed === count
            ? { tone: 'success', message: t('integrations.notesDone', { count, size: fileSizeText(freedBytes) }) }
            : { tone: 'warning', message: t('integrations.notesPartial', { removed, count }) },
        )
      }
      setPending(null)
      refresh?.()
    })
  }
  const dialog = pending && (
    <ConfirmDialog
      title={t('integrations.notesTitle')}
      closeLabel={t('common.close')}
      cancelLabel={t('common.cancel')}
      confirmLabel={t('integrations.notesConfirm')}
      confirmDisabled={stale}
      busy={gate.busy}
      busyLabel={t('integrations.notesBusy')}
      danger
      onCancel={() => setPending(null)}
      onConfirm={confirm}
    >
      {stale && <p role="alert">{t('integrations.stale')}</p>}
      <strong>
        <bdi>{pending.preview.label}</bdi>
      </strong>
      <p>
        {t('integrations.notesDetails', { count: pending.preview.count, size: fileSizeText(pending.preview.bytes) })}
      </p>
      <div className="sd-purge-warning">{t('integrations.notesWarning')}</div>
    </ConfirmDialog>
  )
  return { dialog, review, notice: receipt && <Notice {...receipt} gapBelow /> }
}
