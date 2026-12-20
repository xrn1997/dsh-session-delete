/**
 * 面板「维护」档（参考 `dsh-novel` 设置页：左导航 + 满高右区 + 底部操作条）：
 * 四个维护项共用左栏切换，全部预览（按条件命中清单 / 孤儿会话项目分布 / 孤儿附件缩略图廊）
 * 直接内联铺在右侧滚动区里仔细查看，不再塞进小弹窗；确认框只做最终确认与进度展示。
 * 挂载与切档均零请求，四项状态由面板壳上的 `useMaintenancePanel` 持有。
 */
import { useId, type ReactElement, type ReactNode } from 'react'
import type {
  AttachmentOrphanReportWire,
  OrphanReportWire,
  ProjectionCacheOrphanReportWire,
} from '../../../shared/wire.js'
import { probeCapabilities, type OneShotDeps } from '../../api/remote.js'
import { useClientScene } from '../../scene.js'
import { zhTranslate, type Translate } from '../../lib/copy.js'
import { fileSizeText } from '../../lib/format.js'
import { AttachmentStrip } from '../../ui/attachment-view.js'
import { Button } from '../../ui/Button.js'
import { ConfirmDialog } from '../../ui/confirm-dialog.js'
import { Notice } from '../../ui/notice.js'
import { ELLIPSIS, TABULAR_NUMS } from '../../ui/recipe.js'
import {
  IconDriveOutlineRegular,
  IconFileOutlineRegular,
  IconFiltersOutlineRegular,
  IconInfoOutlineRegular,
  IconLinkOutlineRegular,
  IconSparkOutlineRegular,
  IconToolsOutlineRegular,
} from '../../ui/icons.js'
import { projectLabel } from '../../ui/trash-view.js'
import { ConfigPane } from './config-settings.js'
import { FilterMovePane } from './filter-move.js'
import {
  MaintenanceActionBar,
  MaintenanceBanner,
  MaintenanceEmpty,
  MaintenanceFailure,
  MaintenancePane,
  type MaintenanceStatus,
  PaneHeader,
} from './maintenance-parts.js'
import { OrphanConfirm } from './orphan-confirm.js'
import type { MaintenanceDeps, MaintenancePaneId, MaintenancePanelState } from './use-maintenance.js'
import type { MaintenancePhase, MaintenanceSectionView } from './use-maintenance-section.js'
import type { ProjectionWarmView } from './use-projection-warm.js'

type MaintenanceCountKey =
  | 'maintenance.orphans.count'
  | 'maintenance.attachments.count'
  | 'maintenance.projection.count'

/** 左栏项目分三组：批量写、检查与清理、设置。分组只改导航的组织方式，不改变右栏的档位与状态归属。 */
type NavGroup = 'write' | 'check' | 'config'

/** 导航与页头使用同一份检查状态。 */
function sectionStatus(input: {
  phase: MaintenancePhase | null
  failure: string | null
  count: number | null
  countKey: MaintenanceCountKey
  t: Translate
}): MaintenanceStatus {
  if (input.phase === 'cleaning') return { text: input.t('maintenance.cleaning'), tone: 'busy' }
  if (input.phase === 'scanning') return { text: input.t('maintenance.scanning'), tone: 'busy' }
  if (input.failure !== null) {
    return { text: input.t('maintenance.checkFailed'), tone: 'error' }
  }
  if (input.count === null) return { text: input.t('maintenance.nav.unchecked'), tone: 'idle' }
  if (input.count === 0) return { text: input.t('maintenance.none'), tone: 'done' }
  return { text: input.t(input.countKey, { count: input.count }), tone: 'found' }
}

/** 按条件移入的左栏状态：筛选中 / 移入中 / 筛选失败 / 未筛选 / 命中 N 个。 */
function filterStatus(filter: MaintenancePanelState['filter'], t: Translate): MaintenanceStatus {
  if (filter.scanning) return { text: t('maintenance.filter.scanning'), tone: 'busy' }
  if (filter.moving !== null) return { text: t('progress.working'), tone: 'busy' }
  if (filter.scanFailure !== null || filter.resultFailure !== null) {
    return { text: t('maintenance.filter.failed'), tone: 'error' }
  }
  if (filter.report === null) return { text: t('maintenance.filter.idle'), tone: 'idle' }
  const count = filter.report.totalSessions
  return { text: t('maintenance.filter.navCount', { count }), tone: count === 0 ? 'done' : 'found' }
}

/** 孤儿三段共用的头部装配：状态读数与「检查」按钮都由段自己的状态机给。 */
function ScanHeader({
  title,
  hint,
  status,
  section,
  t,
}: {
  title: string
  hint: string
  status: MaintenanceStatus
  section: Pick<MaintenanceSectionView<unknown>, 'busy' | 'scan'>
  t: Translate
}): ReactElement {
  return (
    <PaneHeader
      title={title}
      hint={hint}
      status={status.tone === 'idle' ? { ...status, text: t('maintenance.notScanned') } : status}
      action={
        <Button
          variant="outline"
          size="sm"
          style={{ flex: 'none' }}
          disabled={section.busy}
          onClick={() => {
            void section.scan()
          }}
        >
          {t('maintenance.scan')}
        </Button>
      }
    />
  )
}

function ScanEmpty({
  section,
  status,
  t,
}: {
  section: MaintenanceSectionView<unknown>
  status: MaintenanceStatus
  t: Translate
}): ReactElement | null {
  if (section.idle) return <MaintenanceEmpty message={t('maintenance.notScannedHint')} />
  if (status.tone !== 'done' || section.notice !== null || section.secondaryNotice !== null) return null
  return <MaintenanceEmpty message={t('maintenance.noCleanup')} done />
}

function OrphansPane({
  status,
  section,
  deps,
  t,
}: {
  status: MaintenanceStatus
  section: MaintenanceSectionView<OrphanReportWire>
  deps: OneShotDeps
  t: Translate
}): ReactElement {
  const { report, failure, notice, secondaryNotice, confirm, busy } = section
  const hasMatches = !busy && report !== null && report.totalSessions > 0
  return (
    <MaintenancePane
      slot="maintenance-orphans"
      header={
        <ScanHeader
          title={t('maintenance.orphans.title')}
          hint={t('maintenance.orphans.hint')}
          status={status}
          section={section}
          t={t}
        />
      }
      action={
        hasMatches ? (
          <MaintenanceActionBar
            summary={`${t('maintenance.orphans.count', { count: report.totalSessions })} · ${fileSizeText(report.totalBytes)}`}
            label={t('trash.orphans.clean')}
            busy={busy}
            danger
            onClick={() => {
              section.openPreview()
            }}
          />
        ) : undefined
      }
      confirm={
        confirm && report !== null ? (
          <OrphanConfirm
            deps={deps}
            report={report}
            busy={busy}
            t={t}
            onCancel={() => section.cancel()}
            onConfirm={() => void section.clean()}
          />
        ) : undefined
      }
    >
      {failure === null ? null : (
        <MaintenanceFailure
          slot="orphan-failure"
          message={failure}
          busy={busy}
          t={t}
          onRetry={() => {
            void section.scan()
          }}
        />
      )}

      <Notice slot="orphan-notice" message={notice} tone="muted" />

      <Notice message={secondaryNotice} />

      <ScanEmpty section={section} status={status} t={t} />

      {hasMatches ? (
        <>
          <MaintenanceBanner slot="orphan-banner">
            <div className="sd-maint-lead" style={TABULAR_NUMS}>
              {t('trash.orphans.banner', { count: report.totalSessions })}
            </div>
            <div className="sd-maint-meta">
              {t('trash.orphans.meta', {
                size: fileSizeText(report.totalBytes),
                parents: report.missingParents,
              })}
            </div>
          </MaintenanceBanner>

          {report.groups.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="sd-maint-label">{t('maintenance.filter.groupsHeading')}</div>
              <div style={{ borderTop: '0.5px solid var(--dsw-alias-border-l2)' }}>
                {report.groups.map((group) => {
                  const text = t('trash.orphans.group', {
                    project: projectLabel(group.projectDir, t),
                    count: group.sessions,
                    size: fileSizeText(group.bytes),
                  })
                  return (
                    <div
                      key={group.projectDir}
                      data-dsh-session-delete="orphan-group-row"
                      title={text}
                      className="sd-maint-preview-row sd-maint-row-text"
                    >
                      <span style={{ ...ELLIPSIS, minWidth: 0, flex: '1 1 auto' }}>{text}</span>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <p className="sd-maint-prose" style={{ margin: 0 }}>
              {t('trash.orphans.body')}
            </p>
            <p className="sd-maint-note" style={{ margin: 0 }}>
              {t('trash.orphans.cacheNote')}
            </p>
          </div>
        </>
      ) : null}
    </MaintenancePane>
  )
}

function AttachmentsPane({
  status,
  section,
  t,
}: {
  status: MaintenanceStatus
  section: MaintenanceSectionView<AttachmentOrphanReportWire>
  t: Translate
}): ReactElement {
  const { report, failure, notice, confirm, busy } = section
  const hasMatches = !busy && report !== null && report.count > 0
  const attachments =
    report === null
      ? []
      : report.items.map((item) => ({
          attachmentId: item.attachmentId,
          kind: 'image' as const,
          bytes: item.bytes,
        }))

  return (
    <MaintenancePane
      slot="maintenance-attachments"
      header={
        <ScanHeader
          title={t('maintenance.attachments.title')}
          hint={t('maintenance.attachments.hint')}
          status={status}
          section={section}
          t={t}
        />
      }
      action={
        hasMatches ? (
          <MaintenanceActionBar
            summary={`${t('maintenance.attachments.count', { count: report.count })} · ${fileSizeText(report.totalBytes)}`}
            label={t('maintenance.attachments.clean')}
            busy={busy}
            danger
            onClick={() => {
              section.openPreview()
            }}
          />
        ) : undefined
      }
      confirm={
        confirm && report !== null ? (
          <ConfirmDialog
            title={t('maintenance.attachments.confirm', { count: report.count })}
            closeLabel={t('common.close')}
            cancelLabel={t('common.cancel')}
            confirmLabel={t('maintenance.attachments.clean')}
            busy={busy}
            busyLabel={t('progress.working')}
            onCancel={() => section.cancel()}
            onConfirm={() => void section.clean()}
            danger
          >
            <p>{t('maintenance.attachments.body')}</p>
            {report.items.length < report.count ? (
              <p className="sd-maint-note">
                {t('maintenance.attachments.previewTruncated', {
                  shown: report.items.length,
                  total: report.count,
                })}
              </p>
            ) : null}
          </ConfirmDialog>
        ) : undefined
      }
    >
      {failure === null ? null : (
        <MaintenanceFailure
          slot="attachment-failure"
          message={failure}
          busy={busy}
          t={t}
          onRetry={() => {
            void section.scan()
          }}
        />
      )}

      <Notice message={notice} />

      <ScanEmpty section={section} status={status} t={t} />

      {hasMatches ? (
        <>
          <MaintenanceBanner slot="attachment-banner">
            <div className="sd-maint-lead" style={TABULAR_NUMS}>
              {t('maintenance.attachments.count', { count: report.count })}
              {' · '}
              {fileSizeText(report.totalBytes)}
            </div>
            <div className="sd-maint-meta">{t('maintenance.attachments.previewHint')}</div>
          </MaintenanceBanner>

          {attachments.length > 0 ? <AttachmentStrip attachments={attachments} t={t} align="start" /> : null}

          {report.items.length < report.count ? (
            <p className="sd-maint-note" style={{ margin: 0 }}>
              {t('maintenance.attachments.previewTruncated', {
                shown: report.items.length,
                total: report.count,
              })}
            </p>
          ) : null}

          <p className="sd-maint-note" style={{ margin: 0 }}>
            {t('maintenance.attachments.body')}
          </p>
        </>
      ) : null}
    </MaintenancePane>
  )
}

function ProjectionWarmSection({ warm, t }: { warm: ProjectionWarmView; t: Translate }): ReactElement {
  return (
    <section data-dsh-session-delete="maintenance-warm" className="sd-maint-sub">
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
        <div className="sd-maint-headtext">
          <div className="sd-maint-subtitle">{t('maintenance.warm.title')}</div>
          <div className="sd-maint-note">{t('maintenance.warm.hint')}</div>
        </div>
        <Button
          variant="outline"
          size="sm"
          style={{ flex: 'none' }}
          disabled={warm.busy}
          onClick={() => {
            void warm.run()
          }}
        >
          {warm.busy ? t('maintenance.warm.running') : t('maintenance.warm.run')}
        </Button>
      </div>
      {warm.failure === null ? null : (
        <MaintenanceFailure
          slot="maintenance-warm-failure"
          message={warm.failure}
          busy={warm.busy}
          t={t}
          onRetry={() => {
            void warm.run()
          }}
        />
      )}
      {warm.result === null ? null : (
        <div data-dsh-session-delete="maintenance-warm-result" className="sd-maint-lead">
          {t('maintenance.warm.result', { filled: warm.result.filled })}
          {warm.result.failed > 0 ? ` · ${t('maintenance.warm.failed', { failed: warm.result.failed })}` : ''}
        </div>
      )}
      {warm.notice === null ? null : <Notice message={warm.notice} />}
      <div className="sd-maint-note">{t('maintenance.warm.note')}</div>
    </section>
  )
}

function ProjectionPane({
  status,
  section,
  warm,
  t,
}: {
  status: MaintenanceStatus
  section: MaintenanceSectionView<ProjectionCacheOrphanReportWire>
  warm: ProjectionWarmView
  t: Translate
}): ReactElement {
  const { report, failure, notice, confirm, busy } = section
  const hasMatches = !busy && report !== null && report.count > 0

  return (
    <MaintenancePane
      slot="maintenance-projection"
      header={
        <ScanHeader
          title={t('maintenance.projection.title')}
          hint={t('maintenance.projection.hint')}
          status={status}
          section={section}
          t={t}
        />
      }
      action={
        hasMatches ? (
          <MaintenanceActionBar
            summary={t('maintenance.projection.count', { count: report.count })}
            label={t('maintenance.projection.clean')}
            busy={busy}
            danger
            onClick={() => {
              section.openPreview()
            }}
          />
        ) : undefined
      }
      confirm={
        confirm && report !== null ? (
          <ConfirmDialog
            title={t('maintenance.projection.confirm', { count: report.count })}
            closeLabel={t('common.close')}
            cancelLabel={t('common.cancel')}
            confirmLabel={t('maintenance.projection.clean')}
            busy={busy}
            busyLabel={t('progress.working')}
            onCancel={() => section.cancel()}
            onConfirm={() => void section.clean()}
          >
            <p>{t('maintenance.projection.body')}</p>
          </ConfirmDialog>
        ) : undefined
      }
    >
      {failure === null ? null : (
        <MaintenanceFailure
          slot="projection-failure"
          message={failure}
          busy={busy}
          t={t}
          onRetry={() => {
            void section.scan()
          }}
        />
      )}

      <Notice message={notice} tone="success" />

      <ScanEmpty section={section} status={status} t={t} />

      {hasMatches ? (
        <MaintenanceBanner slot="projection-banner">
          <div className="sd-maint-lead" style={TABULAR_NUMS}>
            {t('maintenance.projection.found', { count: report.count })}
          </div>
          <div className="sd-maint-meta">{t('maintenance.projection.body')}</div>
        </MaintenanceBanner>
      ) : null}

      {warm.supported === false ? null : <ProjectionWarmSection warm={warm} t={t} />}
    </MaintenancePane>
  )
}

export interface MaintenanceViewProps {
  readonly state: MaintenancePanelState
  /** 按条件移入与孤儿确认框进度轮询需要的远端面。 */
  readonly deps: MaintenanceDeps
  /** 文案（缺省 = 内置 zh；宿主 locale 服务缺席时也是它，见 `copy.ts`）。 */
  readonly t?: Translate
}

interface NavItem {
  readonly id: MaintenancePaneId
  readonly label: string
  readonly icon: ReactNode
  readonly group: NavGroup
  /** 一行短提示放在标签下：左栏不止靠名字猜每项做什么；完整说明在 title 悬停与右栏头部。 */
  readonly hint: string
  readonly title: string
  readonly status: MaintenanceStatus | null
  readonly pane: ReactNode
}

export function MaintenanceView({ state, deps, t = zhTranslate }: MaintenanceViewProps): ReactElement {
  const scene = useClientScene()
  const filter = filterStatus(state.filter, t)
  const orphans = sectionStatus({
    phase: state.orphans.phase,
    failure: state.orphans.failure,
    count: state.orphans.report?.totalSessions ?? null,
    countKey: 'maintenance.orphans.count',
    t,
  })
  const attachments = sectionStatus({
    phase: state.attachments.phase,
    failure: state.attachments.failure,
    count: state.attachments.report?.count ?? null,
    countKey: 'maintenance.attachments.count',
    t,
  })
  const projection = sectionStatus({
    phase: state.projection.phase,
    failure: state.projection.failure,
    count: state.projection.report?.count ?? null,
    countKey: 'maintenance.projection.count',
    t,
  })
  const navItems: readonly NavItem[] = [
    {
      id: 'filter',
      label: t('maintenance.filter.title'),
      icon: <IconFiltersOutlineRegular size={16} />,
      group: 'write',
      hint: t('maintenance.filter.navHint'),
      title: t('maintenance.filter.hint'),
      status: filter,
      pane: <FilterMovePane filter={state.filter} status={filter} deps={deps} t={t} />,
    },
    {
      id: 'orphans',
      label: t('maintenance.orphans.title'),
      icon: <IconFileOutlineRegular size={16} />,
      group: 'check',
      hint: t('maintenance.orphans.navHint'),
      title: t('maintenance.orphans.hint'),
      status: orphans,
      pane: <OrphansPane status={orphans} section={state.orphans} deps={deps} t={t} />,
    },
    {
      id: 'attachments',
      label: t('maintenance.attachments.title'),
      icon: <IconLinkOutlineRegular size={16} />,
      group: 'check',
      hint: t('maintenance.attachments.navHint'),
      title: t('maintenance.attachments.hint'),
      status: attachments,
      pane: <AttachmentsPane status={attachments} section={state.attachments} t={t} />,
    },
    {
      id: 'projection',
      label: t('maintenance.projection.title'),
      icon: <IconDriveOutlineRegular size={16} />,
      group: 'check',
      hint: t('maintenance.projection.navHint'),
      title: t('maintenance.projection.hint'),
      status:
        state.warm.failure !== null && projection.tone !== 'busy'
          ? { text: t('maintenance.checkFailed'), tone: 'error' }
          : projection,
      pane: <ProjectionPane status={projection} section={state.projection} warm={state.warm} t={t} />,
    },
    {
      id: 'config' as const,
      label: t('config.title'),
      icon: <IconToolsOutlineRegular size={16} />,
      group: 'config' as const,
      hint: t('config.navHint'),
      title: t('config.hint'),
      status: null,
      pane: <ConfigPane key="config" t={t} />,
    },
    {
      id: 'agent' as const,
      label: t('agent.title'),
      icon: <IconSparkOutlineRegular size={16} />,
      group: 'config' as const,
      hint: t('agent.nav'),
      title: t('agent.hint'),
      status: null,
      pane: (
        <ConfigPane
          key="agent"
          agentMode
          onAgentSaved={() => {
            const ticket = scene.capabilities.issueProbe()
            void probeCapabilities(deps).then((caps) => {
              if (!ticket.current || caps === undefined) return
              scene.capabilities.setWarm(caps.warm)
              scene.capabilities.setPurgeSelection(caps.purgeSelection)
            })
          }}
          t={t}
        />
      ),
    },
  ]
  const active = navItems.find((item) => item.id === state.activePane) ?? navItems[0]
  const navId = useId()
  const groups: readonly { readonly id: NavGroup; readonly label: string }[] = [
    { id: 'write', label: t('maintenance.group.write') },
    { id: 'check', label: t('maintenance.group.check') },
    { id: 'config' as const, label: t('maintenance.group.config') },
  ]

  return (
    <div data-dsh-session-delete="maintenance-view" className="sd-maint-shell">
      {/* 网格住这一层：容器查询匹配不到容器自身，窄档换栏只能落在外壳的内层。 */}
      <div className="sd-maint-frame">
        <nav className="sd-maint-nav" aria-label={t('maintenance.nav.label')}>
          {groups.map((group) => {
            const items = navItems.filter((item) => item.group === group.id)
            if (items.length === 0) return null
            return (
              <div key={group.id} className="sd-maint-navgroup">
                <div className="sd-maint-navgroup-label">{group.label}</div>
                {items.map((item) => {
                  const current = item.id === active?.id
                  const hintId = `${navId}-${item.id}-hint`
                  const statusId = `${navId}-${item.id}-status`
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-dsh-session-delete={`maintenance-nav-${item.id}`}
                      className="sd-maint-navitem"
                      aria-label={item.label}
                      aria-describedby={item.status === null ? hintId : `${hintId} ${statusId}`}
                      aria-current={current ? 'true' : undefined}
                      title={item.title}
                      onClick={() => {
                        state.setActivePane(item.id)
                      }}
                    >
                      <span className="sd-maint-navicon" aria-hidden="true">
                        {item.icon}
                      </span>
                      <span className="sd-maint-navcopy">
                        <span className="sd-maint-navtop">
                          <span className="sd-maint-navlabel" style={ELLIPSIS}>
                            {item.label}
                          </span>
                          {item.status === null ? null : (
                            <span className="sd-maint-status" data-tone={item.status.tone} id={statusId}>
                              {item.status.text}
                            </span>
                          )}
                        </span>
                        <span className="sd-maint-navhint" id={hintId}>
                          {item.hint}
                        </span>
                      </span>
                    </button>
                  )
                })}
              </div>
            )
          })}
          <div className="sd-maint-nav-foot">
            <IconInfoOutlineRegular size={13} />
            <span>{t('maintenance.nav.foot')}</span>
          </div>
        </nav>
        {active?.pane ?? null}
      </div>
    </div>
  )
}
