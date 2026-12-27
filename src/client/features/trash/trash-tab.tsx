/**
 * 回收站档：adapter（两档差异的回收站那一半）+ 本档视图件（清单行读数 / 详情投影 / 页脚）；工具行与检索接线
 * 由 `PanelTabShell` 统一。装配线住 `use-panel-tab.ts`，四格版面住 `panel-tab.tsx`；判据与 DOM 身份不变。
 */
import { useCallback, useEffect, useMemo, useRef, type ReactElement, type ReactNode, type RefObject } from 'react'
import { TRASH_DIR_LABEL, type SearchPreviewWire, type TrashEntryWire } from '../../../shared/wire.js'
import { useClientScene } from '../../scene.js'
import type { Translate } from '../../lib/copy.js'
import { absoluteText, minuteBucket, unitWord } from '../../lib/copy.js'
import { fileSizeText, relativeTime } from '../../lib/format.js'
import {
  IconDriveOutlineRegular,
  IconImportOutlineRegular,
  IconRestoreOutlineRegular,
  IconTrashOutlineRegular,
} from '../../ui/icons.js'
import { Button } from '../../ui/Button.js'
import { Tooltip } from '../../ui/Tooltip.js'
import { TrashDetail } from './trash-detail.js'
import type { TrashDetailLike } from '../../api/remote.js'
import type { TrashEntryLike } from '../../api/remote.js'
import { rowsOf, useTrashQuery, type TrashQuery } from './use-trash-query.js'
import { useTrashPanelController, type TrashPanelController } from './use-trash-panel-controller.js'
import { groupRows, type GroupKeys } from '../../ui/trash-view.js'
import { QUIET_DANGER } from '../../ui/recipe.js'
import { ListEmpty, ListLoading, ListNotice, SessionList, type ListDom, type SessionRowView } from './session-list.js'
import {
  usePanelTab,
  type PanelTab,
  type PanelTabAdapter,
  type PanelTabContext,
  type PanelTabControllerContext,
} from './use-panel-tab.js'
import {
  PANEL_FOOTER_STYLE,
  PanelTabShell,
  SELECTION_BAR_STYLE,
  SelectionFooterLead,
  type PanelTabFrameLayout,
} from './panel-tab.js'
import { withKeyHint } from '../../ui/selection-keys.js'
import { SearchPreview, type BodyResultRow, type SearchInputRef } from '../search/index.js'
import type { PanelTabDeps } from './use-panel-tab.js'
import { restorePersistOf, type TabSearch, type TabSearchSpec } from './use-tab-search.js'
import { PurgeSelectionDialog } from './purge-selection-dialog.js'
import { usePendingPurgeImport } from './use-pending-purge-import.js'

/** 回收站相对宿主**数据根**的位置。**不写 `~/.dsh/`**：数据根可以是 `$DSH_HOME` 指的别处；
 *  字面量住 `shared/wire.ts` 的 `TRASH_DIR_LABEL`（ADR-0003）。 */
const TRASH_DIR = TRASH_DIR_LABEL

const TRASH_LIST_DOM: ListDom = { kind: 'trash', idAttr: 'data-entry-id' }

/** 这一档的语料名：检索状态机与取数都投影它，不在两处各写一个 `'trash'` 字面量。 */
const TAB_SCOPE = 'trash' as const

const entryIdOf = (entry: TrashEntryWire): string => entry.id

/** 回收站档的分组键：组内删除时间倒序、组间工作区序位、工作区已删的归「未分组」。两种排序方式共用。 */
const TRASH_GROUP_KEYS: GroupKeys<TrashEntryLike> = {
  timeOf: (entry) => entry.deletedAt,
  projectDirOf: (entry) => entry.projectDir,
  rankOf: (entry) => entry.projectRank,
  // 原工作区已被删掉的条目直接归入「未分组」组（沉底）；行上不再挂一句提示。
  ungroupedOf: (entry) => entry.workspaceMissing === true,
}

/** 行那句「3小时前移入回收站」：整句模板住字典（两种语言各钉语序），单位词走 `unitWord` / `relativeTime`；
 *  `now` 桶不套模板。 */
function deletedAgo(at: number, now: number, t: Translate): string {
  const { unit, n } = relativeTime(at, now)
  return unit === 'now' ? t('trash.row.deletedNow') : t('trash.row.deletedAgo', { n, unit: unitWord(unit, t) })
}

function useTrashTabQuery(ctx: PanelTabContext): TrashQuery {
  return useTrashQuery({ deps: ctx.deps, t: ctx.t, gate: ctx.gate })
}

function useTrashTabController(ctx: PanelTabControllerContext<TrashQuery, TrashEntryLike>): TrashPanelController {
  return useTrashPanelController({
    deps: ctx.deps,
    gate: ctx.gate,
    query: ctx.query,
    ordered: ctx.ordered,
    canAutoSelect: ctx.canAutoSelect,
    readOnPick: ctx.split,
    active: ctx.active,
  })
}

export const TRASH_TAB_ADAPTER: PanelTabAdapter<
  TrashQuery,
  TrashEntryLike,
  TrashEntryWire,
  TrashDetailLike,
  TrashPanelController
> = {
  dom: TRASH_LIST_DOM,
  idOf: entryIdOf,
  viewOf: (query) => ({ rows: rowsOf(query.list), refreshing: query.refreshing }),
  groupsOf: (rows, t, mode) => groupRows(rows, t, TRASH_GROUP_KEYS, mode),
  useQuery: useTrashTabQuery,
  useController: useTrashTabController,
}

export type TrashPanelTab = PanelTab<TrashQuery, TrashEntryLike, TrashEntryWire, TrashDetailLike, TrashPanelController>

/**
 * 进入检索前的视图态。`childId` 必须一起存：检索前在看孩子视图时，只还原父行会把那层详情丢掉。
 * 值的主人只有 `use-tab-search.ts`；面板壳的 ref 只是跨卸载的持久位置。
 */
export interface TrashSearchView {
  readonly entry: TrashEntryLike | null
  readonly drilled: boolean
  readonly childId: string | null
}

export interface TrashTabViewProps {
  readonly tab: TrashPanelTab
  readonly layout: PanelTabFrameLayout
  /** 检索两段要从这里取；面板壳把同一份 deps 交下来（与装配线同源，不另造一份通道）。 */
  readonly deps: PanelTabDeps
  /** 受控查询串与输入框 ref：两档共用一个检索框，查询归面板壳。 */
  readonly searchQuery: string
  readonly onSearchQuery: (next: string) => void
  readonly searchInputRef: SearchInputRef
  /** 跨卸载的持久位置（切档往返时视图卸载，值本身住检索接线那一层）。 */
  readonly searchRestoreRef: RefObject<TrashSearchView | null>
  readonly t: Translate
}

/** 回收站档的四格视图：清单、详情、页脚（「不自动过期」+ 清空 / 批量两颗）住本文件；工具行（折叠 / 多选）与检索接线由 `PanelTabShell` 统一。 */
export function TrashTabView({
  tab,
  layout,
  deps,
  searchQuery,
  onSearchQuery,
  searchInputRef,
  searchRestoreRef,
  t,
}: TrashTabViewProps) {
  const { controller, selection, query, view, previewRow } = tab
  const scene = useClientScene()
  const entries = view.rows
  const listRows = query.list.status === 'ready' ? query.list.rows : null
  const hasEntries = entries !== null && entries.length > 0

  /** 结果行按组根 id 索引：结果行要通过 `groupId` 取本档的行、标题与动作。 */
  const entriesById = useMemo(() => new Map((entries ?? []).map((entry) => [entry.id, entry])), [entries])
  const titleOf = useMemo(
    () =>
      (groupId: string): string | null => {
        const entry = entriesById.get(groupId)
        if (entry === undefined) return null
        return entry.title === '' ? t('common.untitled') : entry.title
      },
    [entriesById, t],
  )
  /** 还原点跨卸载持久在面板壳；值的主人只有 `use-tab-search.ts` 一个（壳只存不解释）。 */
  const persist = useMemo(() => restorePersistOf(searchRestoreRef), [searchRestoreRef])

  /** 本档的检索特化：其余状态机、多选过滤、通知与快捷键全归 `PanelTabShell`。 */
  const searchSpec: TabSearchSpec<TrashEntryLike, TrashSearchView> = {
    scope: TAB_SCOPE,
    rowOfGroup: (groupId) => entriesById.get(groupId) ?? null,
    titleOfGroup: titleOf,
    select: (entry, drill) => controller.select(entry, { drill }),
    capture: () => ({
      entry: controller.selected,
      drilled: controller.drilled,
      childId: controller.childView?.id ?? null,
    }),
    restore: (saved) => {
      const entry = saved.entry === null ? undefined : entriesById.get(saved.entry.id)
      if (entry === undefined) {
        controller.clearDrill()
        controller.drop()
        return null
      }
      void controller.select(entry, { drill: saved.drilled })
      if (!saved.drilled) controller.clearDrill()
      return saved.childId === null
        ? null
        : { parentId: entry.id, childId: saved.childId, time: null, query: '', expectedQuery: '' }
    },
    persist,
    enterNarrow: () => {
      controller.clearDrill()
    },
    pauseSnapshot: (paused) => {
      controller.setSnapshotPaused(paused)
    },
    childOfTarget: (row, target, query) =>
      target !== null && target.rowId !== row.groupId
        ? { parentId: row.groupId, childId: target.rowId, time: target.time, query, expectedQuery: '' }
        : null,
    childNeedsParentDetail: false,
    detailSubjectId: controller.detail.kind === 'ready' ? controller.detail.subject.id : null,
    selectedId: controller.selectedId,
  }

  /** 行读数的时刻桶：行是 memo 的，分钟粒度与 `relativeTime` 一致，别让每帧的 `Date.now()` 换掉整列读数。 */
  const nowMinute = minuteBucket()
  /** 清单页脚读数：清册快照合计（父 + 在册孩子，ADR-0094）；不递归量盘，文案标「移入时共」。 */
  const totalBytes = (entries ?? []).reduce((sum, entry) => sum + entry.groupBytes, 0)
  /** 页脚 title 里的完整说明：回收站在哪、不自动过期、清空后不可恢复。 */
  const footerNote = t('trash.footer.note', { dir: TRASH_DIR })

  /**
   * 清单列：grid 容器、组头、行壳与三张状态卡住 `session-list.tsx`，这一档只交行读数与动作。
   * 非「有行」的三档各是一块普通内容，不是「空的 grid」；刷新在飞只挂 `aria-busy`。
   */
  const notice =
    query.list.status === 'unknown' ? (
      <ListNotice
        title={t('trash.readFailed')}
        detail={query.list.failure}
        tone="error"
        onRetry={() => {
          void query.reload()
        }}
        retryLabel={t('common.retry')}
      />
    ) : query.list.status === 'loading' ? (
      <ListLoading label={t('trash.loading')} />
    ) : query.list.rows.length === 0 ? (
      <ListEmpty
        icon={<IconTrashOutlineRegular size={20} />}
        title={t('trash.empty.title')}
        hint={t('trash.empty.hint')}
      />
    ) : null

  /** 行读数：`useCallback` 按真实依赖收住，`SessionList` 才敢按行缓存（选中/勾选变化不重算）。 */
  // 行读数只认这几格：拆开取，`rowOf` 的身份才不随整个控制器对象每帧换新（行是 memo 的，见 session-list）。
  const { busy: rowBusy, actionFailure: rowFailures } = controller
  const { select: selectEntry, restore: restoreEntry, request: requestAction } = controller

  const rowOf = useCallback(
    (entry: TrashEntryLike): SessionRowView => {
      const title = entry.title === '' ? t('common.untitled') : entry.title
      const kids = entry.subagentCount ?? 0
      const stranded = entry.strandedSubagents ?? 0
      return {
        id: entry.id,
        title,
        titleTip: entry.title === '' ? null : entry.title,
        meta: [
          deletedAgo(entry.deletedAt, nowMinute, t),
          fileSizeText(entry.sizeBytes),
          // 两个数各说各的：进了回收站的说"含"，还在盘上的说"还剩"——混成一个就是假话
          kids > 0 ? t('trash.row.subagents', { n: kids }) : '',
          stranded > 0 ? t('trash.row.strandedSubagents', { n: stranded }) : '',
        ]
          .filter(Boolean)
          .join(' · '),
        metaTip: absoluteText(entry.deletedAt),
        checkLabel: t('trash.select.row', { title }),
        previewLabel: t('list.select.preview', { title }),
        previewText: t('list.select.previewShort'),
        onPreview: () => {
          previewRow(entry)
        },
        // 恢复/彻底删除的失败原文留在这一行：动作与原因同一行。
        failure: rowFailures[entry.id] ?? (entry.purgeRevision === null ? t('trash.verifyFailed') : null),
        onSelect: () => {
          void selectEntry(entry, { drill: !tab.split })
        },
        // 两颗动作常驻但默认低强调，悬停/聚焦/选中时提亮，窄档常亮（触屏没有 hover）；多选态整排退场由
        // `SessionList` 决定。
        actions: (
          <>
            <button
              type="button"
              className="sd-icon-btn sd-row-action sd-icon-btn-danger"
              title={t('trash.row.purge')}
              aria-label={t('trash.row.purgeOne', { title })}
              disabled={rowBusy || entry.purgeRevision === null}
              onClick={(event) => {
                event.stopPropagation()
                requestAction({ kind: 'entry', entry })
              }}
            >
              <IconTrashOutlineRegular size={14} />
            </button>
            <button
              type="button"
              className="sd-icon-btn sd-row-action"
              title={t('trash.row.restore')}
              aria-label={t('trash.row.restore')}
              disabled={rowBusy}
              onClick={(event) => {
                event.stopPropagation()
                void restoreEntry(entry)
              }}
            >
              <IconRestoreOutlineRegular size={14} />
            </button>
          </>
        ),
      }
    },
    [t, nowMinute, rowFailures, rowBusy, selectEntry, restoreEntry, requestAction, tab.split, previewRow],
  )

  const canImportSelection = scene.capabilities.usePurgeSelection() === true
  const importHandle = usePendingPurgeImport({
    deps,
    query,
    rows: entriesById,
    busy: controller.busy,
    checkedCount: selection.checkedIds.length,
    onSearchClear: () => {
      onSearchQuery('')
    },
    onSelect: (ids, code) => {
      selection.replaceChecked(ids, code)
    },
    t,
  })
  const { close: closeImport, openManual: openManualImport } = importHandle
  // 只在能力从有到无时收框（处理手动开的导入框）；挂载即 false 时可能正带着工具回执直达票，
  // 进场就调 close 会把刚起的重验查码撤掉、票也吞掉。
  const prevCanImportRef = useRef(canImportSelection)
  useEffect(() => {
    const prev = prevCanImportRef.current
    prevCanImportRef.current = canImportSelection
    if (prev && !canImportSelection) closeImport()
  }, [canImportSelection, closeImport])
  const importAction = (compact: boolean): ReactNode =>
    canImportSelection ? (
      <Tooltip label={t('selection.import')} side="bottom">
        <button
          type="button"
          className={compact ? 'sd-icon-btn' : 'sd-tool-text'}
          aria-label={t('selection.import')}
          disabled={controller.busy}
          onClick={openManualImport}
        >
          <IconImportOutlineRegular size={14} />
          {compact ? null : <span>{t('selection.import')}</span>}
        </button>
      </Tooltip>
    ) : null
  const batch = { ids: selection.checkedIds, selectionCode: selection.selectionCode }
  const purgeChecked = () => controller.request({ kind: 'entries', ...batch })
  const restoreChecked = () => controller.request({ kind: 'restore', ...batch })
  /** 「仅看已选 / 显示全部」是清单读法开关，和工具行的「退出多选」同一处，不混进页脚的批量动作。 */
  const reviewAction =
    selection.selectMode && selection.checkedIds.length > 0 ? (
      <button
        type="button"
        className="sd-tool-text"
        onClick={() => {
          onSearchQuery('')
          selection.toggleSelectedOnly()
        }}
      >
        {selection.selectedOnly ? t('list.select.showAll') : t('list.select.onlySelected')}
      </button>
    ) : null

  /**
   * 页脚：非多选态「移入合计 + 清空回收站…」，多选态「三态全选 + 已选 N / M + 隐藏项清理」+ 恢复（主色）+ 彻底删除（红字钮）。
   */
  const footer = !hasEntries ? null : (
    <div style={selection.selectMode ? SELECTION_BAR_STYLE : PANEL_FOOTER_STYLE} title={footerNote}>
      {/* 清单页脚：非多选态是 drive 图标 + 移入时合计，多选态是三态全选 + 已选计数。 */}
      {selection.selectMode ? (
        <SelectionFooterLead selection={selection} t={t} />
      ) : (
        <>
          <span style={{ display: 'inline-flex', flex: 'none', alignItems: 'center' }} aria-hidden="true">
            <IconDriveOutlineRegular size={15} />
          </span>
          <span style={{ minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {t('trash.footer.total', { size: fileSizeText(totalBytes) })}
          </span>
        </>
      )}
      <span style={{ marginLeft: 'auto', flex: 'none', display: 'flex', alignItems: 'center', gap: 8 }}>
        {/* 多选态两颗：恢复（主色 CTA，带确认框）与彻底删除（红色文字钮）；一条没勾时置灰，原因走 Tooltip。 */}
        {selection.selectMode ? (
          <>
            <Tooltip
              label={
                selection.checkedIds.length > 0
                  ? withKeyHint(t('trash.select.restore', { count: selection.checkedIds.length }), 'alt')
                  : t('list.select.needOne')
              }
              side="top"
              portal
            >
              <span>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={selection.checkedIds.length === 0 || controller.busy}
                  onClick={restoreChecked}
                >
                  {t('trash.select.restore', { count: selection.checkedIds.length })}
                </Button>
              </span>
            </Tooltip>
            <Tooltip
              label={
                selection.checkedIds.length > 0
                  ? withKeyHint(t('trash.select.purge', { count: selection.checkedIds.length }), 'run')
                  : t('list.select.needOne')
              }
              side="top"
              portal
            >
              <span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="sd-danger-ghost"
                  style={QUIET_DANGER}
                  disabled={
                    controller.busy || !batch.ids.length || batch.ids.some((id) => !entriesById.get(id)?.purgeRevision)
                  }
                  onClick={purgeChecked}
                >
                  {t('trash.select.purge', { count: selection.checkedIds.length })}
                </Button>
              </span>
            </Tooltip>
          </>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            style={{ color: 'var(--sd-label-secondary)' }}
            disabled={controller.busy || query.list.status !== 'ready' || !query.list.revision}
            onClick={() => controller.request({ kind: 'all' })}
          >
            {t('trash.emptyAll')}
          </Button>
        )}
      </span>
    </div>
  )

  /** 命中预览节点：导航走服务端给的相邻命中下标（会话域事实），不拿「搜索页加载了几条」当边界。 */
  const renderPreview = (
    row: BodyResultRow,
    value: SearchPreviewWire,
    _root: TrashEntryLike,
    search: TabSearch<TrashEntryLike>,
  ): ReactElement => (
    <SearchPreview
      preview={value}
      groupTitle={titleOf(row.groupId) ?? ''}
      fromChild={value.rowId !== row.groupId}
      {...search.previewActions(row, value)}
      onOpenDetail={() => {
        search.onOpenDetail(row)
      }}
      failure={controller.actionFailure[row.groupId] ?? null}
      {...(tab.split
        ? {}
        : {
            onBack: () => {
              controller.back()
            },
          })}
      onRestore={() => {
        const root = entriesById.get(row.groupId)
        if (root !== undefined) void controller.restore(root)
      }}
      onPurge={
        !entriesById.get(row.groupId)?.purgeRevision
          ? undefined
          : () => {
              const root = entriesById.get(row.groupId)
              if (root !== undefined) controller.request({ kind: 'entry', entry: root })
            }
      }
      restoreLabel={t('search.preview.restore')}
      purgeLabel={t('search.preview.purge')}
      purgeDanger
      busy={controller.busy}
      t={t}
    />
  )

  const frame = (
    <PanelTabShell
      tab={tab}
      deps={{ search: deps.search, searchPreview: deps.searchPreview }}
      layout={layout}
      kind={TRASH_LIST_DOM.kind}
      toolbarAttr="trash-toolbar"
      searchQuery={searchQuery}
      onSearchQuery={onSearchQuery}
      searchInputRef={searchInputRef}
      idOf={entryIdOf}
      listRows={listRows}
      hasRows={hasEntries}
      onReloadList={() => {
        void query.reload()
      }}
      searchSpec={searchSpec}
      importAction={importAction(true)}
      reviewAction={reviewAction}
      emptyToolbar={
        canImportSelection && query.list.status === 'ready' ? (
          <div className="sd-shelf-tools">
            <div className="sd-shelf-tools-end">{importAction(false)}</div>
          </div>
        ) : null
      }
      onShortcutRun={purgeChecked}
      onShortcutAlt={restoreChecked}
      renderList={({ groups, multiSearch, searchNotice }) => (
        <SessionList
          listRef={tab.listRef}
          dom={TRASH_LIST_DOM}
          gridLabel={t('detail.list.label')}
          refreshing={view.refreshing}
          notice={multiSearch ? searchNotice : notice}
          groups={groups}
          selection={selection}
          nav={tab.nav}
          prefetch={tab.prefetch}
          activeId={tab.activeId}
          rowOf={rowOf}
          t={t}
        />
      )}
      renderDetail={({ jump, onJumpDone, notice: childNotice }) => (
        <TrashDetail
          frame={tab.frame}
          exportTrash={deps.exportTrash}
          busy={controller.busy}
          wide={tab.split}
          previewing={selection.selectMode}
          onRetry={() => controller.retry()}
          onBack={() => controller.back()}
          detailNav={controller.detailNav}
          {...(jump === null ? {} : { jump })}
          onJumpDone={onJumpDone}
          notice={childNotice}
          t={t}
        />
      )}
      renderPreview={renderPreview}
      footer={footer}
      t={t}
    />
  )
  return (
    <>
      {frame}
      {(canImportSelection || importHandle.seed !== null) && importHandle.open && (
        <PurgeSelectionDialog
          key={importHandle.seed?.token ?? 'manual'}
          deps={deps}
          query={query}
          rows={entriesById}
          checkedCount={selection.checkedIds.length}
          {...(importHandle.seed === null ? {} : { initial: importHandle.seed })}
          onClose={closeImport}
          onSelect={(ids, code) => {
            onSearchQuery('')
            selection.replaceChecked(ids, code)
            closeImport()
          }}
          t={t}
        />
      )}
    </>
  )
}

export function useTrashTab(ctx: PanelTabContext): TrashPanelTab {
  const tab = usePanelTab(TRASH_TAB_ADAPTER, ctx)
  const { snapshot } = useClientScene()
  const { uncheckIds } = tab.selection
  useEffect(() => snapshot.onInvalidated((ids) => uncheckIds([...ids])), [snapshot, uncheckIds])
  return tab
}
