/**
 * 「按条件移入回收站」的状态机（从 `filter-move.tsx` 抽出，由面板壳上的 `useMaintenancePanel` 持有）：
 * 切去其他维护项或切回「回收站 / 归档」再回来时保留输入条件、预览结果、勾选与提示；
 * 全程纯手动，挂载与切档均零请求。
 */
import { useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { assertNever } from '../../../shared/assert-never.js'
import type { FilterPreviewWire } from '../../../shared/wire.js'
import { hasUsableIdPrefix } from '../../../shared/id-prefix.js'
import { foldCoveredRoots } from '../../../shared/filter-roots.js'
import type { Translate } from '../../lib/copy.js'
import type { SessionDeleteRemote } from '../../api/remote.js'
import { createLatestWins } from '../../state/value-store.js'
import { invalidateArchive } from '../../state/archive-store.js'
import { invalidateTrash } from '../../state/trash-store.js'
import { moveSessionsFromMaintenance } from '../write/index.js'
import { useClientScene } from '../../scene.js'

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
  readonly affectedCount: number
  readonly followingIds: ReadonlySet<string>
  readonly ownedCount: number
  readonly moving: { readonly done: number; readonly total: number } | null
  readonly movingIds: readonly string[]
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

interface FilterMoveState {
  readonly idPrefix: string
  readonly titleQuery: string
  readonly unownedOnly: boolean
  readonly archivedOnly: boolean
  readonly preview: PreviewState
  readonly result: ResultState
}

type FilterMoveAction =
  | { readonly type: 'set-id-prefix'; readonly next: string }
  | { readonly type: 'set-title-query'; readonly next: string }
  | { readonly type: 'toggle-unowned' }
  | { readonly type: 'toggle-archived' }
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
  unownedOnly: true,
  archivedOnly: false,
  preview: { kind: 'idle' },
  result: { kind: 'none' },
}

function reduceFilterMove(state: FilterMoveState, action: FilterMoveAction): FilterMoveState {
  switch (action.type) {
    case 'set-id-prefix':
      return { ...state, idPrefix: action.next, preview: { kind: 'idle' } }
    case 'set-title-query':
      return { ...state, titleQuery: action.next, preview: { kind: 'idle' } }
    case 'toggle-unowned':
      return { ...state, unownedOnly: !state.unownedOnly, preview: { kind: 'idle' } }
    case 'toggle-archived':
      return { ...state, archivedOnly: !state.archivedOnly, preview: { kind: 'idle' } }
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

  const { idPrefix, titleQuery, unownedOnly, archivedOnly, preview, result } = state
  const hasCondition = hasUsableIdPrefix(idPrefix) || titleQuery.trim() !== '' || unownedOnly || archivedOnly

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

  const setIdPrefix = (next: string): void => {
    if (moving !== null) return
    invalidatePreview()
    dispatch({ type: 'set-id-prefix', next })
  }

  const setTitleQuery = (next: string): void => {
    if (moving !== null) return
    invalidatePreview()
    dispatch({ type: 'set-title-query', next })
  }

  const toggleUnownedOnly = (): void => {
    if (moving !== null) return
    invalidatePreview()
    dispatch({ type: 'toggle-unowned' })
  }

  const toggleArchivedOnly = (): void => {
    if (moving !== null) return
    invalidatePreview()
    dispatch({ type: 'toggle-archived' })
  }

  const runScan = async (): Promise<void> => {
    if (!hasCondition || busy || scanningRef.current || movingRef.current) return
    scanningRef.current = true
    const ticket = scanEpoch.issue()
    scanAbortRef.current?.abort()
    const controller = new AbortController()
    scanAbortRef.current = controller
    dispatch({ type: 'scan-start' })
    try {
      const outcome = await deps.filterPreview(
        {
          idPrefix,
          titleQuery,
          unownedOnly,
          archivedOnly,
        },
        controller.signal,
      )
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
  const { affectedCount, ownedCount, followingIds, chunks } = useMemo(() => {
    const followingIds = new Set<string>()
    if (report === null) return { affectedCount: 0, ownedCount: 0, followingIds, chunks: [] }
    if (report.moveScope.kind === 'all')
      return {
        affectedCount: report.moveScope.total,
        ownedCount: report.moveScope.owned,
        followingIds,
        chunks: report.moveScope.chunks,
      }
    const selected = new Set(selectableIds)
    const ownedIds = report.preview
      .filter((row) => row.owned && selected.has(row.sessionId))
      .map((row) => row.sessionId)
    const descendantsByParent = new Map<string, string[]>()
    for (const child of report.moveScope.followers) {
      const activeParents = child.via.filter((id) => selected.has(id))
      if (activeParents.length === 0) continue
      if (selected.has(child.sessionId)) {
        for (const parent of activeParents) {
          const list = descendantsByParent.get(parent)
          if (list === undefined) descendantsByParent.set(parent, [child.sessionId])
          else list.push(child.sessionId)
        }
        continue
      }
      followingIds.add(child.sessionId)
      if (child.owned) ownedIds.push(child.sessionId)
    }
    const submitIds = foldCoveredRoots(selectableIds, descendantsByParent)
    const submitSet = new Set(submitIds)
    const coveredIds = selectableIds.filter((id) => !submitSet.has(id))
    return {
      affectedCount: selected.size + followingIds.size,
      ownedCount: ownedIds.length,
      followingIds,
      chunks:
        submitIds.length === 0
          ? []
          : [{ ids: submitIds, guard: { extraIds: [...coveredIds, ...followingIds], ownedIds } }],
    }
  }, [report, selectableIds])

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
    let nextResult: ResultState = { kind: 'none' }

    try {
      let offset = 0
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

      if (settledAny) {
        invalidateTrash(scene)
        invalidateArchive(scene)
      }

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
    affectedCount,
    followingIds,
    ownedCount,
    moving,
    movingIds,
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
      dispatch({ type: 'open-confirm' })
    },
    closeConfirm: () => {
      dispatch({ type: 'close-confirm' })
    },
    runMove,
  }
}
