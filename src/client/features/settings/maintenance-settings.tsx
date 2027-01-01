/**
 * 面板「维护」档（参考 `dsh-novel` 设置页：左导航 + 满高右区 + 底部操作条）：
 * 四个维护项共用左栏切换，全部预览（按条件命中清单 / 孤儿会话项目分布 / 孤儿附件缩略图廊）
 * 直接内联铺在右侧滚动区里仔细查看，不再塞进小弹窗；确认框只做最终确认与进度展示。
 * 挂载与切档均零请求，四项状态由面板壳上的 `useMaintenancePanel` 持有。
 */
import { useId, type ReactElement, type ReactNode } from 'react'
import type { AttachmentOrphanReportWire, OrphanReportWire } from '../../../shared/wire.js'
import { probeCapabilities, type OneShotDeps } from '../../api/remote.js'
import { useClientScene } from '../../scene.js'
import { zhTranslate, type Translate } from '../../lib/copy.js'
import { fileSizeText } from '../../lib/format.js'
import { SURVEY_URL } from '../../lib/plugin.js'
import { AttachmentStrip } from '../../ui/attachment-view.js'
import { ConfirmDialog } from '../../ui/confirm-dialog.js'
import { Notice } from '../../ui/notice.js'
import { ELLIPSIS, TABULAR_NUMS } from '../../ui/recipe.js'
import {
  IconDriveOutlineRegular,
  IconFeedbackOutlineRegular,
  IconFileOutlineRegular,
  IconFiltersOutlineRegular,
  IconInfoOutlineRegular,
  IconLinkOutlineRegular,
  IconSparkOutlineRegular,
  IconToolsOutlineRegular,
} from '../../ui/icons.js'
import { projectLabel } from '../../ui/trash-view.js'
import { ConfigPane } from './config-settings.js'
import { IntegrationCatalog } from './integration-settings.js'
import { FilterMovePane } from './filter-move.js'
import {
  filterStatus,
  MaintenanceActionBar,
  MaintenanceBanner,
  MaintenanceFailure,
  MaintenancePane,
  PaneHeader,
  ScanEmpty,
  ScanHeader,
  sectionStatus,
  type MaintenanceStatus,
  type NavGroup,
} from './maintenance-parts.js'
import { ProjectionPane } from './projection-panes.js'
import { OrphanConfirm } from './orphan-confirm.js'
import type { MaintenanceDeps, MaintenancePaneId, MaintenancePanelState } from './use-maintenance.js'
import type { MaintenanceSectionView } from './use-maintenance-section.js'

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
              {t('trash.confirm.scope')} {t('trash.orphans.cacheNote')}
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
  const cacheFiles = report?.cache?.files ?? 0
  const cacheBytes = report?.cache?.bytes ?? 0
  const hasMatches = !busy && report !== null && (report.count > 0 || cacheFiles > 0)
  const orphanLabel =
    report && report.count > 0
      ? `${t('maintenance.attachments.orphanLabel')} ${t('maintenance.attachments.count', {
          count: report.count,
        })} · ${fileSizeText(report.totalBytes)}`
      : null
  const cacheLabel =
    cacheFiles > 0 ? t('maintenance.attachments.cache', { files: cacheFiles, size: fileSizeText(cacheBytes) }) : null
  const cleanLabel = orphanLabel ? t('maintenance.attachments.clean') : t('maintenance.attachments.cleanCache')
  const attachments =
    report === null
      ? []
      : report.items.map((item) => ({
          attachmentId: item.attachmentId,
          kind: item.kind ?? ('image' as const),
          ...(item.name === undefined ? {} : { name: item.name }),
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
            summary={[orphanLabel, cacheLabel].filter(Boolean).join(' · ')}
            label={cleanLabel}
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
            title={
              report.count > 0
                ? t('maintenance.attachments.confirm', { count: report.count })
                : t('maintenance.attachments.confirmCache')
            }
            closeLabel={t('common.close')}
            cancelLabel={t('common.cancel')}
            confirmLabel={cleanLabel}
            busy={busy}
            busyLabel={t('progress.working')}
            onCancel={() => section.cancel()}
            onConfirm={() => void section.clean()}
            danger
          >
            {orphanLabel ? <p>{t('maintenance.attachments.body')}</p> : null}
            {cacheLabel ? <p className="sd-maint-note">{cacheLabel}</p> : null}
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
            {orphanLabel ? (
              <div className="sd-maint-lead" style={TABULAR_NUMS}>
                {orphanLabel}
              </div>
            ) : null}
            {cacheLabel ? (
              <div className="sd-maint-lead" style={TABULAR_NUMS}>
                {cacheLabel}
              </div>
            ) : null}
            {attachments.length > 0 ? (
              <div className="sd-maint-meta">{t('maintenance.attachments.previewHint')}</div>
            ) : null}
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

          {orphanLabel ? (
            <p className="sd-maint-note" style={{ margin: 0 }}>
              {t('maintenance.attachments.body')}
            </p>
          ) : null}
        </>
      ) : null}
    </MaintenancePane>
  )
}

function SurveyPane({ t }: { t: Translate }): ReactElement {
  return (
    <MaintenancePane
      slot="maintenance-survey"
      header={<PaneHeader title={t('panel.survey.label')} hint={t('panel.survey.message')} />}
    >
      <div className="sd-maint-survey-card">
        <span className="sd-maint-survey-icon" aria-hidden="true">
          <IconFeedbackOutlineRegular size={18} />
        </span>
        <div className="sd-maint-survey-copy">
          <div className="sd-maint-lead">{t('panel.survey.label')}</div>
          <div className="sd-maint-meta sd-maint-survey-url">{SURVEY_URL}</div>
        </div>
        <a className="sd-survey-link sd-maint-survey-cta" href={SURVEY_URL} target="_blank" rel="noopener noreferrer">
          {t('panel.survey.action')}
        </a>
      </div>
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
  const nativeDelete = scene.capabilities.nativeDelete.use()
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
    count:
      state.attachments.report === null
        ? null
        : state.attachments.report.count + (state.attachments.report.cache?.files ?? 0),
    countKey: state.attachments.report?.cache?.files
      ? 'maintenance.attachments.navCount'
      : 'maintenance.attachments.count',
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
      hint: t(nativeDelete === undefined ? 'config.navHint' : 'config.navWithDelete'),
      title: t('config.hint'),
      status: null,
      pane: <ConfigPane key="config" t={t} />,
    },
    {
      id: 'integrations',
      label: t('integrations.title'),
      icon: <IconLinkOutlineRegular size={16} />,
      group: 'config',
      hint: t('integrations.settings.nav'),
      title: t('integrations.settings.hint'),
      status: null,
      pane: (
        <ConfigPane key="integrations" page="integrations" catalog={<IntegrationCatalog deps={deps} t={t} />} t={t} />
      ),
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
          page="agent"
          onAgentSaved={() => {
            const ticket = scene.capabilities.issueProbe()
            void probeCapabilities(deps).then((caps) => {
              if (!ticket.current || caps === undefined) return
              scene.capabilities.applyProbe(caps)
            })
          }}
          t={t}
        />
      ),
    },
    {
      id: 'survey' as const,
      label: t('panel.survey.label'),
      icon: <IconFeedbackOutlineRegular size={16} />,
      group: 'config' as const,
      hint: t('panel.survey.action'),
      title: t('panel.survey.message'),
      status: null,
      pane: <SurveyPane t={t} />,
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
