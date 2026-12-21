/** 投影缓存面板（从 maintenance-settings.tsx 拆出）：孤儿投影缓存清理段与补暖入口。 */
import type { ReactElement } from 'react'
import type { ProjectionCacheOrphanReportWire } from '../../../shared/wire.js'
import type { Translate } from '../../lib/copy.js'
import { Button } from '../../ui/Button.js'
import { ConfirmDialog } from '../../ui/confirm-dialog.js'
import { Notice } from '../../ui/notice.js'
import { TABULAR_NUMS } from '../../ui/recipe.js'
import {
  MaintenanceActionBar,
  MaintenanceBanner,
  MaintenanceFailure,
  MaintenancePane,
  ScanEmpty,
  ScanHeader,
  type MaintenanceStatus,
} from './maintenance-parts.js'
import type { MaintenanceSectionView } from './use-maintenance-section.js'
import type { ProjectionWarmView } from './use-projection-warm.js'

export function ProjectionWarmSection({ warm, t }: { warm: ProjectionWarmView; t: Translate }): ReactElement {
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

export function ProjectionPane({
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
