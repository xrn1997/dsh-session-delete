/**
 * 面板「维护」档（参考 `dsh-novel` 设置页：左导航 + 满高右区 + 底部操作条）：
 * 四个维护项共用左栏切换，全部预览（按条件命中清单 / 孤儿会话项目分布 / 孤儿附件缩略图廊）
 * 直接内联铺在右侧滚动区里仔细查看，不再塞进小弹窗；确认框只做最终确认与进度展示。
 * 挂载与切档均零请求，四项状态由面板壳上的 `useMaintenancePanel` 持有。
 */
import type { ReactElement, ReactNode } from 'react'
import type {
  AttachmentOrphanReportWire,
  OrphanReportWire,
  ProjectionCacheOrphanReportWire,
} from '../../../shared/wire.js'
import type { ConfigDeps, OneShotDeps } from '../../api/remote.js'
import { zhTranslate, type Translate } from '../../lib/copy.js'
import { fileSizeText } from '../../lib/format.js'
import { AttachmentStrip } from '../../ui/attachment-view.js'
import { Button } from '../../ui/Button.js'
import { ConfirmDialog } from '../../ui/confirm-dialog.js'
import { Notice } from '../../ui/notice.js'
import { ELLIPSIS, TABULAR_NUMS } from '../../ui/recipe.js'
import { projectLabel } from '../../ui/trash-view.js'
import { ConfigPane } from './config-settings.js'
import { FilterMovePane } from './filter-move.js'
import {
  MaintenanceActionBar,
  MaintenanceBanner,
  MaintenanceEmpty,
  MaintenanceFailure,
  MaintenancePane,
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

function statusText(input: {
  phase: MaintenancePhase | null
  failure: string | null
  count: number | null
  countKey: MaintenanceCountKey
  t: Translate
}): string {
  if (input.phase === 'cleaning') return input.t('maintenance.cleaning')
  if (input.phase === 'scanning') return input.t('maintenance.scanning')
  if (input.failure !== null) return input.t('maintenance.checkFailed')
  if (input.count === null) return input.t('maintenance.notScanned')
  if (input.count === 0) return input.t('maintenance.none')
  return input.t(input.countKey, { count: input.count })
}

/** 孤儿三段共用的头部装配：状态读数与「检查」按钮都由段自己的状态机给。 */
function ScanHeader({
  title,
  hint,
  count,
  countKey,
  section,
  t,
}: {
  title: string
  hint: string
  count: number | null
  countKey: MaintenanceCountKey
  section: Pick<MaintenanceSectionView<unknown>, 'busy' | 'phase' | 'failure' | 'scan'>
  t: Translate
}): ReactElement {
  return (
    <PaneHeader
      title={title}
      hint={hint}
      status={statusText({ phase: section.phase, failure: section.failure, count, countKey, t })}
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

function OrphansPane({
  section,
  deps,
  t,
}: {
  section: MaintenanceSectionView<OrphanReportWire>
  deps: OneShotDeps
  t: Translate
}): ReactElement {
  const { report, failure, notice, secondaryNotice, idle, confirm, busy } = section
  const hasMatches = !busy && report !== null && report.totalSessions > 0
  return (
    <MaintenancePane
      slot="maintenance-orphans"
      header={
        <ScanHeader
          title={t('maintenance.orphans.title')}
          hint={t('maintenance.orphans.hint')}
          count={report?.totalSessions ?? null}
          countKey="maintenance.orphans.count"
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

      {idle ? <MaintenanceEmpty message={t('maintenance.notScannedHint')} /> : null}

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
  section,
  t,
}: {
  section: MaintenanceSectionView<AttachmentOrphanReportWire>
  t: Translate
}): ReactElement {
  const { report, failure, notice, idle, confirm, busy } = section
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
          count={report?.count ?? null}
          countKey="maintenance.attachments.count"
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

      {idle ? <MaintenanceEmpty message={t('maintenance.notScannedHint')} /> : null}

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
  section,
  warm,
  t,
}: {
  section: MaintenanceSectionView<ProjectionCacheOrphanReportWire>
  warm: ProjectionWarmView
  t: Translate
}): ReactElement {
  const { report, failure, notice, idle, confirm, busy } = section
  const hasMatches = !busy && report !== null && report.count > 0

  return (
    <MaintenancePane
      slot="maintenance-projection"
      header={
        <ScanHeader
          title={t('maintenance.projection.title')}
          hint={t('maintenance.projection.hint')}
          count={report?.count ?? null}
          countKey="maintenance.projection.count"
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

      {idle ? <MaintenanceEmpty message={t('maintenance.notScannedHint')} /> : null}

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
  /** 按条件移入、孤儿确认框进度轮询与可选可调项读写需要的远端面。 */
  readonly deps: MaintenanceDeps & Partial<ConfigDeps>
  /** 文案（缺省 = 内置 zh；宿主 locale 服务缺席时也是它，见 `copy.ts`）。 */
  readonly t?: Translate
}

interface NavItem {
  readonly id: MaintenancePaneId
  readonly label: string
  readonly count: number | null
  readonly hasError: boolean
  readonly sepBefore?: boolean
  readonly pane: ReactNode
}

export function MaintenanceView({ state, deps, t = zhTranslate }: MaintenanceViewProps): ReactElement {
  const hasConfig = deps.config !== undefined && deps.saveConfig !== undefined
  const navItems: readonly NavItem[] = [
    {
      id: 'filter',
      label: t('maintenance.filter.title'),
      count: state.filter.report?.totalSessions ?? null,
      hasError: state.filter.scanFailure !== null || state.filter.resultFailure !== null,
      pane: <FilterMovePane filter={state.filter} deps={deps} t={t} />,
    },
    {
      id: 'orphans',
      label: t('maintenance.orphans.title'),
      count: state.orphans.report?.totalSessions ?? null,
      hasError: state.orphans.failure !== null,
      pane: <OrphansPane section={state.orphans} deps={deps} t={t} />,
    },
    {
      id: 'attachments',
      label: t('maintenance.attachments.title'),
      count: state.attachments.report?.count ?? null,
      hasError: state.attachments.failure !== null,
      pane: <AttachmentsPane section={state.attachments} t={t} />,
    },
    {
      id: 'projection',
      label: t('maintenance.projection.title'),
      count: state.projection.report?.count ?? null,
      hasError: state.projection.failure !== null || state.warm.failure !== null,
      pane: <ProjectionPane section={state.projection} warm={state.warm} t={t} />,
    },
    ...(hasConfig
      ? [
          {
            id: 'config' as const,
            label: t('config.title'),
            count: null,
            hasError: false,
            sepBefore: true,
            pane: <ConfigPane deps={deps} t={t} />,
          },
        ]
      : []),
  ]
  const active = navItems.find((item) => item.id === state.activePane) ?? navItems[0]

  return (
    <div data-dsh-session-delete="maintenance-view" className="sd-maint-shell">
      {/* 网格住这一层：容器查询匹配不到容器自身，窄档换栏只能落在外壳的内层。 */}
      <div className="sd-maint-frame">
        <nav className="sd-maint-nav" aria-label={t('maintenance.nav.label')}>
          {navItems.map((item) => {
            const current = item.id === active?.id
            return (
              <button
                key={item.id}
                type="button"
                data-dsh-session-delete={`maintenance-nav-${item.id}`}
                className={item.sepBefore === true ? 'sd-maint-navitem has-group-sep' : 'sd-maint-navitem'}
                aria-current={current ? 'true' : undefined}
                onClick={() => {
                  state.setActivePane(item.id)
                }}
              >
                <span style={ELLIPSIS}>{item.label}</span>
                {item.count !== null || item.hasError ? (
                  <span className="sd-maint-navmeta">
                    {item.hasError ? <span className="sd-maint-navdot" aria-hidden="true" /> : null}
                    {item.count === null ? null : <span className="sd-maint-navcount">{item.count}</span>}
                  </span>
                ) : null}
              </button>
            )
          })}
        </nav>
        {active?.pane ?? null}
      </div>
    </div>
  )
}
