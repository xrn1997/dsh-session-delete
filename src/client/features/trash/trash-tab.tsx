/**
 * 回收站档：adapter（两档差异的回收站那一半）+ 本档视图件（清单行读数 / 详情投影 / 页脚）；工具行与检索接线
 * 由 `PanelTabShell` 统一。装配线住 `use-panel-tab.ts`，四格版面住 `panel-tab.tsx`；判据与 DOM 身份不变。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { TRASH_DIR_LABEL, type TrashEntryWire, type SegmentNotesWire } from '../../../shared/wire.js'
import { createLatestWins } from '../../state/value-store.js'
import { Notice } from '../../ui/notice.js'
import { TrashConfirm } from './trash-confirm.js'
import { useClientScene } from '../../scene.js'
import type { Translate } from '../../lib/copy.js'
import { absoluteText, minuteBucket, unitWord } from '../../lib/copy.js'
import { fileSizeText, relativeTime } from '../../lib/format.js'
import { IconDriveOutlineRegular, IconImportOutlineRegular, IconTrashOutlineRegular } from '../../ui/icons.js'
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
import { RowActions, type SessionActions } from './session-actions.js'
import type { PanelTabDeps } from './use-panel-tab.js'
import { PurgeSelectionDialog } from './purge-selection-dialog.js'
import { usePendingPurgeImport } from './use-pending-purge-import.js'

/** 回收站相对宿主**数据根**的位置。**不写 `~/.dsh/`**：数据根可以是 `$DSH_HOME` 指的别处；
 *  字面量住 `shared/wire.ts` 的 `TRASH_DIR_LABEL`（ADR-0003）。 */
const TRASH_DIR = TRASH_DIR_LABEL

const TRASH_LIST_DOM: ListDom = { kind: 'trash', idAttr: 'data-entry-id' }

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
  titleOf: (entry, t) => entry.title || t('common.untitled'),
  searchSpec: (controller) => ({
    scope: 'trash',
    selectedId: controller.selectedId,
    childId: controller.childView?.id ?? null,
    restore: (entry, drilled) => {
      if (entry === null) {
        controller.clearDrill()
        controller.drop()
        return
      }
      void controller.select(entry, { drill: drilled })
      if (!drilled) controller.clearDrill()
    },
    enterNarrow: controller.clearDrill,
    pauseSnapshot: controller.setSnapshotPaused,
    childNeedsParentDetail: false,
    detailSubjectId: controller.detail.kind === 'ready' ? controller.detail.subject.id : null,
  }),
  reloadOf: (query) => query.reload(),
  deactivate: ({ controller, selection, previewOpen }) => {
    // 多选预览是临时下钻：切档先收掉，别让它在切回来时变成普通选中详情。
    if (previewOpen) controller.clearDrill()
    selection.exitSelect()
  },
}

type TrashPanelTab = PanelTab<TrashQuery, TrashEntryLike, TrashEntryWire, TrashDetailLike, TrashPanelController>

interface TrashTabViewProps {
  readonly tab: TrashPanelTab
  readonly layout: PanelTabFrameLayout
  readonly deps: PanelTabDeps
  readonly t: Translate
}

/** 回收站档的四格视图：清单、详情、页脚（「不自动过期」+ 清空 / 批量两颗）住本文件；工具行（折叠 / 多选）与检索接线由 `PanelTabShell` 统一。 */
function TrashTabView({ tab, layout, deps, t }: TrashTabViewProps) {
  const { controller, selection, query, view, previewRow } = tab
  const scene = useClientScene()
  const entries = view.rows
  const hasEntries = entries !== null && entries.length > 0

  const {
    rowsById: entriesById,
    input: { onSearchQuery },
  } = tab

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

  const actionsOf = useCallback(
    (entry: TrashEntryLike): SessionActions => ({
      scope: 'trash',
      title: entry.title || t('common.untitled'),
      busy: rowBusy,
      failure: rowFailures[entry.id] ?? (entry.purgeRevision === null ? t('trash.verifyFailed') : null),
      restore: () => {
        void restoreEntry(entry)
      },
      remove: entry.purgeRevision === null ? undefined : () => requestAction({ kind: 'entry', entry }),
    }),
    [rowBusy, rowFailures, restoreEntry, requestAction, t],
  )

  const rowOf = useCallback(
    (entry: TrashEntryLike): SessionRowView => {
      const actions = actionsOf(entry)
      const title = actions.title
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
        failure: actions.failure,
        onSelect: () => {
          void selectEntry(entry, { drill: !tab.split })
        },
        actions: <RowActions actions={actions} t={t} />,
      }
    },
    [t, nowMinute, actionsOf, selectEntry, tab.split, previewRow],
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

  const frame = (
    <PanelTabShell
      tab={tab}
      layout={layout}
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
      renderList={(groups) => (
        <SessionList
          listRef={tab.listRef}
          dom={TRASH_LIST_DOM}
          gridLabel={t('detail.list.label')}
          refreshing={view.refreshing}
          notice={notice}
          groups={groups}
          selection={selection}
          nav={tab.nav}
          prefetch={tab.prefetch}
          activeId={tab.controller.nav.activeId}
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
      actionsOf={actionsOf}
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

export function useTrashTab(ctx: PanelTabContext, reviewNotes: (preview: SegmentNotesWire) => void) {
  const { deps, t } = ctx
  const [purgeReviews] = useState(createLatestWins)
  const tab = usePanelTab(TRASH_TAB_ADAPTER, ctx)
  const { snapshot } = useClientScene()
  const { uncheckIds } = tab.selection
  useEffect(() => snapshot.onInvalidated((ids) => uncheckIds([...ids])), [snapshot, uncheckIds])
  const { controller, selection } = tab
  return {
    count: tab.view.rows?.length ?? null,
    canCollapse: tab.split && !selection.selectMode,
    render: (layout: PanelTabFrameLayout) => <TrashTabView tab={tab} layout={layout} deps={deps} t={t} />,
    notice: <Notice message={tab.query.writeNotice} gapBelow />,
    dialog:
      controller.pending === null ? null : (
        <TrashConfirm
          deps={deps}
          pending={controller.pending}
          busy={controller.busy}
          t={t}
          onCancel={controller.cancelPending}
          onConfirm={() => {
            // 删除回执还要等清册重读。离开本档后，摘要改由「其他」里的最新清单提供。
            const ticket = purgeReviews.issue()
            void controller.confirmPending().then((preview) => {
              if (preview && ticket.current) reviewNotes(preview)
            })
          }}
        />
      ),
    deactivate: () => {
      purgeReviews.invalidate()
      tab.deactivate()
    },
    reloadFromIntegrations: controller.reloadFromIntegrations,
    // 「其他」已经核对过清单。跳转时放弃旧检索还原点与下钻，只替换勾选并定位首行。
    manage(ids: readonly string[], first: TrashEntryLike) {
      tab.search.clear({ discardRestore: true })
      controller.clearDrill()
      selection.replaceChecked(ids)
      void controller.select(first)
    },
  }
}
