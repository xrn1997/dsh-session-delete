/** 整份匹配就进入多选。只有部分失效时才预览剩余的组。这里没有写动作。 */
import { useLayoutEffect, useRef, useState } from 'react'
import { SELECTION_CODE } from '../../../shared/routes.js'
import type { PurgeSelectionWire } from '../../../shared/wire.js'
import type { SessionDeleteRemote, TrashEntryLike } from '../../api/remote.js'
import type { Translate } from '../../lib/copy.js'
import { ConfirmDialog } from '../../ui/confirm-dialog.js'
import { TrashEntryCards } from './trash-confirm.js'
import type { TrashQuery } from './use-trash-query.js'

export function PurgeSelectionDialog({
  deps,
  query,
  rows,
  checkedCount,
  onClose,
  onSelect,
  t,
}: {
  deps: Pick<SessionDeleteRemote, 'purgeSelection'>
  query: Pick<TrashQuery, 'list' | 'refreshing' | 'reload'>
  rows: ReadonlyMap<string, TrashEntryLike>
  checkedCount: number
  onClose: () => void
  onSelect: (ids: readonly string[], code: string) => void
  t: Translate
}) {
  const [input, setInput] = useState('')
  const [result, setResult] = useState<PurgeSelectionWire | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const request = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => request.current?.abort(), [])
  const code = SELECTION_CODE.safeParse(input).data
  const matches =
    result?.entries.flatMap(({ id, deletedAt }) => {
      const row = rows.get(id)
      return row?.deletedAt === deletedAt ? [row] : []
    }) ?? []
  const skipped = (result?.total ?? 0) - matches.length

  // 等重读结果真正落到当前视图后再勾选，覆盖助手刚移入、开窗时还没出现在清单里的条目。
  useLayoutEffect(() => {
    if (result && code && skipped === 0 && query.list.status === 'ready' && !query.refreshing)
      onSelect(
        result.entries.map((entry) => entry.id),
        code,
      )
  }, [result, code, skipped, query.list.status, query.refreshing, onSelect])

  async function lookup(selectionCode: string) {
    const controller = new AbortController()
    request.current = controller
    setLoading(true)
    setError('')
    setResult(null)
    const outcome = await deps.purgeSelection(selectionCode, controller.signal)
    const found = outcome.ok && outcome.value.total > 0
    if (found && !controller.signal.aborted) {
      await query.reload()
    }
    if (controller.signal.aborted) return
    if (found) setResult(outcome.value)
    else setError(outcome.ok ? t('selection.invalid') : outcome.failure.message)
    setLoading(false)
  }

  function confirm() {
    if (loading || query.refreshing) return
    if (!code) setError(t('selection.invalid'))
    else if (!result || query.list.status === 'unknown') void lookup(code)
    else if (matches.length)
      onSelect(
        matches.map((row) => row.id),
        code,
      )
  }

  return (
    <ConfirmDialog
      title={t('selection.import')}
      cancelLabel={t('common.cancel')}
      closeLabel={t('common.close')}
      confirmLabel={
        loading
          ? t('selection.loading')
          : result && query.list.status === 'ready'
            ? t('selection.select', { count: matches.length })
            : t('selection.apply')
      }
      confirmDisabled={
        loading ||
        query.refreshing ||
        !input.trim() ||
        (result !== null && query.list.status === 'ready' && !matches.length)
      }
      busy={false}
      onCancel={onClose}
      onConfirm={confirm}
    >
      <p>{t('selection.hint')}</p>
      <input
        className="sd-config-input sd-selection-code"
        data-modal-autofocus=""
        aria-label={t('selection.code')}
        placeholder="K7M9-X2PF"
        autoComplete="off"
        spellCheck={false}
        maxLength={32}
        value={input}
        onChange={(event) => {
          request.current?.abort()
          setLoading(false)
          setInput(event.target.value)
          setError('')
          setResult(null)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.repeat) {
            event.preventDefault()
            confirm()
          }
        }}
      />
      {checkedCount > 0 ? <p>{t('selection.replace', { count: checkedCount })}</p> : null}
      {error && <p role="alert">{error}</p>}
      {result && query.list.status === 'unknown' ? <p role="alert">{query.list.failure}</p> : null}
      {result && skipped > 0 && query.list.status === 'ready' ? (
        <div aria-live="polite">
          <p>{t('selection.skipped', { count: skipped })}</p>
          <TrashEntryCards entries={matches} t={t} />
        </div>
      ) : null}
    </ConfirmDialog>
  )
}
