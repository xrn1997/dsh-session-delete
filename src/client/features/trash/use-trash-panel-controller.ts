/**
 * 回收站面板状态机：孩子视图、窄档下钻、失效重读，以及确认后的恢复/批量/清空；选中面走
 * `use-panel-selection.ts`，详情读路归 `use-trash-detail-reader.ts`。
 * 关键判据：失效通告与挂载都只触发 reload()（节奏归 `use-gated-refresh.ts`）；动作成功必须在同一趟里
 * 丢详情账本；back() 先收孩子视图、再收下钻，不碰焦点；失败原文不翻译。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useClientScene } from '../../scene.js'
import { sameTrashGroup } from '../../state/trash-snapshot.js'
import { purgeFromPanel, restoreFromPanel, type BusyGate, type WriteOutcome } from '../write/index.js'
import { type SessionDeleteRemote, type TrashDetailLike, type TrashEntryLike } from '../../api/remote.js'
import { SESSION_DELETE_CODES, type SegmentNotesWire, type TrashEntryWire } from '../../../shared/wire.js'
import { useTrashDetailReader } from '../detail/index.js'
import { useTrashRevision } from '../../state/trash-store.js'
import { useGatedRefresh } from '../../state/use-gated-refresh.js'
import { useLatest } from '../../state/value-store.js'
import { usePanelSelection } from './use-panel-selection.js'
import type { ChildOpenOutcome, PanelTabController } from './use-panel-tab.js'
import { usePanelDetailCore, type PanelNavFacts } from './use-panel-detail-core.js'
import type { PanelReadOutcome } from './use-panel-list-read.js'
import { rowsOf, type TrashQuery } from './use-trash-query.js'

/** 待确认的动作：一条、整个回收站、或多选一批（`ids` 已按清单顺序排好）；类型归状态机。 */
type TrashRequest =
  | { kind: 'entry'; entry: TrashEntryLike }
  | { kind: 'all' }
  | { kind: 'entries' | 'restore'; ids: readonly string[]; selectionCode?: string | undefined }

/** 打开时冻结整组，确认、进度和写入共用这一份。 */
export type PendingAction = { readonly entries: readonly TrashEntryLike[] } & (
  | { readonly kind: 'all'; readonly revision: string }
  | { readonly kind: 'entry' | 'entries' | 'restore'; readonly selectionCode?: string }
)

/**
 * 控制器要的面：`query` 取清单、`reload`、清空与附件读数上屏；`ordered` 是屏幕上的顺序。
 * 输入的引用**不需稳定**：reload 回调经 `useLatest` 读最新那一份（判据住 `state/value-store.ts`）。
 */
export interface TrashPanelControllerInput {
  /** `progress` 不在这里读：slice 按「自己读或向下转发的」收——座位吃 `OneShotDeps`（含认领轮询那一格）。 */
  deps: Pick<SessionDeleteRemote, 'detail' | 'entry' | 'applyOutcomes' | 'progress'>
  gate: BusyGate
  query: Pick<TrashQuery, 'list' | 'reload' | 'emptyTrash' | 'refreshAfterWrite'>
  ordered: readonly TrashEntryLike[]
  canAutoSelect: boolean
  /** 宽档（左右两栏）为真：**没有 drill 的选中**也读详情；窄档给 false——方向键只移选中，详情栏并不在眼前。
   *  它只管选中这一条路：焦点停留 ≥150ms 的意图预取仍会热身读一次。 */
  readOnPick?: boolean
  /** 回收站档是否在眼前：不活动只记失效（修订号），不读清单。 */
  active: boolean
}

export interface TrashPanelController extends PanelTabController<TrashEntryLike, TrashEntryWire, TrashDetailLike> {
  readonly selectedId: string | null
  /** 正在看哪个孩子（离清单的详情导航态；null = 看清单选中那条）；单级是设计。 */
  readonly childView: TrashEntryWire | null
  readonly drilled: boolean
  readonly pending: PendingAction | null
  /** 下面是面板会**摘下来转交**的动作：属性声明而不是方法简写，实现体都不读 `this`——隐式 `this` 会让
   *  `unbound-method` 把转交报成可疑。 */
  select: (entry: TrashEntryLike, options?: { drill?: boolean }) => Promise<void>
  /** 收掉窄档下钻与孩子视图（选中不动）：清空检索还原「原来在清单」时不能只靠 `select`。 */
  clearDrill: () => void
  /** 「其他」移入后更新计数、管理前核对条目：返回本次重读落在哪一支，供调用方 await 核对结果。 */
  reloadFromIntegrations: () => Promise<PanelReadOutcome<TrashEntryLike, string | null> | null>
  /** 只收选中（不动下钻位）：检索前没有选中时还原成清单。 */
  drop: () => void
  /** 只热身、不改选中：hover / focus 时把详情读进账本与首帧快照。 */
  prefetch: (entry: TrashEntryLike) => void
  /** 检索期间暂停把选中写进跨挂载快照：检索的临时选中不该在面板重开后冒充「上次看的那条」。 */
  setSnapshotPaused: (paused: boolean) => void
  request: (action: TrashRequest) => void
  cancelPending: () => void
  /** 单条恢复完成后重读清单，失败原因保留在对应行。 */
  restore: (entry: TrashEntryLike) => Promise<void>
  confirmPending: () => Promise<SegmentNotesWire | undefined>
}

export function useTrashPanelController(input: TrashPanelControllerInput): TrashPanelController {
  const { deps, gate, query, ordered, canAutoSelect, active } = input
  const scene = useClientScene()
  const readOnPick = input.readOnPick ?? true
  const { list, reload, emptyTrash, refreshAfterWrite } = query
  const entries = rowsOf(list)
  const emptyRevision = list.status === 'ready' ? list.revision : null
  const readEntry = deps.entry
  /** 孩子打开请求的代次与它发起时的选中行：换行 / 收孩子后晚到的结果不许回写。 */
  const childOpenRef = useRef(0)
  const selectedIdRef = useRef<string | null>(null)

  /** 首帧快照只在挂载时读一次：选中从它起步，之后由成功读数写回。 */
  const [initialSnapshot] = useState(() => scene.snapshot.read())

  /**
   * 选中面（`use-panel-selection.ts` 的回收站那一台）：选中行、清单换版清场、宽档自动选中、失败落点。
   */
  const selection = usePanelSelection<TrashEntryLike>({
    rows: entries,
    idOf: (entry) => entry.id,
    ordered,
    canAutoSelect,
    // 挂载时只读一次首帧快照：选中行与详情一起续上，回来第一帧就是上次的样子。
    initialId: initialSnapshot?.selectedId ?? null,
    // 只移选中（窄档方向键）时 `read:false`：不读详情，详情栏本来也不在眼前。
    onPick: (entry, pickOptions) => {
      if (pickOptions.read) void ensureDetail(entry.id)
    },
    // 那一行被清单收走：丢掉详情账本、作废在飞读数，孩子视图与下钻跟着让位（父让位就没有第二道门）。
    onGone: (entryId) => {
      childOpenRef.current += 1
      scene.snapshot.rowGone(entryId)
      setChildView(null)
      resetReader(entryId)
      setDrilled(false)
    },
  })
  const { selectedId, selected, pick, clearRowFailures, setRowFailures } = selection
  selectedIdRef.current = selectedId
  /** 详情主体可以离清单：孩子视图开着时画的是孩子，`selectedId` 仍指着父行（ADR-0029）。 */
  const [childView, setChildView] = useState<TrashEntryWire | null>(null)
  const [drilled, setDrilled] = useState(false)
  const [snapshotPaused, setSnapshotPaused] = useState(false)
  /** 只收视图态（孩子视图 + 下钻），选中交给 `select` / `drop`：清空检索的两条还原路径各用一半。 */
  const clearDrill = useCallback((): void => {
    childOpenRef.current += 1
    setChildView(null)
    setDrilled(false)
  }, [])
  const [pending, setPending] = useState<PendingAction | null>(null)
  /** 失效重读的载体：`reload` 经 `useLatest` 读最新那一份（判据住 `state/value-store.ts`），失效 effect 只认 `revision`。 */
  const refreshers = useLatest({ reload })

  /** 详情现在画谁：孩子视图开着就是孩子，否则是清单选中那条（孩子不在清单里，selectedId 不动）。 */
  const subject: TrashEntryWire | null = childView ?? selected
  /** 「上一条详情还在不在清单里」的判据：保持（holding）只在它仍可见时成立。 */
  const present = useCallback(
    (entryId: string): boolean => (entries ?? []).some((entry) => entry.id === entryId),
    [entries],
  )
  /** 详情读路：账本 / 在飞 / 失败 / 保持 / 分页都住 `use-trash-detail-reader.ts`。 */
  const reader = useTrashDetailReader({
    deps,
    subject,
    topLevel: childView === null,
    present,
    // 窄档只移选中时不自动补读；下钻 / 点行 / 重试仍显式读（焦点预取照样热身）。
    // 删除成功后到清单重读完成之间，选中可能仍指向旧行。
    autoRead: !gate.busy && (readOnPick || drilled),
  })
  const {
    detail,
    canNavigate,
    ensure: ensureDetail,
    prefetch: prefetchDetail,
    clearOlderFailure,
    reset: resetReader,
    invalidate: invalidateReader,
  } = reader

  useEffect(
    () =>
      scene.snapshot.onInvalidated((ids) => {
        invalidateReader(ids)
        const current = selectedIdRef.current
        if (current !== null && ids.has(current)) {
          childOpenRef.current += 1
          setChildView(null)
        }
      }),
    [scene, invalidateReader],
  )

  // 挂载读一次清单；别处动过回收站时，这一拍再重读。档位不活动只记修订、切回来补一趟。
  // 无主子会话是面板「孤儿会话」档的手动动作（ADR-0099），不在这里顺带扫。
  const revision = useTrashRevision()
  const { markConsumed } = useGatedRefresh({
    active,
    revisions: { trash: revision },
    refresh: () => refreshers.current.reload(),
    policy: { initialDirty: true },
  })
  const reloadFromIntegrations = useCallback(() => {
    markConsumed({ trash: scene.trashRevisions.read() })
    return reload()
  }, [markConsumed, scene, reload])

  // 选中行写进快照：面板卸载再挂载时先画这一行。`entries` 一起进依赖：清单从 unknown 恢复时快照刚
  // 被重建，只盯 `selectedId` 会让这一次恢复永远不写回。
  useEffect(() => {
    if (snapshotPaused) return
    if (selectedId !== null && entries !== null && !entries.some((entry) => entry.id === selectedId)) return
    scene.snapshot.noteSelection(selectedId)
  }, [selectedId, entries, scene, snapshotPaused])

  // 同名条目可能已经离站再移入。刷新不得把开框时的授权转交给新版或新加入的组。
  useEffect(() => {
    if (!pending || gate.busy) return
    const current = new Map(entries?.map((entry) => [entry.id, entry]))
    if (
      (pending.kind === 'all' && current.size !== pending.entries.length) ||
      pending.entries.some((row) => !sameTrashGroup(row, current.get(row.id)))
    )
      setPending(null)
  }, [gate.busy, entries, pending])

  /**
   * 选一条：窄档点行 = 选中并下钻；方向键 = 只移选中；宽档右栏常驻，选中即读。选清单行就是回清单。
   */
  const select = useCallback(
    async (entry: TrashEntryLike, options: { drill?: boolean } = {}): Promise<void> => {
      childOpenRef.current += 1
      setChildView(null)
      if (options.drill === true) setDrilled(true)
      await pick(entry, { read: options.drill === true || readOnPick })
    },
    [pick, readOnPick],
  )

  const openChild = useCallback(
    async (childId: string, signal?: AbortSignal): Promise<ChildOpenOutcome> => {
      // 保持期的上屏槽属于上一条：键盘/合成事件仍可能到这里，放进来的话孩子导航面会把
      // A 的分页读到 B 上，所以这一帧不接受导航（判据问 `canNavigate`）。
      if (!canNavigate || signal?.aborted) return { kind: 'blocked' }
      const request = childOpenRef.current + 1
      childOpenRef.current = request
      const parentId = selectedIdRef.current
      // 父详情摘要只是快路径：摘要被条数闸裁掉的孩子 / 父详情还没读完时，按 id 从清册补行。
      const kids = detail.kind === 'ready' ? detail.detail.subagents : undefined
      let child = kids?.find((candidate) => candidate.id === childId)
      if (child === undefined) {
        const outcome = await (signal === undefined ? readEntry(childId) : readEntry(childId, signal))
        if (signal?.aborted) return { kind: 'blocked' }
        if (childOpenRef.current !== request || selectedIdRef.current !== parentId) return { kind: 'blocked' }
        if (!outcome.ok) {
          return outcome.failure.code === SESSION_DELETE_CODES['trash-empty']
            ? { kind: 'missing' }
            : { kind: 'failed', message: outcome.failure.message }
        }
        child = outcome.value
      }
      if (signal?.aborted || childOpenRef.current !== request || selectedIdRef.current !== parentId) {
        return { kind: 'blocked' }
      }
      // 搜索结果可能已经过期：清册行不属于当前父组时不冒充它的孩子。
      if (child.parentEntryId !== parentId) return { kind: 'missing' }
      scene.snapshot.trackChild(parentId, child.id)
      setChildView(child)
      await ensureDetail(child.id)
      return { kind: 'opened' }
    },
    [canNavigate, detail, ensureDetail, readEntry, scene],
  )

  // 清单换版清场与宽档自动选中住 `use-panel-selection.ts`（layout 阶段）；本地只接 `onGone`。

  // 宽档没有下钻：拖宽后收掉残留的 `drilled`，缩回去时不至于停在详情页；不改选中、不清详情。
  useEffect(() => {
    if (canAutoSelect && drilled) setDrilled(false)
  }, [canAutoSelect, drilled])

  /**
   * 孩子视图的收口：状态仍在本控制器（ADR-0060 第 4 条），收尾顺序、返回两程与导航面共用
   * `use-panel-detail-core.ts`。
   */
  const parentTitle = useCallback((row: TrashEntryLike): string => row.title, [])
  /** 导航面：回收站的六格判据装在自己身上，装配线只读 `nav`。 */
  const nav: PanelNavFacts<TrashEntryLike> = {
    activeId: selectedId,
    drilled,
    select,
    detailMountedNarrow: drilled && selected !== null,
  }
  /** 共有面（详情 / 孩子收口 / 分页守卫 / 预取 / 导航）只装一份。 */
  const core = usePanelDetailCore<TrashEntryLike, TrashEntryWire, TrashEntryWire, TrashDetailLike>({
    gate,
    selection,
    idOf: (entry: TrashEntryLike): string => entry.id,
    reader,
    childView,
    setChildView,
    parentTitle,
    openChild,
    prefetchChild: (id) => {
      if (selectedId === null) return
      scene.snapshot.trackChild(selectedId, id)
      prefetchDetail(id)
    },
    onClose: () => {
      childOpenRef.current += 1
      clearOlderFailure()
    },
    backWithoutChild: () => {
      setDrilled(false)
    },
    nav,
  })

  const request = useCallback(
    (action: TrashRequest): void => {
      if (!entries?.length) return
      if (action.kind === 'all') {
        if (!emptyRevision) return
        setPending({ kind: 'all', entries, revision: emptyRevision })
      } else if (action.kind === 'entry') {
        if (action.entry.purgeRevision === null) return
        setPending({ kind: 'entry', entries: [action.entry] })
      } else {
        const byId = new Map(entries.map((row) => [row.id, row]))
        const selected = action.ids.map((id) => byId.get(id))
        if (!selected.length || !selected.every((row): row is TrashEntryLike => row !== undefined)) return
        if (action.kind === 'entries' && selected.some((row) => row.purgeRevision === null)) return
        setPending({
          kind: action.kind,
          entries: selected,
          ...(action.selectionCode ? { selectionCode: action.selectionCode } : {}),
        })
      }
    },
    [entries, emptyRevision],
  )
  const cancelPending = useCallback((): void => {
    setPending(null)
  }, [])

  /**
   * 单条恢复：整趟交给面板恢复座位，**这一行的失败落点也一并交进去**；被挡回时同样已清。成功要丢详情
   * 账本 + 重读清单（账本不失效会摆出上一世的正文），失败也重读（组回滚可能自己失败）。
   */
  const restore = useCallback(
    async (entry: TrashEntryLike): Promise<void> => {
      const run = await restoreFromPanel({
        deps,
        ids: [entry.id],
        single: true,
        entries,
        gate,
        scene,
        refreshAfterWrite,
        writeSucceeded: (ids) => {
          scene.snapshot.writeSucceeded(ids)
        },
        // 行失败落点：清旧原文 / 铺这一趟的失败都归座位；这里只保留「被挡回那一趟不动界面」这一支。
        failureSink: { clear: clearRowFailures, set: setRowFailures },
      })
      // 被闸挡回的那一趟什么都没跑：这一行的成败由在飞那一趟说（旧原文已清）。
      if (run.kind === 'blocked') return
    },
    [clearRowFailures, deps, entries, gate, refreshAfterWrite, scene, setRowFailures],
  )

  const confirmPending = useCallback(async (): Promise<SegmentNotesWire | undefined> => {
    if (!pending) return undefined
    if (pending.kind === 'all') {
      const run = await emptyTrash(pending.entries, pending.revision)
      if (run.kind !== 'blocked') setPending(null)
      return undefined
    }
    const action = pending.kind === 'restore' ? 'restore' : 'purge'
    const selection = pending.selectionCode ? { selectionCode: pending.selectionCode } : undefined
    const seat = {
      deps,
      entries: pending.entries,
      gate,
      scene,
      refreshAfterWrite: (outcome: WriteOutcome<'purge' | 'restore'>) => {
        setPending(null)
        return refreshAfterWrite(outcome)
      },
      writeSucceeded: (ids: readonly string[]) => scene.snapshot.writeSucceeded(ids),
      failureSink: { clear: clearRowFailures, set: setRowFailures },
    }
    const run =
      action === 'purge'
        ? await purgeFromPanel({ ...seat, ...selection })
        : await restoreFromPanel({ ...seat, guard: selection, ids: pending.entries.map((row) => row.id) })
    return run.kind === 'ran' && run.value.ok ? run.value.summary.segmentNotes : undefined
  }, [clearRowFailures, deps, emptyTrash, gate, pending, refreshAfterWrite, scene, setRowFailures])

  return {
    ...core,
    selectedId,
    clearDrill,
    reloadFromIntegrations,
    setSnapshotPaused,
    drilled,
    pending,
    select,
    request,
    cancelPending,
    restore,
    confirmPending,
  }
}
