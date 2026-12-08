/**
 * 设置页「维护」卡里的「按条件移入回收站」手动段：支持按 ID 前缀、标题关键字与来源范围筛选，
 * 先预览命中结果与项目分布，再由用户确认并分块批量移入回收站（可恢复）。
 */
import { useId, useMemo, useState, type ReactElement } from 'react'
import type { FilterPreviewWire } from '../../shared/wire.js'
import { hasUsableIdPrefix } from '../../shared/id-prefix.js'
import type { Translate } from '../core/copy.js'
import type { SessionDeleteRemote } from '../core/remote.js'
import { createLatestWins } from '../core/value-store.js'
import { invalidateArchive } from '../state/archive-store.js'
import { invalidateTrash } from '../state/trash-store.js'
import { Button } from '../ui/Button.js'
import { Checkbox } from '../ui/Checkbox.js'
import { fileSizeText } from '../ui/format.js'
import { IconWarningOutlineRegular } from '../ui/icons.js'
import { ELLIPSIS, TABULAR_NUMS } from '../ui/recipe.js'
import { ConfirmDialog } from '../widgets/confirm-dialog.js'
import { Notice } from '../widgets/notice.js'
import { CARD, CARD_LIST, displayNameOf, projectLabel } from '../widgets/trash-view.js'
import { moveSessionsFromMaintenance, useWriteProgress, WriteProgressLine } from '../write/index.js'
import { MaintenanceFailure } from './maintenance-parts.js'

/** 单次 `/apply` delete 请求最多捎带的会话数。批级预读是一次语料读（每块固定 ~1.2s），执行段的清册写已按批聚合
 *  （ADR-0087），每条的边际成本降到亚毫秒级；块因此放大到 3000：7400 条从 8 块降到 3 块，省掉 5 趟全量扫盘，
 *  单块仍在 120s 慢请求档以内。再大就把「中途失败已移入多少」的粒度与进度行做得太粗。 */
export const FILTER_DELETE_CHUNK_SIZE = 3000

type FilterPreviewReady = Extract<FilterPreviewWire, { readonly available: true }>

export type FilterMoveDeps = Pick<SessionDeleteRemote, 'filterPreview' | 'applyOutcomes' | 'progress'>

export interface FilterMoveSectionProps {
  readonly deps: FilterMoveDeps
  readonly t: Translate
}

export function FilterMoveSection({ deps, t }: FilterMoveSectionProps): ReactElement {
  const inputIdPrefix = useId()
  const [idPrefix, setIdPrefix] = useState('')
  const [titleQuery, setTitleQuery] = useState('')
  const [unownedOnly, setUnownedOnly] = useState(true)
  const [archivedOnly, setArchivedOnly] = useState(false)

  const [scanEpoch] = useState(createLatestWins)
  const [scanning, setScanning] = useState(false)
  const [report, setReport] = useState<FilterPreviewReady | null>(null)
  const [corpusMissing, setCorpusMissing] = useState(false)
  const [scanFailure, setScanFailure] = useState<string | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [excludedIds, setExcludedIds] = useState<ReadonlySet<string>>(new Set())
  const [moving, setMoving] = useState<{ readonly done: number; readonly total: number } | null>(null)
  const [movingIds, setMovingIds] = useState<readonly string[]>([])
  const [resultNotice, setResultNotice] = useState<string | null>(null)
  const [resultFailure, setResultFailure] = useState<string | null>(null)
  // 写身份认领：分块串行提交时每块都是同一批 ids，进度行只认这一趟（可认领不上时退「排队中」，不冒领）。
  const movingFace = useWriteProgress(deps, { action: 'delete', ids: movingIds }, moving !== null)

  const hasCondition = hasUsableIdPrefix(idPrefix) || titleQuery.trim() !== '' || unownedOnly || archivedOnly
  const busy = scanning || moving !== null

  const invalidatePreview = (): void => {
    scanEpoch.invalidate()
    setReport(null)
    setCorpusMissing(false)
    setScanFailure(null)
  }

  const runScan = async (): Promise<void> => {
    if (!hasCondition || busy) return
    const ticket = scanEpoch.issue()
    setScanning(true)
    setScanFailure(null)
    setCorpusMissing(false)
    setResultNotice(null)
    setResultFailure(null)
    try {
      const outcome = await deps.filterPreview({
        idPrefix,
        titleQuery,
        unownedOnly,
        archivedOnly,
      })
      if (!ticket.current) return
      if (!outcome.ok) {
        setReport(null)
        setScanFailure(t('maintenance.filter.scanFailed', { message: outcome.failure.message }))
        return
      }
      if (!outcome.value.available) {
        setReport(null)
        setCorpusMissing(true)
        return
      }
      setReport(outcome.value)
    } finally {
      if (ticket.current) setScanning(false)
    }
  }

  const truncated = report !== null && report.preview.length < report.totalSessions
  const selectableIds = useMemo(() => {
    if (report === null || truncated) return []
    return report.preview
      .filter((item) => !excludedIds.has(item.sessionId))
      .map((item) => item.sessionId)
  }, [report, truncated, excludedIds])

  const selectedCount = report === null ? 0 : truncated ? report.totalSessions : selectableIds.length
  const ownedCount = report === null ? 0 : report.totalSessions - report.unownedCount

  const runMove = async (): Promise<void> => {
    if (report === null || moving !== null) return
    const targetIds = truncated ? report.sessionIds : selectableIds
    if (targetIds.length === 0) return

    setMoving({ done: 0, total: targetIds.length })
    setMovingIds(targetIds)
    setResultNotice(null)
    setResultFailure(null)

    let totalMoved = 0
    let failedCount = 0
    const failureReasons: string[] = []
    let aborted = false
    let settledAny = false

    for (let offset = 0; offset < targetIds.length; offset += FILTER_DELETE_CHUNK_SIZE) {
      const chunk = targetIds.slice(offset, offset + FILTER_DELETE_CHUNK_SIZE)
      setMovingIds(chunk)
      // 写链座位负责 apply → 回执 → settlement（afterDelete / 逐条失败）；失效通告收敛到整趟结束后统一戳一次，
      // 避免每跑完一块就在块间插队触发全量 `/list` 或 `/archive-list`。
      const outcome = await moveSessionsFromMaintenance(deps, chunk, undefined, { deferInvalidate: true })
      if (!outcome.ok) {
        aborted = true
        const remaining = targetIds.length - offset
        setResultFailure(t('maintenance.filter.chunkAborted', {
          moved: totalMoved,
          remaining,
          message: outcome.failure.message,
        }))
        break
      }
      settledAny = true
      totalMoved += outcome.summary.successIds.length
      failedCount += outcome.summary.failed.length
      for (const item of outcome.summary.failed) {
        if (!failureReasons.includes(item.error.message)) failureReasons.push(item.error.message)
      }
      setMoving({ done: Math.min(offset + chunk.length, targetIds.length), total: targetIds.length })
    }

    if (settledAny) {
      invalidateTrash()
      invalidateArchive()
    }

    if (!aborted) {
      if (failedCount > 0) {
        setResultFailure(t('maintenance.filter.partialFailure', {
          moved: totalMoved,
          failed: failedCount,
          reason: failureReasons[0] ?? '',
        }))
      } else {
        setResultNotice(t('maintenance.filter.done', { count: totalMoved }))
      }
    }

    setMoving(null)
    setMovingIds([])
    setConfirmOpen(false)
    setReport(null)
  }

  const toggleItem = (sessionId: string): void => {
    setExcludedIds((current) => {
      const next = new Set(current)
      if (next.delete(sessionId)) return next
      next.add(sessionId)
      return next
    })
  }

  const prefixInputId = `${inputIdPrefix}-prefix`
  const titleInputId = `${inputIdPrefix}-title`

  return (
    <section
      data-dsh-session-delete="maintenance-filter"
      style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 }}>
          <div style={{ fontSize: 13.5, lineHeight: '19px', fontWeight: 500 }}>{t('maintenance.filter.title')}</div>
          <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
            {t('maintenance.filter.hint')}
          </div>
        </div>
        {scanning ? (
          <span style={{ flex: 'none', paddingTop: 1, fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)', whiteSpace: 'nowrap' }}>
            {t('maintenance.filter.scanning')}
          </span>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          style={{ flex: 'none' }}
          disabled={!hasCondition || busy}
          onClick={() => void runScan()}
        >
          {t('maintenance.filter.scan')}
        </Button>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <label htmlFor={prefixInputId} style={{ flex: '0 0 88px', fontSize: 12.5, lineHeight: '18px' }}>
            {t('maintenance.filter.idPrefix')}
          </label>
          <input
            id={prefixInputId}
            className="sd-config-input"
            type="text"
            disabled={busy}
            value={idPrefix}
            placeholder={t('maintenance.filter.idPrefixPlaceholder')}
            style={{ flex: '1 1 220px', width: '100%' }}
            onChange={(event) => {
              setIdPrefix(event.target.value)
              invalidatePreview()
            }}
          />
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <label htmlFor={titleInputId} style={{ flex: '0 0 88px', fontSize: 12.5, lineHeight: '18px' }}>
            {t('maintenance.filter.titleQuery')}
          </label>
          <input
            id={titleInputId}
            className="sd-config-input"
            type="text"
            disabled={busy}
            value={titleQuery}
            placeholder={t('maintenance.filter.titleQueryPlaceholder')}
            style={{ flex: '1 1 220px', width: '100%' }}
            onChange={(event) => {
              setTitleQuery(event.target.value)
              invalidatePreview()
            }}
          />
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, lineHeight: '18px', cursor: busy ? 'default' : 'pointer' }}>
            <Checkbox
              checked={unownedOnly}
              label={t('maintenance.filter.unownedOnly')}
              disabled={busy}
              onChange={() => {
                setUnownedOnly((current) => !current)
                invalidatePreview()
              }}
            />
            <span>{t('maintenance.filter.unownedOnly')}</span>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, lineHeight: '18px', cursor: busy ? 'default' : 'pointer' }}>
            <Checkbox
              checked={archivedOnly}
              label={t('maintenance.filter.archivedOnly')}
              disabled={busy}
              onChange={() => {
                setArchivedOnly((current) => !current)
                invalidatePreview()
              }}
            />
            <span>{t('maintenance.filter.archivedOnly')}</span>
          </label>
        </div>

        {!hasCondition ? (
          <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
            {t('maintenance.filter.needCondition')}
          </div>
        ) : null}
      </div>

      {corpusMissing ? (
        <div
          data-dsh-session-delete="filter-corpus-missing"
          role="status"
          style={{ ...CARD, alignItems: 'flex-start', gap: 10, padding: '10px 12px' }}
        >
          <span style={{ display: 'inline-flex', flex: 'none', paddingTop: 2, color: 'var(--sd-label-tertiary)' }} aria-hidden="true">
            <IconWarningOutlineRegular size={15} />
          </span>
          <span style={{ flex: '1 1 auto', minWidth: 0, fontSize: 12, lineHeight: '17px', color: 'var(--dsw-alias-label-secondary)' }}>
            {t('maintenance.filter.corpusMissing')}
          </span>
        </div>
      ) : null}

      {scanFailure !== null ? (
        <MaintenanceFailure
          slot="filter-failure"
          message={scanFailure}
          busy={busy}
          t={t}
          onRetry={() => void runScan()}
        />
      ) : null}

      {!busy && report !== null && report.totalSessions === 0 ? (
        <div
          data-dsh-session-delete="filter-empty"
          role="status"
          style={{ ...CARD, padding: '10px 12px', fontSize: 12.5, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' }}
        >
          {t('maintenance.filter.none')}
        </div>
      ) : null}

      {!busy && report !== null && report.totalSessions > 0 ? (
        <div
          data-dsh-session-delete="filter-banner"
          style={{ ...CARD, alignItems: 'flex-start', gap: 12 }}
        >
          <span
            style={{ display: 'inline-flex', flex: 'none', paddingTop: 2, color: 'var(--dsw-alias-state-warn-primary)' }}
            aria-hidden="true"
          >
            <IconWarningOutlineRegular size={16} />
          </span>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 }}>
            <div style={{ fontSize: 13, lineHeight: '19px', ...TABULAR_NUMS }}>
              {t('maintenance.filter.found', { count: report.totalSessions, size: fileSizeText(report.totalBytes) })}
              {report.missingSizeCount > 0 ? t('maintenance.filter.missingSize', { count: report.missingSizeCount }) : ''}
            </div>
            <div style={{ fontSize: 12, lineHeight: '16px', color: 'var(--sd-label-tertiary)' }}>
              {t('maintenance.filter.foundMeta', {
                unowned: report.unownedCount,
                archived: report.archivedCount,
                subagents: report.subagentCount,
              })}
            </div>
            {ownedCount > 0 ? (
              <div style={{ fontSize: 12, lineHeight: '16px', color: 'var(--dsw-alias-state-warn-primary)' }}>
                {t('maintenance.filter.ownedWarn', { count: ownedCount })}
              </div>
            ) : null}
          </div>
          <Button
            variant="outline"
            size="sm"
            style={{ flex: 'none' }}
            disabled={busy}
            onClick={() => {
              setExcludedIds(new Set())
              setConfirmOpen(true)
            }}
          >
            {t('maintenance.filter.openConfirm')}
          </Button>
        </div>
      ) : null}

      <Notice message={resultNotice} tone="success" />
      {resultFailure !== null ? (
        <div
          data-dsh-session-delete="filter-result-failure"
          role="status"
          style={{ ...CARD, alignItems: 'flex-start', gap: 10, padding: '10px 12px' }}
        >
          <span style={{ display: 'inline-flex', flex: 'none', paddingTop: 2, color: 'var(--dsw-alias-state-error-primary)' }} aria-hidden="true">
            <IconWarningOutlineRegular size={15} />
          </span>
          <span style={{ flex: '1 1 auto', minWidth: 0, wordBreak: 'break-word', fontSize: 12, lineHeight: '17px', color: 'var(--dsw-alias-state-error-primary)' }}>
            {resultFailure}
          </span>
        </div>
      ) : null}

      {confirmOpen && report !== null ? (
        <ConfirmDialog
          title={t('maintenance.filter.confirmTitle', { count: selectedCount })}
          closeLabel={t('common.close')}
          cancelLabel={t('common.cancel')}
          confirmLabel={truncated
            ? t('maintenance.filter.confirmAll', { count: report.totalSessions })
            : t('maintenance.filter.confirmSelected', { count: selectedCount })}
          confirmDisabled={selectedCount === 0}
          busy={moving !== null}
          busyLabel={moving === null
            ? t('progress.working')
            : t('maintenance.filter.movingProgress', { done: moving.done, total: moving.total })}
          onCancel={() => { setConfirmOpen(false) }}
          onConfirm={() => { void runMove() }}
        >
          <p>{t('maintenance.filter.confirmBody')}</p>
          <WriteProgressLine face={movingFace} t={t} />
          {ownedCount > 0 ? (
            <p style={{ color: 'var(--dsw-alias-state-warn-primary)' }}>
              {t('maintenance.filter.confirmOwnedWarn', { count: ownedCount })}
            </p>
          ) : null}

          {report.groups.length > 0 ? (
            <div style={{ marginBlockStart: 8 }}>
              <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)', marginBottom: 4 }}>
                {t('maintenance.filter.groupsHeading')}
              </div>
              <div style={CARD_LIST}>
                {report.groups.map((group) => {
                  const text = t('maintenance.filter.groupRow', {
                    project: projectLabel(group.projectDir, t),
                    count: group.count,
                    size: fileSizeText(group.bytes),
                  })
                  return (
                    <div
                      key={group.projectDir}
                      title={text}
                      style={{ ...CARD, padding: '8px 12px', fontSize: 12.5, lineHeight: '18px' }}
                    >
                      <span style={{ ...ELLIPSIS, minWidth: 0, flex: '1 1 auto' }}>{text}</span>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}

          {report.preview.length > 0 ? (
            <div style={{ marginBlockStart: 8 }}>
              <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)', marginBottom: 4 }}>
                {t('maintenance.filter.previewHeading')}
              </div>
              <div style={CARD_LIST}>
                {report.preview.map((item) => {
                  const title = displayNameOf(item, t)
                  const checked = !excludedIds.has(item.sessionId)
                  const tags = [
                    item.owned ? t('maintenance.filter.tag.owned') : t('maintenance.filter.tag.unowned'),
                    item.archived ? t('maintenance.filter.tag.archived') : '',
                    item.subagent ? t('maintenance.filter.tag.subagent') : '',
                    item.sizeBytes === undefined ? '' : fileSizeText(item.sizeBytes),
                  ].filter(Boolean).join(' · ')
                  return (
                    <div
                      key={item.sessionId}
                      data-dsh-session-delete="filter-preview-item"
                      style={{ ...CARD, padding: '8px 10px', gap: 10, alignItems: 'center' }}
                    >
                      {truncated ? null : (
                        <Checkbox
                          checked={checked}
                          label={title}
                          disabled={moving !== null}
                          onChange={() => { toggleItem(item.sessionId) }}
                        />
                      )}
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flex: '1 1 auto', minWidth: 0 }}>
                        <div style={{ ...ELLIPSIS, fontSize: 13, lineHeight: '18px' }} title={title}>{title}</div>
                        <div style={{ ...ELLIPSIS, fontSize: 11.5, lineHeight: '16px', color: 'var(--sd-label-tertiary)' }}>
                          <code>{item.sessionId}</code>
                          {' · '}
                          {tags}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}

          {truncated ? (
            <p style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
              {t('maintenance.filter.previewTruncated', { shown: report.preview.length, total: report.totalSessions })}
            </p>
          ) : null}
        </ConfirmDialog>
      ) : null}
    </section>
  )
}
