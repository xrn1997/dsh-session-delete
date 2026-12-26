/**
 * 「按条件移入回收站」的状态机（从 `filter-move.tsx` 抽出，由面板壳上的 `useMaintenancePanel` 持有）：
 * 切去其他维护项或切回「回收站 / 归档」再回来时保留输入条件、预览结果、勾选与提示；
 * 全程纯手动，挂载与切档均零请求。
 */
import { useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { assertNever } from '../../../shared/assert-never.js'
import { FILTER_IDLE_DAYS_MAX } from '../../../shared/routes.js'
import { hasUsableIdPrefix } from '../../../shared/id-prefix.js'
import type { Translate } from '../../lib/copy.js'
import type { FilterPreviewInput, SessionDeleteRemote } from '../../api/remote.js'
import { createLatestWins } from '../../state/value-store.js'
import { invalidateArchive } from '../../state/archive-store.js'
import { invalidateTrash } from '../../state/trash-store.js'
import { moveSessionsFromMaintenance } from '../write/index.js'
import { useClientScene } from '../../scene.js'
import {
  computeFilterScope,
  normalizeLooseDate,
  parseDateBound,
  parseIdleDays,
  parseMinBytes,
  type FilterPreviewReady,
} from './filter-criteria.js'

export type FilterMoveDeps = Pick<SessionDeleteRemote, 'filterPreview' | 'applyOutcomes' | 'progress'>

export interface FilterMoveView {
  readonly idPrefix: string
  readonly titleQuery: string
  readonly projectQuery: string
  readonly idleDays: string
  readonly activityAfter: string
  readonly activityBefore: string
  readonly minSizeMb: string
  readonly unownedOnly: boolean
  readonly archivedOnly: boolean
  readonly hasCondition: boolean
  readonly hasAnyValue: boolean
  readonly idleDaysInvalid: boolean
  readonly minSizeInvalid: boolean
  readonly dateRangeInvalid: boolean
  readonly validationError: string | null
  readonly scanning: boolean
  readonly busy: boolean
  readonly report: FilterPreviewReady | null
  readonly corpusMissing: boolean
  readonly scanFailure: string | null
  readonly confirmOpen: boolean
  readonly excludedIds: ReadonlySet<string>
  readonly truncated: boolean
  readonly selectedCount: number
  readonly affectedCount: number
  readonly followingIds: ReadonlySet<string>
  readonly ownedCount: number
  readonly moving: { readonly done: number; readonly total: number } | null
  readonly movingIds: readonly string[]
  readonly resultNotice: string | null
  readonly resultFailure: string | null
  setIdPrefix(next: string): void
  setTitleQuery(next: string): void
  setProjectQuery(next: string): void
  setIdleDays(next: string): void
  setActivityAfter(next: string): void
  setActivityBefore(next: string): void
  setDateRange(after: string, before: string): void
  clearDates(): void
  normalizeDates(): void
  setMinSizeMb(next: string): void
  toggleUnownedOnly(): void
  toggleArchivedOnly(): void
  resetFilters(): void
  runScan(): Promise<void>
  toggleItem(sessionId: string): void
  selectAll(): void
  selectNone(): void
  openConfirm(): void
  closeConfirm(): void
  runMove(): Promise<void>
}

type PreviewState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'scanning' }
  | { readonly kind: 'corpus-missing' }
  | { readonly kind: 'scan-failed'; readonly message: string }
  | {
      readonly kind: 'ready'
      readonly report: FilterPreviewReady
      readonly excludedIds: ReadonlySet<string>
      readonly confirmOpen: boolean
      readonly moving: { readonly done: number; readonly total: number; readonly ids: readonly string[] } | null
    }

type ResultState =
  | { readonly kind: 'none' }
  | { readonly kind: 'notice'; readonly message: string }
  | { readonly kind: 'failure'; readonly message: string }

interface FilterCriteria {
  readonly idPrefix: string
  readonly titleQuery: string
  readonly projectQuery: string
  readonly idleDays: string
  readonly activityAfter: string
  readonly activityBefore: string
  readonly minSizeMb: string
  readonly unownedOnly: boolean
  readonly archivedOnly: boolean
}

interface FilterMoveState extends FilterCriteria {
  readonly preview: PreviewState
  readonly result: ResultState
}

type FilterMoveAction =
  | { readonly type: 'patch'; readonly patch: Partial<FilterCriteria> }
  | { readonly type: 'toggle'; readonly field: 'unownedOnly' | 'archivedOnly' }
  | { readonly type: 'normalize-dates'; readonly after: string; readonly before: string }
  | { readonly type: 'reset-filters' }
  | { readonly type: 'scan-start' }
  | { readonly type: 'scan-failed'; readonly message: string }
  | { readonly type: 'scan-corpus-missing' }
  | { readonly type: 'scan-ready'; readonly report: FilterPreviewReady }
  | { readonly type: 'toggle-item'; readonly sessionId: string }
  | { readonly type: 'select-all' }
  | { readonly type: 'select-none' }
  | { readonly type: 'open-confirm' }
  | { readonly type: 'close-confirm' }
  | { readonly type: 'move-start'; readonly ids: readonly string[]; readonly total: number }
  | { readonly type: 'move-progress'; readonly done: number; readonly total: number; readonly ids: readonly string[] }
  | { readonly type: 'move-finish'; readonly result: ResultState }

const INITIAL_FILTER_MOVE_STATE: FilterMoveState = {
  idPrefix: '',
  titleQuery: '',
  projectQuery: '',
  idleDays: '',
  activityAfter: '',
  activityBefore: '',
  minSizeMb: '',
  unownedOnly: true,
  archivedOnly: false,
  preview: { kind: 'idle' },
  result: { kind: 'none' },
}

function reduceFilterMove(state: FilterMoveState, action: FilterMoveAction): FilterMoveState {
  switch (action.type) {
    case 'patch':
      return { ...state, ...action.patch, preview: { kind: 'idle' } }
    case 'toggle':
      return { ...state, [action.field]: !state[action.field], preview: { kind: 'idle' } }
    case 'normalize-dates':
      if (state.activityAfter === action.after && state.activityBefore === action.before) return state
      return { ...state, activityAfter: action.after, activityBefore: action.before }
    case 'reset-filters':
      return {
        ...INITIAL_FILTER_MOVE_STATE,
        unownedOnly: false,
      }
    case 'scan-start':
      return { ...state, preview: { kind: 'scanning' }, result: { kind: 'none' } }
    case 'scan-failed':
      return { ...state, preview: { kind: 'scan-failed', message: action.message } }
    case 'scan-corpus-missing':
      return { ...state, preview: { kind: 'corpus-missing' } }
    case 'scan-ready':
      return {
        ...state,
        preview: {
          kind: 'ready',
          report: action.report,
          excludedIds: new Set(),
          confirmOpen: false,
          moving: null,
        },
      }
    case 'toggle-item': {
      if (state.preview.kind !== 'ready' || state.preview.moving !== null) return state
      const next = new Set(state.preview.excludedIds)
      if (!next.delete(action.sessionId)) next.add(action.sessionId)
      return { ...state, preview: { ...state.preview, excludedIds: next } }
    }
    case 'select-all':
      if (state.preview.kind !== 'ready' || state.preview.moving !== null) return state
      return { ...state, preview: { ...state.preview, excludedIds: new Set() } }
    case 'select-none': {
      if (state.preview.kind !== 'ready' || state.preview.moving !== null) return state
      if (state.preview.report.preview.length < state.preview.report.totalSessions) return state
      return {
        ...state,
        preview: {
          ...state.preview,
          excludedIds: new Set(state.preview.report.preview.map((item) => item.sessionId)),
        },
      }
    }
    case 'open-confirm':
      if (state.preview.kind !== 'ready') return state
      return { ...state, preview: { ...state.preview, confirmOpen: true } }
    case 'close-confirm':
      if (state.preview.kind !== 'ready' || state.preview.moving !== null) return state
      return { ...state, preview: { ...state.preview, confirmOpen: false } }
    case 'move-start':
      if (state.preview.kind !== 'ready') return state
      return {
        ...state,
        preview: { ...state.preview, moving: { done: 0, total: action.total, ids: action.ids } },
        result: { kind: 'none' },
      }
    case 'move-progress':
      if (state.preview.kind !== 'ready' || state.preview.moving === null) return state
      return {
        ...state,
        preview: {
          ...state.preview,
          moving: { done: action.done, total: action.total, ids: action.ids },
        },
      }
    case 'move-finish':
      return { ...state, preview: { kind: 'idle' }, result: action.result }
    default:
      return assertNever(action, 'FilterMoveAction')
  }
}

export function useFilterMove({ deps, t }: { deps: FilterMoveDeps; t: Translate }): FilterMoveView {
  const scene = useClientScene()
  const [state, dispatch] = useReducer(reduceFilterMove, INITIAL_FILTER_MOVE_STATE)
  const [scanEpoch] = useState(createLatestWins)
  /** 扫描锁与移动锁分开：扫描锁归票据（`invalidatePreview` / 到期清理），不依赖渲染闭包里的 `preview.kind`。 */
  const scanningRef = useRef(false)
  const movingRef = useRef(false)
  const mountedRef = useRef(true)
  const scanAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      scanAbortRef.current?.abort()
    }
  }, [])

  const {
    idPrefix,
    titleQuery,
    projectQuery,
    idleDays,
    activityAfter,
    activityBefore,
    minSizeMb,
    unownedOnly,
    archivedOnly,
    preview,
    result,
  } = state

  const parsedIdleDays = parseIdleDays(idleDays)
  const parsedAfter = parseDateBound(activityAfter, false)
  const parsedBefore = parseDateBound(activityBefore, true)
  const parsedMinBytes = parseMinBytes(minSizeMb)

  const idleDaysInvalid = !parsedIdleDays.ok
  const minSizeInvalid = !parsedMinBytes.ok
  const dateRangeInvalid =
    !parsedAfter.ok ||
    !parsedBefore.ok ||
    (parsedAfter.value !== undefined && parsedBefore.value !== undefined && parsedAfter.value > parsedBefore.value)

  const validationError = idleDaysInvalid
    ? t('maintenance.filter.invalidIdleDays', { max: FILTER_IDLE_DAYS_MAX })
    : minSizeInvalid
      ? t('maintenance.filter.invalidMinSize')
      : dateRangeInvalid
        ? t('maintenance.filter.invalidDateRange')
        : null

  const hasAnyValue =
    idPrefix.trim() !== '' ||
    titleQuery.trim() !== '' ||
    projectQuery.trim() !== '' ||
    idleDays.trim() !== '' ||
    activityAfter.trim() !== '' ||
    activityBefore.trim() !== '' ||
    minSizeMb.trim() !== '' ||
    unownedOnly ||
    archivedOnly

  const hasCondition =
    hasUsableIdPrefix(idPrefix) ||
    titleQuery.trim() !== '' ||
    projectQuery.trim() !== '' ||
    (parsedIdleDays.ok && parsedIdleDays.value !== undefined) ||
    (parsedAfter.ok && parsedAfter.value !== undefined) ||
    (parsedBefore.ok && parsedBefore.value !== undefined) ||
    (parsedMinBytes.ok && parsedMinBytes.value !== undefined) ||
    unownedOnly ||
    archivedOnly

  const scanning = preview.kind === 'scanning'
  const report = preview.kind === 'ready' ? preview.report : null
  const corpusMissing = preview.kind === 'corpus-missing'
  const scanFailure = preview.kind === 'scan-failed' ? preview.message : null
  const confirmOpen = preview.kind === 'ready' && preview.confirmOpen
  const excludedIds = useMemo(() => (preview.kind === 'ready' ? preview.excludedIds : new Set<string>()), [preview])
  const moving =
    preview.kind === 'ready' && preview.moving !== null
      ? { done: preview.moving.done, total: preview.moving.total }
      : null
  const movingIds = useMemo(
    () => (preview.kind === 'ready' && preview.moving !== null ? preview.moving.ids : []),
    [preview],
  )
  const busy = scanning || moving !== null
  const resultNotice = result.kind === 'notice' ? result.message : null
  const resultFailure = result.kind === 'failure' ? result.message : null

  const invalidatePreview = (): void => {
    scanEpoch.invalidate()
    scanAbortRef.current?.abort()
    scanAbortRef.current = null
    // 票据已经作废，这一刻起旧扫描不再拥有锁；旧扫描的 finally 见 ticket.current=false 不会再碰它。
    scanningRef.current = false
  }

  const patchCriteria = (patch: Partial<FilterCriteria>): void => {
    if (moving !== null) return
    invalidatePreview()
    dispatch({ type: 'patch', patch })
  }

  const toggleCriteria = (field: 'unownedOnly' | 'archivedOnly'): void => {
    if (moving !== null) return
    invalidatePreview()
    dispatch({ type: 'toggle', field })
  }

  const normalizeDates = (): void => {
    if (moving !== null) return
    const nextAfter = normalizeLooseDate(activityAfter)
    const nextBefore = normalizeLooseDate(activityBefore)
    if (nextAfter !== activityAfter || nextBefore !== activityBefore) {
      dispatch({ type: 'normalize-dates', after: nextAfter, before: nextBefore })
    }
  }

  const resetFilters = (): void => {
    if (moving !== null) return
    invalidatePreview()
    dispatch({ type: 'reset-filters' })
  }

  const runScan = async (): Promise<void> => {
    if (!hasCondition || validationError !== null || busy || scanningRef.current || movingRef.current) return
    if (!parsedIdleDays.ok || !parsedAfter.ok || !parsedBefore.ok || !parsedMinBytes.ok) return
    scanningRef.current = true
    const ticket = scanEpoch.issue()
    scanAbortRef.current?.abort()
    const controller = new AbortController()
    scanAbortRef.current = controller
    dispatch({ type: 'scan-start' })
    const input: FilterPreviewInput = {
      idPrefix,
      titleQuery,
      projectQuery,
      ...(parsedIdleDays.value === undefined ? {} : { idleDays: parsedIdleDays.value }),
      ...(parsedAfter.value === undefined ? {} : { activityAfter: parsedAfter.value }),
      ...(parsedBefore.value === undefined ? {} : { activityBefore: parsedBefore.value }),
      ...(parsedMinBytes.value === undefined ? {} : { minBytes: parsedMinBytes.value }),
      unownedOnly,
      archivedOnly,
    }
    try {
      const outcome = await deps.filterPreview(input, controller.signal)
      if (!mountedRef.current || !ticket.current) return
      if (!outcome.ok) {
        dispatch({
          type: 'scan-failed',
          message: t('maintenance.filter.scanFailed', { message: outcome.failure.message }),
        })
        return
      }
      if (!outcome.value.available) {
        dispatch({ type: 'scan-corpus-missing' })
        return
      }
      dispatch({ type: 'scan-ready', report: outcome.value })
    } catch (error) {
      if (!mountedRef.current || !ticket.current) return
      dispatch({
        type: 'scan-failed',
        message: t('maintenance.filter.scanFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      })
    } finally {
      if (ticket.current) scanningRef.current = false
    }
  }

  const truncated = report !== null && report.preview.length < report.totalSessions
  const selectableIds = useMemo(() => {
    if (report === null || truncated) return []
    return report.preview.filter((item) => !excludedIds.has(item.sessionId)).map((item) => item.sessionId)
  }, [report, truncated, excludedIds])

  const selectedCount = report === null ? 0 : truncated ? report.totalSessions : selectableIds.length
  const { affectedCount, ownedCount, followingIds, chunks } = useMemo(
    () => computeFilterScope(report, selectableIds),
    [report, selectableIds],
  )

  const runMove = async (): Promise<void> => {
    if (report === null || moving !== null || scanningRef.current || movingRef.current) return
    const targetIds = chunks.flatMap((chunk) => chunk.ids)
    if (targetIds.length === 0) return

    movingRef.current = true
    dispatch({ type: 'move-start', ids: targetIds, total: targetIds.length })

    let totalMoved = 0
    let failedCount = 0
    const failureReasons: string[] = []
    let aborted = false
    let settledAny = false
    let trashInvalidated = false
    let archiveInvalidated = false
    let offset = 0
    let nextResult: ResultState = { kind: 'none' }
    const invalidateIfSettled = (): void => {
      if (!settledAny) return
      if (!trashInvalidated) {
        trashInvalidated = true
        try {
          invalidateTrash(scene)
        } catch {
          // 刷新通知异常不阻断另一档刷新，也不覆盖已落盘分块的结果收口。
        }
      }
      if (!archiveInvalidated) {
        archiveInvalidated = true
        try {
          invalidateArchive(scene)
        } catch {
          // 同上
        }
      }
    }

    try {
      for (const { ids: chunk, guard } of chunks) {
        const remaining = targetIds.length - offset
        if (mountedRef.current) {
          dispatch({ type: 'move-progress', done: offset, total: targetIds.length, ids: chunk })
        }
        const outcome = await moveSessionsFromMaintenance(
          deps,
          chunk,
          undefined,
          {
            deferInvalidate: true,
            filterGuard: guard,
          },
          scene,
        )
        if (!outcome.ok) {
          aborted = true
          nextResult = {
            kind: 'failure',
            message: t('maintenance.filter.chunkAborted', {
              moved: totalMoved,
              remaining,
              message: outcome.failure.message,
            }),
          }
          break
        }
        settledAny = true
        totalMoved += outcome.summary.movedCount ?? outcome.summary.successIds.length
        failedCount += outcome.summary.failed.length
        for (const item of outcome.summary.failed) {
          if (!failureReasons.includes(item.error.message)) failureReasons.push(item.error.message)
        }
        offset += chunk.length
        if (mountedRef.current) {
          dispatch({
            type: 'move-progress',
            done: offset,
            total: targetIds.length,
            ids: chunk,
          })
        }
      }

      invalidateIfSettled()

      if (!aborted) {
        if (failedCount > 0) {
          nextResult = {
            kind: 'failure',
            message: t('maintenance.filter.partialFailure', {
              moved: totalMoved,
              failed: failedCount,
              reason: failureReasons[0] ?? '',
            }),
          }
        } else {
          nextResult = { kind: 'notice', message: t('maintenance.filter.done', { count: totalMoved }) }
        }
      }
      if (mountedRef.current) dispatch({ type: 'move-finish', result: nextResult })
    } catch (error) {
      // 通道意外抛错也必须收口，否则 `moving` / `busy` 永不清空、确认框永久卡死；已落盘的分块仍须通知两档刷新。
      invalidateIfSettled()
      if (mountedRef.current) {
        dispatch({
          type: 'move-finish',
          result: {
            kind: 'failure',
            message: t('maintenance.filter.chunkAborted', {
              moved: totalMoved,
              remaining: Math.max(0, targetIds.length - offset),
              message: error instanceof Error ? error.message : String(error),
            }),
          },
        })
      }
    } finally {
      movingRef.current = false
    }
  }

  const toggleItem = (sessionId: string): void => {
    dispatch({ type: 'toggle-item', sessionId })
  }

  const selectAll = (): void => {
    dispatch({ type: 'select-all' })
  }

  const selectNone = (): void => {
    dispatch({ type: 'select-none' })
  }

  return {
    idPrefix,
    titleQuery,
    projectQuery,
    idleDays,
    activityAfter,
    activityBefore,
    minSizeMb,
    unownedOnly,
    archivedOnly,
    hasCondition,
    hasAnyValue,
    idleDaysInvalid,
    minSizeInvalid,
    dateRangeInvalid,
    validationError,
    scanning,
    busy,
    report,
    corpusMissing,
    scanFailure,
    confirmOpen,
    excludedIds,
    truncated,
    selectedCount,
    affectedCount,
    followingIds,
    ownedCount,
    moving,
    movingIds,
    resultNotice,
    resultFailure,
    setIdPrefix: (next) => patchCriteria({ idPrefix: next }),
    setTitleQuery: (next) => patchCriteria({ titleQuery: next }),
    setProjectQuery: (next) => patchCriteria({ projectQuery: next }),
    setIdleDays: (next) => patchCriteria({ idleDays: next }),
    setActivityAfter: (next) => patchCriteria({ activityAfter: next }),
    setActivityBefore: (next) => patchCriteria({ activityBefore: next }),
    setDateRange: (after, before) => patchCriteria({ activityAfter: after, activityBefore: before }),
    clearDates: () => patchCriteria({ activityAfter: '', activityBefore: '' }),
    normalizeDates,
    setMinSizeMb: (next) => patchCriteria({ minSizeMb: next }),
    toggleUnownedOnly: () => toggleCriteria('unownedOnly'),
    toggleArchivedOnly: () => toggleCriteria('archivedOnly'),
    resetFilters,
    runScan,
    toggleItem,
    selectAll,
    selectNone,
    openConfirm: () => {
      dispatch({ type: 'open-confirm' })
    },
    closeConfirm: () => {
      dispatch({ type: 'close-confirm' })
    },
    runMove,
  }
}
