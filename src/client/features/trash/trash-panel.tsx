/**
 * 回收站中央面板（main 槽占用者）：页面骨架、档位平级分段、布局几何，以及各档的互斥。
 * 一档的装配线住 `use-panel-tab.ts`，四格版面住 `panel-tab.tsx`，视图件与 adapter 住 `trash-tab.tsx`
 * / `archive-pane.tsx`。两个 `usePanelTab` 无条件调用：回收站 / 归档两档常驻挂载、同一次挂载内切档保留已读缓存。
 */
import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useBusyGate } from '../write/index.js'
import { zhTranslate, type Translate } from '../../lib/copy.js'
import { Notice } from '../../ui/notice.js'
import { hasTopLayer } from '../../ui/top-layer.js'
import { ArchiveTabView, useArchiveTab, type ArchiveSearchView } from './archive-pane.js'
import { TrashConfirm } from './trash-confirm.js'
import { TrashTabView, useTrashTab, type TrashSearchView } from './trash-tab.js'
import { useColumnResize } from './use-column-resize.js'
import { usePanelWidth } from './use-panel-width.js'
import type { PanelTabDeps } from './use-panel-tab.js'
import type { ConfigDeps } from '../../api/remote.js'
import { MaintenanceView, useMaintenancePanel, type MaintenanceDeps } from '../settings/index.js'
import { ELLIPSIS } from '../../ui/recipe.js'
import { fileSizeText } from '../../lib/format.js'

/** 页面骨架：撑满中央列，自收滚动。`boxSizing:'border-box'` 不是装饰：宿主没有全局 border-box reset，
 *  默认 content-box ⇒ `height:100%` 再加 20px 上边距会溢出，把页脚推到中央列底边之外。 */
const PANEL_PAGE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  boxSizing: 'border-box',
  height: '100%',
  minWidth: 0,
  padding: '20px 24px 12px',
}

/** 面板的依赖面：两个读 + 一段 `apply` + 清空 + 归档两读 + 维护与可调项（可调项在测试替身缺席时隐藏）。
 *  无主子会话等检查是「维护」档的手动动作（ADR-0021），面板挂载与切档不自动扫。 */
export type TrashPanelDeps = PanelTabDeps & MaintenanceDeps & Partial<ConfigDeps>

export interface TrashPanelProps {
  deps: TrashPanelDeps
  /** 文案（缺省 = 内置 zh，见 `copy.ts`：这不是"忘了传"，而是"这次没有 locale 服务"）。 */
  t?: Translate
}

/** 断点：盒子宽 ≥ 此值走两栏，窄于此走下钻。两栏要成立，详情列至少 399 + 两道 gap 32 + 把手 10 +
 *  页内边距 48 = 489；900 这一档清单为 411，刚好守住两边可读下限。改数字前同步 DETAIL_RESERVE 与 usePanelWidth。 */
const SPLIT_MIN_WIDTH = 900
/** 左栏默认宽：为「行内有动作」设计——两颗 28px 图标按钮加间距与行内边距约 80px，剩下给标题与元信息。 */
const LIST_COLUMN_DEFAULT = 420
/** 左栏下限 330：再窄「3小时前移入回收站 · 224KB」那行就会被省略号截断；按钮 flex:none，不参与这个下限。 */
const LIST_COLUMN_MIN = 330
/** 拖到最右时给详情留的地板：正文 399 + 两道 gap 32 + 把手 10 + 页内边距 48 = 489。 */
const DETAIL_RESERVE = 489
/** 分隔线键盘一格的像素数（←→）。 */
const HANDLE_STEP = 20
/** 问题反馈入口：面板头最右，新标签页打开新建 issue 页。 */
const ISSUE_URL = 'https://github.com/xrn1997/dsh-session-delete/issues/new/choose'

export function TrashPanel({ deps, t = zhTranslate }: TrashPanelProps) {
  /** 面板唯一的一枚全局闸（写动作在飞时按住一排按钮）：本体住 `busy-gate.ts`，查询侧的写动作也吃它。 */
  const gate = useBusyGate()
  /** 分段按钮的计数说明 id：可见计数已画在按钮里，`aria-describedby` 带进可及描述，可及名仍保持纯档名。 */
  const tabCountId = useId()
  /**
   * 检索查询串归**面板壳**：两档共用一个检索框，切档保留检索词、结果按新档重算。
   * 各档的取数状态机（`useSearch`）是各一份实例——同一份查询在两档的语料上各扫各的。
   */
  const [searchQuery, setSearchQuery] = useState('')
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  /** 两档各自的「进入检索前」还原点：查询与它同住面板壳，切档卸载后仍活着。 */
  const trashSearchRestoreRef = useRef<TrashSearchView | null>(null)
  const archiveSearchRestoreRef = useRef<ArchiveSearchView | null>(null)
  /** ⌘K / Ctrl+K 聚焦检索框：焦点在确认框里时不劫持。 */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      // 只认 ⌘K / Ctrl+K，不把带 Shift 的宿主快捷键（Ctrl+Shift+K）一起吃掉。
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.key.toLowerCase() !== 'k') return
      // 顶层浮层（确认框 / 菜单）开着时不劫持：名单与清单的 Esc 收口同住 `ui/top-layer.ts`。
      // 已被别人处理过的事件也不再抢；检索框不在 DOM（多选态 / 工具行退场）时 `current` 为空，什么都不做（不白 preventDefault）。
      if (event.defaultPrevented || hasTopLayer(document)) return
      const input = searchInputRef.current
      if (input === null) return
      event.preventDefault()
      event.stopPropagation()
      input.focus()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])
  const onSearchQuery = useCallback((next: string) => {
    setSearchQuery(next)
  }, [])
  const rootRef = useRef<HTMLDivElement | null>(null)
  const width = usePanelWidth(rootRef)
  const wide = width >= SPLIT_MIN_WIDTH
  /** 两栏之间那根可拖的把手（窄档不渲染它，但 hook 照样得在——不能在条件里调）。 */
  const resize = useColumnResize({
    panelWidth: width,
    defaultValue: LIST_COLUMN_DEFAULT,
    min: LIST_COLUMN_MIN,
    reserve: DETAIL_RESERVE,
    step: HANDLE_STEP,
    label: t('list.divider.label'),
  })

  // 回收站 / 归档 / 维护状态机在面板壳上常驻挂载（切档保留已读缓存与已查报告）；可调项只在点进左栏对应项时读 /config。
  const [tab, setTab] = useState<'trash' | 'archive' | 'maintenance'>('trash')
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

  // 头部两档共用的读数：回收站侧行集来自本档查询的视图面；归档侧是惰性计数与四态清单。
  const entries = trashTab.view.rows
  const hasEntries = entries !== null && entries.length > 0
  // 头部念清册快照合计（父 + 在册孩子，ADR-0094）：不递归量盘，文案标「移入时合计」。
  const totalBytes = (entries ?? []).reduce((sum, entry) => sum + entry.groupBytes, 0)
  const archiveList = archiveTab.query.list
  /** 视图件要的布局事实在面板现拼（几何只有一个来源：断点与列宽都在本文件）。 */
  const layout = { listWidth: resize.listWidth, handleProps: resize.handleProps }

  /** 一档的头部读数（多选态先说勾了几条；没有行/还没读到就不摆假摘要）。 */
  const trashSummary: ReactNode = trashTab.selection.selectMode ? (
    <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
      {t('list.select.count', { count: trashTab.selection.checkedIds.length })}
    </div>
  ) : hasEntries ? (
    <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
      {t('trash.summary', { count: entries.length, size: fileSizeText(totalBytes) })}
    </div>
  ) : null
  const archiveSummary: ReactNode = archiveTab.selection.selectMode ? (
    <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
      {t('list.select.count', { count: archiveTab.selection.checkedIds.length })}
    </div>
  ) : archiveList.status === 'ready' ? (
    // 归档档副标题：不写「可释放」——解除归档不释放任何字节。
    <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
      {t('archive.summary', { count: archiveList.rows.length, size: fileSizeText(archiveList.totalBytes) })}
      {archiveList.missingSizeCount > 0
        ? t('archive.summary.missingSize', { count: archiveList.missingSizeCount })
        : ''}
    </div>
  ) : null

  /** 档注册表：分段按钮、头部摘要与视图只按这一份描述画；加一档 = 加一条，不再改三处 ternary。 */
  interface TrackDescriptor {
    readonly id: 'trash' | 'archive' | 'maintenance'
    readonly label: string
    readonly count: number | null
    readonly summary: ReactNode
    readonly view: ReactNode
    deactivate(): void
  }
  const tracks: readonly TrackDescriptor[] = [
    {
      id: 'trash',
      label: t('trash.title'),
      count: entries === null ? null : entries.length,
      summary: trashSummary,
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
        trashTab.selection.exitSelect()
      },
    },
    {
      id: 'archive',
      label: t('archive.tab'),
      count: archiveTab.query.count,
      summary: archiveSummary,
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
        archiveTab.selection.exitSelect()
      },
    },
    {
      id: 'maintenance',
      label: t('maintenance.title'),
      count: null,
      summary: null,
      view: <MaintenanceView state={maintenance} deps={deps} t={t} />,
      deactivate: () => {},
    },
  ]
  const activeTrack = tracks.find((track) => track.id === tab) ?? tracks[0]
  if (activeTrack === undefined) throw new Error('面板至少应有一档')

  /** 切档 = 两台选择面**双向清空**（跨档不带名单）；折叠集天然按档独立（各是各的实例）。 */
  const switchTab = (next: 'trash' | 'archive' | 'maintenance'): void => {
    if (tab === next) return
    for (const track of tracks) track.deactivate()
    setTab(next)
  }

  return (
    <div
      ref={rootRef}
      data-dsh-session-delete="trash-panel"
      className={[resize.resizing ? 'sd-resizing' : '', wide ? '' : 'sd-narrow'].filter(Boolean).join(' ') || undefined}
      style={PANEL_PAGE}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, paddingBottom: 14 }}>
        <div style={{ ...ELLIPSIS, flex: '1 1 auto', minWidth: 0 }}>
          {/* 平级分段（H1 让位）：`回收站 N | 归档 M`——M 是惰性读数，归档档首次成功读取前不显示。 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {/* 拍板形态「回收站 N | 归档 M」：计数画进各自的分段按钮，并由 `aria-describedby`
                带进可及描述；组标签用中性名，不拿「回收站」统称两档。N 与 M 都是惰性读数
                （读到行才显示，不摆假 0）。 */}
            <span className="sd-seg sd-seg-lg" role="group" aria-label={t('panel.tabs.label')}>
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
                  {track.label}
                  {track.count === null ? null : (
                    <span
                      id={`${tabCountId}-${track.id}`}
                      className="sd-seg-count"
                      data-dsh-session-delete={`${track.id}-count`}
                      style={{ color: 'var(--sd-label-tertiary)' }}
                    >
                      {track.count}
                    </span>
                  )}
                </button>
              ))}
            </span>
          </div>
          {activeTrack.summary}
        </div>
        <a className="sd-panel-issue" href={ISSUE_URL} target="_blank" rel="noopener noreferrer">
          {t('panel.issue')}
        </a>
      </div>

      {/* 上一趟写动作的附件那半句（彻底删除 / 清空）：它**不是清单状态**，
          清单读不出来，所以摆在清单之外；文案与"什么时候该有这句"都归 `use-trash-query.ts`。 */}
      <Notice message={trashTab.query.attachmentNotice} gapBelow />

      {activeTrack.view}

      {trashTab.controller.pending === null ? null : (
        <TrashConfirm
          deps={deps}
          pending={trashTab.controller.pending}
          restoreEntries={trashTab.controller.pendingEntries}
          busy={trashTab.controller.busy}
          t={t}
          onCancel={trashTab.controller.cancelPending}
          onConfirmPurge={() => void trashTab.controller.confirmPurge()}
          onConfirmRestore={(ids) => void trashTab.controller.confirmApply('restore', ids)}
        />
      )}
    </div>
  )
}
