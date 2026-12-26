/**
 * 回收站中央面板（main 槽占用者）：页面骨架、档位平级分段、布局几何，以及各档的互斥。
 * 一档的装配线住 `use-panel-tab.ts`，四格版面住 `panel-tab.tsx`，视图件与 adapter 住 `trash-tab.tsx`
 * / `archive-pane.tsx`。两个 `usePanelTab` 无条件调用（ADR-0065）：回收站 / 归档两档常驻挂载、同一次挂载内切档保留已读缓存。
 * 「其他」进入时才挂载，分栏、清单和阅读器与常驻档共用，筛选条件只作用于插件关联。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { useClientScene } from '../../scene.js'
import { createLatestWins } from '../../state/value-store.js'
import type { SessionDeleteRemote } from '../../api/remote.js'
import { useBusyGate } from '../write/index.js'
import { zhTranslate, type Translate } from '../../lib/copy.js'
import { Notice } from '../../ui/notice.js'
import { hasTopLayer } from '../../ui/top-layer.js'
import { ArchiveTabView, useArchiveTab, type ArchiveSearchView } from './archive-pane.js'
import { IntegrationsView, type IntegrationSummary } from './integrations.js'
import { TrashConfirm } from './trash-confirm.js'
import { useSegmentNoteCleanup } from './segment-note-cleanup.js'
import { TrashTabView, useTrashTab, type TrashSearchView } from './trash-tab.js'
import { useColumnResize } from './use-column-resize.js'
import { usePanelWidth } from './use-panel-width.js'
import type { PanelTabDeps } from './use-panel-tab.js'
import { MaintenanceView, useMaintenancePanel, type MaintenanceDeps } from '../settings/index.js'
import {
  IconArchiveOutlineRegular,
  IconFeedbackOutlineRegular,
  IconLinkOutlineRegular,
  IconToolsOutlineRegular,
  IconTrashOutlineRegular,
} from '../../ui/icons.js'

/** 页面骨架：撑满中央列，自收滚动。`boxSizing:'border-box'` 不是装饰：宿主没有全局 border-box reset，
 *  默认 content-box ⇒ `height:100%` 再加 20px 上边距会溢出，把页脚推到中央列底边之外。 */
const PANEL_PAGE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  boxSizing: 'border-box',
  height: '100%',
  minWidth: 0,
  minHeight: 0,
}

/** 面板的依赖面：两个读 + 一段 `apply` + 清空 + 归档两读 + 维护；可调项与 Agent 权限的读写走宿主设置服务。
 *  无主子会话等检查是「维护」档的手动动作（ADR-0099），面板挂载与切档不自动扫。 */
export type TrashPanelDeps = PanelTabDeps &
  MaintenanceDeps &
  Pick<SessionDeleteRemote, 'integrations' | 'integrationDetail' | 'cleanSegmentNotes'>

type TrackId = 'trash' | 'archive' | 'integrations' | 'maintenance'

export interface TrashPanelProps {
  deps: TrashPanelDeps
  /** 文案（缺省 = 内置 zh，见 `copy.ts`：这不是"忘了传"，而是"这次没有 locale 服务"）。 */
  t?: Translate
}

/** 断点：盒子宽 ≥ 此值走两栏，窄于此走下钻。两栏要成立，清单下限 272 + 把手 + 详情可读地板要放得下；
 *  900 这一档给正文留出余量。改数字前同步 `useColumnResize` 的 reserve 与 `usePanelWidth`。 */
const SPLIT_MIN_WIDTH = 900
/** 左栏默认宽的目标上限：为「行内有动作」设计——动作已竖排，标题与元信息仍要读得开。 */
const LIST_COLUMN_MAX = 340
/** 清单列宽是面板的约 24%，夹在 [272, 340]：1440 宿主有侧栏时面板约 1160，取 278 可以给
 *  详情栏留出 760 的三栏门槛（清单 278 + 正文阅读区 + 提问目录）。用户拖过后以拖后的宽度为准。 */
const LIST_COLUMN_FLUID_MIN = 272
const LIST_COLUMN_FLUID_RATIO = 0.24
/** 左栏拖动下限：与默认流体列的下限同档；再窄标题与元信息就会被省略号吃掉。 */
const LIST_COLUMN_MIN = 272
/** 拖到最右时给详情留的地板：正文可读下限 399 加余量、把手与分隔。 */
const DETAIL_RESERVE = 489
/** 分隔线键盘一格的像素数（←→）。 */
const HANDLE_STEP = 20
/** 问题反馈入口：面板头最右，新标签页打开新建 issue 页。 */
const ISSUE_URL = 'https://github.com/xrn1997/dsh-session-delete/issues/new/choose'

export function TrashPanel({ deps, t = zhTranslate }: TrashPanelProps) {
  /** 面板唯一的一枚全局闸（写动作在飞时按住一排按钮）：本体住 `busy-gate.ts`，查询侧的写动作也吃它。 */
  const gate = useBusyGate()
  const notes = useSegmentNoteCleanup(deps, gate, t)
  const [purgeReviews] = useState(createLatestWins)
  /** 分段按钮的计数说明 id：可见计数已画在按钮里，`aria-describedby` 带进可及描述，可及名仍保持纯档名。 */
  const tabCountId = useId()
  /**
   * 检索查询串归**面板壳**：两档共用一个检索框，切档保留检索词、结果按新档重算。
   * 各档的取数状态机（`useSearch`）是各一份实例——同一份查询在两档的语料上各扫各的。
   */
  const [searchQuery, setSearchQuery] = useState('')
  const [collapsed, setCollapsed] = useState(false)
  const [integrationSummary, setIntegrationSummary] = useState<IntegrationSummary>({ count: null, canCollapse: false })
  const onIntegrationSummary = useCallback((summary: IntegrationSummary | null) => {
    // 离开「其他」即卸载列表。折叠能力随列表重置，数量与归档一样保留到下次成功读取。
    setIntegrationSummary((previous) => ({
      count: summary?.count ?? previous.count,
      canCollapse: summary?.canCollapse ?? false,
    }))
    if (summary && !summary.canCollapse) setCollapsed(false)
  }, [])
  const focusAfterExpand = useRef(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  /** 两档各自的「进入检索前」还原点：查询与它同住面板壳，切档卸载后仍活着。 */
  const trashSearchRestoreRef = useRef<TrashSearchView | null>(null)
  const archiveSearchRestoreRef = useRef<ArchiveSearchView | null>(null)
  useLayoutEffect(() => {
    if (!collapsed && focusAfterExpand.current) {
      focusAfterExpand.current = false
      searchInputRef.current?.focus()
    }
  }, [collapsed])
  const scene = useClientScene()
  const { searchTarget } = scene
  const pendingImport = scene.pendingPurgeImport.use()
  useLayoutEffect(() => {
    const resolve = () => {
      const input = searchInputRef.current
      if (!input?.isConnected || hasTopLayer(input.ownerDocument)) return null
      return () => {
        if (collapsed) {
          focusAfterExpand.current = true
          setCollapsed(false)
        } else input.focus()
      }
    }
    searchTarget.set(resolve)
    return () => {
      if (searchTarget.get() === resolve) searchTarget.reset()
    }
  }, [collapsed, searchTarget])
  const onSearchQuery = useCallback((next: string) => {
    setSearchQuery(next)
  }, [])
  const rootRef = useRef<HTMLDivElement | null>(null)
  const width = usePanelWidth(rootRef)
  const wide = width >= SPLIT_MIN_WIDTH
  /** 未拖过时的清单宽：跟面板宽走（面板宽的 24% 流体列），拖过后由 hook 记住拖后的值。 */
  const defaultListWidth = Math.max(
    LIST_COLUMN_FLUID_MIN,
    Math.min(LIST_COLUMN_MAX, Math.round(width * LIST_COLUMN_FLUID_RATIO)),
  )
  /** 两栏之间那根可拖的把手（窄档不渲染它，但 hook 照样得在——不能在条件里调）。 */
  const resize = useColumnResize({
    panelWidth: width,
    defaultValue: defaultListWidth,
    min: LIST_COLUMN_MIN,
    reserve: DETAIL_RESERVE,
    step: HANDLE_STEP,
    label: t('list.divider.label'),
  })

  // 回收站 / 归档 / 维护状态机在面板壳上常驻挂载（切档保留已读缓存与已查报告）；可调项只在点进左栏对应项时读宿主设置。
  const integrations = scene.capabilities.useIntegrations()
  const [requestedTab, setTab] = useState<TrackId>('trash')
  const tab = !integrations && requestedTab === 'integrations' ? 'trash' : requestedTab
  useEffect(() => {
    if (requestedTab !== tab) setTab(tab)
  }, [requestedTab, tab])
  const trashTab = useTrashTab({
    deps,
    gate,
    t,
    wide,
    active: tab === 'trash',
    scope: rootRef,
  })
  const archiveTab = useArchiveTab({
    deps,
    gate,
    t,
    wide,
    active: tab === 'archive',
    scope: rootRef,
  })
  const maintenance = useMaintenancePanel({ deps, t })

  // 回收站页签计数取本档视图的行集；归档的惰性计数在 `archiveTab.query.count`，各档视图自己读取数。
  const entries = trashTab.view.rows
  /** 视图件要的布局事实在面板现拼（几何只有一个来源：断点与列宽都在本文件）。 */
  const activeTab = tab === 'trash' ? trashTab : tab === 'archive' ? archiveTab : null
  const canCollapse =
    tab === 'integrations'
      ? wide && integrationSummary.canCollapse
      : activeTab?.split === true && !activeTab.selection.selectMode
  const listHidden = canCollapse && collapsed
  const listLabel = listHidden ? t('list.expand') : t('list.collapse')
  const layout = { panelWidth: width, listHidden, listWidth: resize.listWidth, handleProps: resize.handleProps }

  /** 档注册表：分段按钮与视图只按这一份描述画；加一档 = 加一条，不再改三处 ternary。 */
  interface TrackDescriptor {
    readonly id: TrackId
    readonly label: string
    readonly icon: ReactNode
    readonly count: number | null
    readonly view: ReactNode
    deactivate(): void
  }
  const registered: readonly TrackDescriptor[] = [
    {
      id: 'trash',
      label: t('trash.title'),
      icon: <IconTrashOutlineRegular size={16} />,
      count: entries === null ? null : entries.length,
      view: (
        <TrashTabView
          tab={trashTab}
          layout={layout}
          deps={deps}
          searchQuery={searchQuery}
          onSearchQuery={onSearchQuery}
          searchInputRef={searchInputRef}
          searchRestoreRef={trashSearchRestoreRef}
          t={t}
        />
      ),
      deactivate: () => {
        // 多选预览是临时下钻：切档先收掉，别让它在切回来时变成普通选中详情。
        if (trashTab.previewOpen) trashTab.controller.clearDrill()
        trashTab.selection.exitSelect()
      },
    },
    {
      id: 'archive',
      label: t('archive.tab'),
      icon: <IconArchiveOutlineRegular size={16} />,
      count: archiveTab.query.count,
      view: (
        <ArchiveTabView
          tab={archiveTab}
          layout={layout}
          deps={deps}
          searchQuery={searchQuery}
          onSearchQuery={onSearchQuery}
          searchInputRef={searchInputRef}
          searchRestoreRef={archiveSearchRestoreRef}
          t={t}
        />
      ),
      deactivate: () => {
        if (archiveTab.previewOpen) {
          archiveTab.controller.closeChild()
          archiveTab.controller.drop()
        }
        archiveTab.selection.exitSelect()
      },
    },
    {
      id: 'integrations',
      label: t('integrations.tab'),
      icon: <IconLinkOutlineRegular size={16} />,
      count: integrationSummary.count,
      view: (
        <IntegrationsView
          deps={deps}
          gate={gate}
          t={t}
          wide={wide}
          layout={layout}
          scope={rootRef}
          searchInputRef={searchInputRef}
          onSummary={onIntegrationSummary}
          trashList={trashTab.query}
          reloadTrash={trashTab.controller.reloadFromIntegrations}
          onReviewNotes={notes.review}
          onManage={(ids, first) => {
            switchTab('trash')
            setSearchQuery('')
            trashSearchRestoreRef.current = null
            trashTab.controller.clearDrill()
            trashTab.selection.replaceChecked(ids)
            void trashTab.controller.select(first)
          }}
          onSettings={() => {
            maintenance.setActivePane('integrations')
            switchTab('maintenance')
          }}
        />
      ),
      deactivate: () => {},
    },
    {
      id: 'maintenance',
      label: t('maintenance.title'),
      icon: <IconToolsOutlineRegular size={16} />,
      count: null,
      view: <MaintenanceView state={maintenance} deps={deps} t={t} />,
      deactivate: () => {},
    },
  ]
  const tracks = registered.filter((track) => integrations || track.id !== 'integrations')

  /** 切档 = 两台选择面**双向清空**（跨档不带名单）；折叠集天然按档独立（各是各的实例）。 */
  const switchTab = (next: TrackId): void => {
    if (tab === next) return
    purgeReviews.invalidate()
    for (const track of tracks) track.deactivate()
    setCollapsed(false)
    setTab(next)
  }

  // 工具回执投递了待导入码：每张票只切一次「回收站」档并展开左栏；处理未完成时允许用户自行切档，
  // 不再因为 tab 变化被强行拉回。具体重验与勾选归 TrashTabView。
  const handledImportRef = useRef<number | null>(null)
  useEffect(() => {
    if (pendingImport === null) {
      handledImportRef.current = null
      return
    }
    if (handledImportRef.current === pendingImport.token) return
    handledImportRef.current = pendingImport.token
    setCollapsed(false)
    if (tab !== 'trash') switchTab('trash')
    // eslint-disable-next-line react-hooks/exhaustive-deps -- switchTab 由 tracks 现拼；这里只在待导入码票号变化时触发。
  }, [pendingImport])

  const activeTrack = tracks.find((track) => track.id === tab) ?? tracks[0]
  if (activeTrack === undefined) throw new Error('面板至少应有一档')

  return (
    <div
      ref={rootRef}
      data-dsh-session-delete="trash-panel"
      className={[resize.resizing ? 'sd-resizing' : '', wide ? '' : 'sd-narrow'].filter(Boolean).join(' ') || undefined}
      style={PANEL_PAGE}
    >
      <div className="sd-panel-head">
        {/* 宽屏为开关保留位置，清单首读、切档和进入多选时页签不横移。 */}
        {wide ? (
          <button
            type="button"
            className="sd-icon-btn"
            style={canCollapse ? undefined : { visibility: 'hidden' }}
            disabled={!canCollapse}
            title={listLabel}
            aria-label={listLabel}
            aria-expanded={!listHidden}
            onClick={() => setCollapsed(!listHidden)}
          >
            <svg
              aria-hidden="true"
              width="18"
              height="18"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="2" y="3" width="16" height="14" rx="2.5" />
              <path d="M7 3v14" />
              <path d={listHidden ? 'm11 8 2 2-2 2' : 'm14 8-2 2 2 2'} />
            </svg>
          </button>
        ) : null}
        <div className="sd-tab-strip">
          {/* 清单页签先给数字留位，只有实际读到的数量才进入可及描述。 */}
          <span className="sd-seg sd-seg-lg sd-panel-tabs" role="group" aria-label={t('panel.tabs.label')}>
            {tracks.map((track) => (
              <button
                key={track.id}
                type="button"
                aria-label={track.label}
                {...(track.count === null ? {} : { 'aria-describedby': `${tabCountId}-${track.id}` })}
                aria-pressed={tab === track.id}
                onClick={() => {
                  switchTab(track.id)
                }}
              >
                <span className="sd-tab-icon">{track.icon}</span>
                {track.label}
                {track.id !== 'maintenance' && (
                  <span
                    id={`${tabCountId}-${track.id}`}
                    className="sd-seg-count"
                    aria-hidden={track.count === null || undefined}
                    data-dsh-session-delete={track.count === null ? undefined : `${track.id}-count`}
                  >
                    {track.count ?? '–'}
                  </span>
                )}
              </button>
            ))}
          </span>
        </div>
        <a
          className="sd-panel-issue"
          aria-label={t('panel.issue')}
          title={t('panel.issue')}
          href={ISSUE_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          <IconFeedbackOutlineRegular size={15} />
          <span>{t('panel.issue')}</span>
        </a>
      </div>

      {/* 上一趟写动作的附件那半句（彻底删除 / 清空）：它**不是清单状态**，
          清单读不出来，所以摆在清单之外；文案与"什么时候该有这句"都归 `use-trash-query.ts`。 */}
      <Notice message={trashTab.query.attachmentNotice} gapBelow />
      {notes.notice}

      {activeTrack.view}

      {notes.dialog}
      {trashTab.controller.pending === null ? null : (
        <TrashConfirm
          deps={deps}
          pending={trashTab.controller.pending}
          pendingEntries={trashTab.controller.pendingEntries}
          busy={trashTab.controller.busy}
          t={t}
          onCancel={trashTab.controller.cancelPending}
          onConfirmPurge={() => {
            // 删除回执还要等清册重读。离开本档后，摘要改由「其他」里的最新清单提供。
            const ticket = purgeReviews.issue()
            void trashTab.controller.confirmPurge().then((preview) => {
              if (preview && ticket.current) notes.review(preview)
            })
          }}
          onConfirmRestore={(ids) => void trashTab.controller.confirmApply('restore', ids)}
        />
      )}
    </div>
  )
}
