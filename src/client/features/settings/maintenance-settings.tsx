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
import { IconWarningOutlineRegular } from '../../ui/icons.js'
import { Notice } from '../../ui/notice.js'
import { ELLIPSIS, TABULAR_NUMS } from '../../ui/recipe.js'
import { BULK_DANGER, CARD, projectLabel } from '../../ui/trash-view.js'
import { ConfigPane } from './config-settings.js'
import { FilterMovePane } from './filter-move.js'
import { MaintenanceFailure } from './maintenance-parts.js'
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

/** 孤儿三段共用的右区头：标题 + 说明 + 状态 + 检查按钮。 */
function PaneHeader({
  title,
  hint,
  count,
  countKey,
  section,
  onScan,
  t,
}: {
  title: string
  hint: string
  count: number | null
  countKey: MaintenanceCountKey
  section: Pick<MaintenanceSectionView<unknown>, 'busy' | 'phase' | 'failure'>
  onScan: () => void
  t: Translate
}): ReactElement {
  const status = statusText({ phase: section.phase, failure: section.failure, count, countKey, t })
  return (
    <div className="sd-maint-head">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 }}>
        <div style={{ fontSize: 15, lineHeight: '21px', fontWeight: 600 }}>{title}</div>
        <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>{hint}</div>
      </div>
      <span
        data-dsh-session-delete="maintenance-status"
        style={{
          flex: 'none',
          paddingTop: 4,
          fontSize: 12,
          lineHeight: '17px',
          color: 'var(--sd-label-tertiary)',
          whiteSpace: 'nowrap',
        }}
      >
        {status}
      </span>
      <Button variant="outline" size="sm" style={{ flex: 'none' }} disabled={section.busy} onClick={onScan}>
        {t('maintenance.scan')}
      </Button>
    </div>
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
  const { report, failure, notice, secondaryNotice, confirm, busy } = section
  const hasMatches = !busy && report !== null && report.totalSessions > 0
  return (
    <section data-dsh-session-delete="maintenance-orphans" className="sd-maint-pane">
      <PaneHeader
        title={t('maintenance.orphans.title')}
        hint={t('maintenance.orphans.hint')}
        count={report?.totalSessions ?? null}
        countKey="maintenance.orphans.count"
        section={section}
        onScan={() => {
          void section.scan()
        }}
        t={t}
      />

      <div className="sd-maint-body sd-stable-scroll">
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

        {notice === null ? null : (
          <div
            data-dsh-session-delete="orphan-notice"
            role="status"
            style={{ ...CARD, alignItems: 'flex-start', gap: 10, padding: '10px 12px' }}
          >
            <span
              style={{ display: 'inline-flex', flex: 'none', paddingTop: 2, color: 'var(--sd-label-tertiary)' }}
              aria-hidden="true"
            >
              <IconWarningOutlineRegular size={15} />
            </span>
            <span
              style={{
                flex: '1 1 auto',
                minWidth: 0,
                wordBreak: 'break-word',
                fontSize: 12,
                lineHeight: '17px',
                color: 'var(--dsw-alias-label-secondary)',
              }}
            >
              {notice}
            </span>
          </div>
        )}

        <Notice message={secondaryNotice} />

        {hasMatches ? (
          <>
            <div data-dsh-session-delete="orphan-banner" style={{ ...CARD, alignItems: 'flex-start', gap: 12 }}>
              <span
                style={{
                  display: 'inline-flex',
                  flex: 'none',
                  paddingTop: 2,
                  color: 'var(--dsw-alias-state-warn-primary)',
                }}
                aria-hidden="true"
              >
                <IconWarningOutlineRegular size={16} />
              </span>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 }}>
                <div style={{ fontSize: 13, lineHeight: '19px', ...TABULAR_NUMS }}>
                  {t('trash.orphans.banner', { count: report.totalSessions })}
                </div>
                <div style={{ fontSize: 12, lineHeight: '16px', color: 'var(--sd-label-tertiary)' }}>
                  {t('trash.orphans.meta', {
                    size: fileSizeText(report.totalBytes),
                    parents: report.missingParents,
                  })}
                </div>
              </div>
            </div>

            {report.groups.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 12, lineHeight: '17px', fontWeight: 500, color: 'var(--sd-label-tertiary)' }}>
                  {t('maintenance.filter.groupsHeading')}
                </div>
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
                        className="sd-maint-preview-row"
                        style={{ fontSize: 12.5, lineHeight: '18px' }}
                      >
                        <span style={{ ...ELLIPSIS, minWidth: 0, flex: '1 1 auto' }}>{text}</span>
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : null}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, lineHeight: '17px' }}>
              <p style={{ margin: 0, color: 'var(--dsw-alias-label-secondary)' }}>{t('trash.orphans.body')}</p>
              <p style={{ margin: 0, color: 'var(--sd-label-tertiary)' }}>{t('trash.orphans.cacheNote')}</p>
            </div>
          </>
        ) : null}
      </div>

      {hasMatches ? (
        <div data-dsh-session-delete="maintenance-actionbar" className="sd-maint-actionbar">
          <span
            style={{
              flex: '1 1 auto',
              minWidth: 0,
              fontSize: 12.5,
              lineHeight: '18px',
              color: 'var(--dsw-alias-label-secondary)',
              ...TABULAR_NUMS,
            }}
          >
            {t('trash.orphans.banner', { count: report.totalSessions })} · {fileSizeText(report.totalBytes)}
          </span>
          <Button
            variant="primary"
            size="sm"
            style={BULK_DANGER}
            disabled={busy}
            onClick={() => {
              section.openPreview()
            }}
          >
            {t('trash.orphans.clean')}
          </Button>
        </div>
      ) : null}

      {confirm && report !== null ? (
        <OrphanConfirm
          deps={deps}
          report={report}
          busy={busy}
          t={t}
          onCancel={() => section.cancel()}
          onConfirm={() => void section.clean()}
        />
      ) : null}
    </section>
  )
}

function AttachmentsPane({
  section,
  t,
}: {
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
    <section data-dsh-session-delete="maintenance-attachments" className="sd-maint-pane">
      <PaneHeader
        title={t('maintenance.attachments.title')}
        hint={t('maintenance.attachments.hint')}
        count={report?.count ?? null}
        countKey="maintenance.attachments.count"
        section={section}
        onScan={() => {
          void section.scan()
        }}
        t={t}
      />

      <div className="sd-maint-body sd-stable-scroll">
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

        {hasMatches ? (
          <>
            <div data-dsh-session-delete="attachment-banner" style={{ ...CARD, alignItems: 'flex-start', gap: 12 }}>
              <span
                style={{
                  display: 'inline-flex',
                  flex: 'none',
                  paddingTop: 2,
                  color: 'var(--dsw-alias-state-warn-primary)',
                }}
                aria-hidden="true"
              >
                <IconWarningOutlineRegular size={16} />
              </span>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 }}>
                <div style={{ fontSize: 13, lineHeight: '19px', ...TABULAR_NUMS }}>
                  {t('maintenance.attachments.count', { count: report.count })}
                  {' · '}
                  {fileSizeText(report.totalBytes)}
                </div>
                <div style={{ fontSize: 12, lineHeight: '16px', color: 'var(--sd-label-tertiary)' }}>
                  {t('maintenance.attachments.previewHint')}
                </div>
              </div>
            </div>

            {attachments.length > 0 ? <AttachmentStrip attachments={attachments} t={t} align="start" /> : null}

            {report.items.length < report.count ? (
              <p style={{ margin: 0, fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
                {t('maintenance.attachments.previewTruncated', {
                  shown: report.items.length,
                  total: report.count,
                })}
              </p>
            ) : null}

            <p style={{ margin: 0, fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
              {t('maintenance.attachments.body')}
            </p>
          </>
        ) : null}
      </div>

      {hasMatches ? (
        <div data-dsh-session-delete="maintenance-actionbar" className="sd-maint-actionbar">
          <span
            style={{
              flex: '1 1 auto',
              minWidth: 0,
              fontSize: 12.5,
              lineHeight: '18px',
              color: 'var(--dsw-alias-label-secondary)',
              ...TABULAR_NUMS,
            }}
          >
            {t('maintenance.attachments.count', { count: report.count })} · {fileSizeText(report.totalBytes)}
          </span>
          <Button
            variant="primary"
            size="sm"
            style={BULK_DANGER}
            disabled={busy}
            onClick={() => {
              section.openPreview()
            }}
          >
            {t('maintenance.attachments.clean')}
          </Button>
        </div>
      ) : null}

      {confirm && report !== null ? (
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
            <p style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
              {t('maintenance.attachments.previewTruncated', {
                shown: report.items.length,
                total: report.count,
              })}
            </p>
          ) : null}
        </ConfirmDialog>
      ) : null}
    </section>
  )
}

function ProjectionWarmSection({ warm, t }: { warm: ProjectionWarmView; t: Translate }): ReactElement {
  return (
    <section
      data-dsh-session-delete="maintenance-warm"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        minWidth: 0,
        borderTop: '0.5px solid var(--dsw-alias-border-l2)',
        paddingTop: 14,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 }}>
          <div style={{ fontSize: 13.5, lineHeight: '19px', fontWeight: 500 }}>{t('maintenance.warm.title')}</div>
          <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
            {t('maintenance.warm.hint')}
          </div>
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
        <div data-dsh-session-delete="maintenance-warm-result" style={{ fontSize: 13, lineHeight: '19px' }}>
          {t('maintenance.warm.result', { filled: warm.result.filled })}
          {warm.result.failed > 0 ? ` · ${t('maintenance.warm.failed', { failed: warm.result.failed })}` : ''}
        </div>
      )}
      {warm.notice === null ? null : <Notice message={warm.notice} />}
      <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
        {t('maintenance.warm.note')}
      </div>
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
  const { report, failure, notice, confirm, busy } = section
  const hasMatches = !busy && report !== null && report.count > 0

  return (
    <section data-dsh-session-delete="maintenance-projection" className="sd-maint-pane">
      <PaneHeader
        title={t('maintenance.projection.title')}
        hint={t('maintenance.projection.hint')}
        count={report?.count ?? null}
        countKey="maintenance.projection.count"
        section={section}
        onScan={() => {
          void section.scan()
        }}
        t={t}
      />

      <div className="sd-maint-body sd-stable-scroll">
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

        {hasMatches ? (
          <div data-dsh-session-delete="projection-banner" style={{ ...CARD, alignItems: 'flex-start', gap: 12 }}>
            <span
              style={{
                display: 'inline-flex',
                flex: 'none',
                paddingTop: 2,
                color: 'var(--dsw-alias-state-warn-primary)',
              }}
              aria-hidden="true"
            >
              <IconWarningOutlineRegular size={16} />
            </span>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 }}>
              <div style={{ fontSize: 13, lineHeight: '19px', ...TABULAR_NUMS }}>
                {t('maintenance.projection.found', { count: report.count })}
              </div>
              <div style={{ fontSize: 12, lineHeight: '16px', color: 'var(--sd-label-tertiary)' }}>
                {t('maintenance.projection.body')}
              </div>
            </div>
            <Button
              variant="outline"
              size="sm"
              style={{ flex: 'none' }}
              disabled={busy}
              onClick={() => {
                section.openPreview()
              }}
            >
              {t('maintenance.projection.clean')}
            </Button>
          </div>
        ) : null}

        <ProjectionWarmSection warm={warm} t={t} />
      </div>

      {confirm && report !== null ? (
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
      ) : null}
    </section>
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
      pane: <FilterMovePane filter={state.filter} t={t} />,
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
  )
}
