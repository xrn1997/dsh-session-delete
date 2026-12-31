/**
 * 「其他」档控制器：清单读数、筛选、版本过期、管理跳转核对与迁移 / 写进度。
 * 视图只负责渲染；重读交接用 `await reloadTrash()` 拿本次结果，不再轮询清单刷新态。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { IntegrationSourceWire, TrashRowWire } from '../../../shared/wire.js'
import { applyFitsRequest } from '../../api/remote.js'
import type { TrashEntryLike } from '../../api/remote.js'
import type { Translate } from '../../lib/copy.js'
import { useClientScene } from '../../scene.js'
import { writeDetail } from '../../state/detail-ledger.js'
import { useGatedRefresh } from '../../state/use-gated-refresh.js'
import { useLatest } from '../../state/value-store.js'
import type { BusyGate } from '../write/index.js'
import { deleteSessionsFromBatch, useWriteProgress } from '../write/index.js'
import { useIntegrationList } from './integration-list.js'
import {
  associationCounts,
  CLEAR_FILTERS,
  integrationGroups,
  matchTrashGroup,
  moveId,
  visibleGroups,
  type Group,
} from './integration-rows.js'
import type { TrashPanelDeps } from './trash-panel.js'
import type { PanelReadOutcome } from './use-panel-list-read.js'
import { usePanelListRead } from './use-panel-list-read.js'

export interface IntegrationSummary {
  count: number | null
  canCollapse: boolean
}

interface ListMeta {
  revision: string
  trash: number
  archive: number
}

export interface IntegrationsControllerInput {
  readonly deps: TrashPanelDeps
  readonly gate: BusyGate
  readonly wide: boolean
  readonly scope: RefObject<HTMLElement | null>
  readonly reloadTrash: () => Promise<PanelReadOutcome<TrashEntryLike, string | null> | null>
  readonly onManage: (ids: readonly string[], first: TrashRowWire) => void
  readonly t: Translate
}

export function useIntegrationsController(input: IntegrationsControllerInput) {
  const { deps, gate, wide, scope, reloadTrash, onManage, t } = input
  const scene = useClientScene()
  const trash = scene.trashRevisions.use()
  const archive = scene.archiveRevisions.use()
  const [failures, setFailures] = useState<ReadonlyMap<string, string>>(new Map())
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map())
  const rememberTitle = useCallback((key: string, title: string) => {
    setTitles((current) => {
      if (current.get(key) === title) return current
      const next = new Map(current)
      writeDetail(next, key, title)
      return next
    })
  }, [])
  const [filters, setFilters] = useState(CLEAR_FILTERS)
  const filterToggleRef = useRef<HTMLButtonElement>(null)
  const [pending, setPending] = useState<readonly Group[] | null>(null)
  const [managing, setManaging] = useState(false)
  const [manageError, setManageError] = useState<string | null>(null)
  const manageSeq = useRef(0)
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  const latest = useLatest({ gateBusy: gate.busy, onManage, t })
  const { state, refreshing, reload } = usePanelListRead<IntegrationSourceWire, ListMeta>({
    read: async (signal) => {
      const revisions = { trash: scene.trashRevisions.read(), archive: scene.archiveRevisions.read() }
      const result = await deps.integrations(signal)
      if (!result.ok) return { kind: 'failure', message: result.failure.message }
      return { kind: 'rows', rows: result.value.sources, meta: { ...revisions, revision: result.value.revision } }
    },
    onSuccess: (sources) => {
      setTitles(new Map())
      if (
        (filters.source && !sources.some((source) => source.id === filters.source)) ||
        (filters.group && !integrationGroups(sources).some((group) => group.key === filters.group))
      )
        change(CLEAR_FILTERS)
    },
    onFailure: () => change(CLEAR_FILTERS),
  })
  // 只排首读。宿主修订使勾选过期，不能在用户核对名单时自动替换清单。
  useGatedRefresh({ active: true, revisions: {}, refresh: reload, policy: { initialDirty: true } })
  const list = state.status === 'ready' ? state : null
  const stale = list !== null && (list.meta.trash !== trash || list.meta.archive !== archive)
  const groups = useMemo(() => (list ? integrationGroups(list.rows) : []), [list])
  const counts = useMemo(() => associationCounts(groups), [groups])
  const searchTitles = filters.query && !filters.exact ? titles : undefined
  const { visible, rows, unique, options } = useMemo(
    () => visibleGroups(groups, filters, searchTitles),
    [groups, filters, searchTitles],
  )
  const hasRows = counts.size > 0
  const split = wide && hasRows
  const { ids, guard, tooLarge } = useMemo(() => {
    if (!pending || !list) return { ids: [], guard: undefined, tooLarge: false }
    const ids = [...new Set(pending.flatMap((group) => group.targets.map((row) => row.sessionId)))]
    const guard = {
      extraIds: [],
      ownedIds: ids,
      integrationRevision: list.meta.revision,
      integrationGroups: pending.map((group) => group.id),
    }
    return { ids, guard, tooLarge: !applyFitsRequest('delete', ids, guard) }
  }, [pending, list])
  const progress = useWriteProgress(deps, { action: 'delete', ids }, pending !== null && gate.busy)
  const readBlocked = refreshing || gate.busy || managing
  const writeBlocked = readBlocked || stale
  const browser = useIntegrationList({ rows, groups: visible, split, scope, readBlocked, writeBlocked })
  const { selection, selected, detailMounted } = browser
  const { selectMode, checkedRows, exitSelect } = selection
  const hasChoices = rows.some((item) => moveId(item) !== null)
  useLayoutEffect(() => {
    if (selectMode && !hasChoices) exitSelect()
  }, [selectMode, hasChoices, exitSelect])
  const canCollapse = split && !selectMode && selected !== undefined
  const count = list ? counts.size : null

  function change(next: typeof CLEAR_FILTERS) {
    manageSeq.current += 1
    setManaging(false)
    setManageError(null)
    setPending(null)
    setFilters(next)
    selection.resetGroups()
    browser.reset()
  }

  function resetFilters() {
    change(CLEAR_FILTERS)
    filterToggleRef.current?.focus()
  }

  function refresh() {
    manageSeq.current += 1
    setManaging(false)
    setManageError(null)
    setPending(null)
    setFailures(new Map())
    browser.reset()
    void reload()
  }

  function confirmSelected() {
    if (writeBlocked || !checkedRows.length) return
    setPending(checkedRows.map(({ group }) => group))
  }

  /** 核对整组是否仍在回收站：await 本次重读结果再决定跳转 / 报错，不依赖刷新态轮询。 */
  async function manage(group: Group): Promise<void> {
    setManageError(null)
    const seq = ++manageSeq.current
    setManaging(true)
    try {
      const outcome = await reloadTrash()
      if (!aliveRef.current || seq !== manageSeq.current) return
      if (outcome === null) return
      if (outcome.kind === 'rows') {
        const currentStale =
          list !== null &&
          (list.meta.trash !== scene.trashRevisions.read() || list.meta.archive !== scene.archiveRevisions.read())
        const match = matchTrashGroup(group, outcome.rows)
        if (match && !currentStale && !latest.current.gateBusy) latest.current.onManage(match.ids, match.first)
        else setManageError(latest.current.t('integrations.manageChanged'))
        return
      }
      setManageError(outcome.kind === 'failure' ? outcome.message : latest.current.t('integrations.manageChanged'))
    } finally {
      if (aliveRef.current && seq === manageSeq.current) setManaging(false)
    }
  }

  async function move() {
    if (!guard || writeBlocked || tooLarge || !ids.length) return
    const run = await deleteSessionsFromBatch(
      deps,
      ids,
      gate,
      undefined,
      () => {
        // 刷新期间不占用写闸，撤销横幅可立即使用。
        if (aliveRef.current) refresh()
      },
      scene,
      guard,
    )
    if (run.kind === 'blocked') return
    // 不从回执数推算清册总数。只要有条目落地，即使中途切走页签也须重读一次更新回收站角标。
    if (run.value.size < ids.length) void reloadTrash()
    if (!aliveRef.current) return
    setFailures(run.value)
    if (run.value.size === 0) {
      // 这些筛选会让刚入站的对话消失；保留其他条件，重读后仍可直接核对同一组。
      exitSelect()
      setFilters((current) =>
        ['movable', 'session', 'external'].includes(current.status) ? { ...current, status: '' } : current,
      )
    }
  }

  return {
    deps,
    state,
    refreshing,
    list,
    stale,
    groups,
    counts,
    visible,
    rows,
    unique,
    options,
    hasRows,
    split,
    filters,
    change,
    resetFilters,
    refresh,
    reload,
    pending,
    setPending,
    confirmSelected,
    managing,
    manageError,
    manage,
    move,
    failures,
    titles,
    rememberTitle,
    ids,
    guard,
    tooLarge,
    progress,
    readBlocked,
    writeBlocked,
    browser,
    selection,
    selected,
    selectMode,
    detailMounted,
    hasChoices,
    canCollapse,
    count,
    filterToggleRef,
    checkedRows,
    exitSelect,
  }
}
