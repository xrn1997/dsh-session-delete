/**
 * 「按条件移入回收站」的状态机（从 `filter-move.tsx` 抽出，由面板壳上的 `useMaintenancePanel` 持有）：
 * 切去其他维护项或切回「回收站 / 归档」再回来时保留输入条件、预览结果、勾选与提示；
 * 全程纯手动，挂载与切档均零请求。
 */
import { useMemo, useState } from 'react'
import type { FilterPreviewWire } from '../../../shared/wire.js'
import { hasUsableIdPrefix } from '../../../shared/id-prefix.js'
import type { Translate } from '../../lib/copy.js'
import type { SessionDeleteRemote } from '../../api/remote.js'
import { createLatestWins } from '../../state/value-store.js'
import { invalidateArchive } from '../../state/archive-store.js'
import { invalidateTrash } from '../../state/trash-store.js'
import { moveSessionsFromMaintenance, useWriteProgress } from '../write/index.js'

/** 单次 `/apply` delete 请求最多捎带的会话数（ADR-0085 / ADR-0087）。 */
export const FILTER_DELETE_CHUNK_SIZE = 3000

export type FilterPreviewReady = Extract<FilterPreviewWire, { readonly available: true }>

export type FilterMoveDeps = Pick<SessionDeleteRemote, 'filterPreview' | 'applyOutcomes' | 'progress'>

export interface FilterMoveView {
  readonly idPrefix: string
  readonly titleQuery: string
  readonly unownedOnly: boolean
  readonly archivedOnly: boolean
  readonly hasCondition: boolean
  readonly scanning: boolean
  readonly busy: boolean
  readonly report: FilterPreviewReady | null
  readonly corpusMissing: boolean
  readonly scanFailure: string | null
  readonly confirmOpen: boolean
  readonly excludedIds: ReadonlySet<string>
  readonly truncated: boolean
  readonly selectedCount: number
  readonly ownedCount: number
  readonly moving: { readonly done: number; readonly total: number } | null
  readonly movingFace: ReturnType<typeof useWriteProgress>
  readonly resultNotice: string | null
  readonly resultFailure: string | null
  setIdPrefix(next: string): void
  setTitleQuery(next: string): void
  toggleUnownedOnly(): void
  toggleArchivedOnly(): void
  runScan(): Promise<void>
  toggleItem(sessionId: string): void
  selectAll(): void
  selectNone(): void
  openConfirm(): void
  closeConfirm(): void
  runMove(): Promise<void>
}

export function useFilterMove({ deps, t }: { deps: FilterMoveDeps; t: Translate }): FilterMoveView {
  const [idPrefix, setIdPrefixState] = useState('')
  const [titleQuery, setTitleQueryState] = useState('')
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
  const movingFace = useWriteProgress(deps, { action: 'delete', ids: movingIds }, moving !== null)

  const hasCondition = hasUsableIdPrefix(idPrefix) || titleQuery.trim() !== '' || unownedOnly || archivedOnly
  const busy = scanning || moving !== null

  const invalidatePreview = (): void => {
    scanEpoch.invalidate()
    setReport(null)
    setCorpusMissing(false)
    setScanFailure(null)
    setExcludedIds(new Set())
    setConfirmOpen(false)
  }

  const setIdPrefix = (next: string): void => {
    setIdPrefixState(next)
    invalidatePreview()
  }

  const setTitleQuery = (next: string): void => {
    setTitleQueryState(next)
    invalidatePreview()
  }

  const toggleUnownedOnly = (): void => {
    setUnownedOnly((current) => !current)
    invalidatePreview()
  }

  const toggleArchivedOnly = (): void => {
    setArchivedOnly((current) => !current)
    invalidatePreview()
  }

  const runScan = async (): Promise<void> => {
    if (!hasCondition || busy) return
    const ticket = scanEpoch.issue()
    setScanning(true)
    setScanFailure(null)
    setCorpusMissing(false)
    setResultNotice(null)
    setResultFailure(null)
    setExcludedIds(new Set())
    setConfirmOpen(false)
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
    return report.preview.filter((item) => !excludedIds.has(item.sessionId)).map((item) => item.sessionId)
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
      const outcome = await moveSessionsFromMaintenance(deps, chunk, undefined, { deferInvalidate: true })
      if (!outcome.ok) {
        aborted = true
        const remaining = targetIds.length - offset
        setResultFailure(
          t('maintenance.filter.chunkAborted', {
            moved: totalMoved,
            remaining,
            message: outcome.failure.message,
          }),
        )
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
        setResultFailure(
          t('maintenance.filter.partialFailure', {
            moved: totalMoved,
            failed: failedCount,
            reason: failureReasons[0] ?? '',
          }),
        )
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

  const selectAll = (): void => {
    setExcludedIds(new Set())
  }

  const selectNone = (): void => {
    if (report === null || truncated) return
    setExcludedIds(new Set(report.preview.map((item) => item.sessionId)))
  }

  return {
    idPrefix,
    titleQuery,
    unownedOnly,
    archivedOnly,
    hasCondition,
    scanning,
    busy,
    report,
    corpusMissing,
    scanFailure,
    confirmOpen,
    excludedIds,
    truncated,
    selectedCount,
    ownedCount,
    moving,
    movingFace,
    resultNotice,
    resultFailure,
    setIdPrefix,
    setTitleQuery,
    toggleUnownedOnly,
    toggleArchivedOnly,
    runScan,
    toggleItem,
    selectAll,
    selectNone,
    openConfirm: () => {
      setConfirmOpen(true)
    },
    closeConfirm: () => {
      setConfirmOpen(false)
    },
    runMove,
  }
}
