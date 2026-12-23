/**
 * 维护段共用块：段外壳、右区头、失败提示、结果横幅、空态与底部操作条。
 * 维护项只提供文案与子节点，外壳、图标尺寸与间距住这里，改一次各处同步。
 */
import type { ReactElement, ReactNode } from 'react'
import type { Translate } from '../../lib/copy.js'
import { BULK_DANGER, CARD } from '../../ui/trash-view.js'
import { Button } from '../../ui/Button.js'
import type { MaintenancePhase, MaintenanceSectionView } from './use-maintenance-section.js'
import type { MaintenancePanelState } from './use-maintenance.js'
import { IconCheckCircleOutlineRegular, IconSearchOutlineRegular, IconWarningOutlineRegular } from '../../ui/icons.js'

/** 维护项共用外壳：滚动列按「头 / 正文 / 操作条」排，确认框挂在滚动域外（不跟着正文滚）。 */
export function MaintenancePane({
  slot,
  header,
  action,
  confirm,
  children,
}: {
  slot: string
  header: ReactNode
  action?: ReactNode | undefined
  confirm?: ReactNode | undefined
  children: ReactNode
}): ReactElement {
  return (
    <section data-dsh-session-delete={slot} className="sd-maint-pane">
      {header}
      <div className="sd-maint-scroll">
        <div className="sd-maint-body">{children}</div>
      </div>
      {action}
      {confirm}
    </section>
  )
}

export interface MaintenanceStatus {
  readonly text: string
  readonly tone: 'idle' | 'busy' | 'error' | 'done' | 'found'
}

/** 维护项共用的右区头：标题 + 说明 + 可选状态读数 + 可选动作（各段不再各抄一份头部）。 */
export function PaneHeader({
  title,
  hint,
  status,
  action,
}: {
  title: string
  hint?: string | undefined
  status?: MaintenanceStatus | undefined
  action?: ReactNode | undefined
}): ReactElement {
  return (
    <div className="sd-maint-head">
      <div className="sd-maint-headtext">
        <div className="sd-maint-title">{title}</div>
        {hint === undefined ? null : <div className="sd-maint-note">{hint}</div>}
      </div>
      {status === undefined && action === undefined ? null : (
        <div className="sd-maint-headside">
          {status === undefined ? null : (
            <span data-dsh-session-delete="maintenance-status" className="sd-maint-status" data-tone={status.tone}>
              {status.text}
            </span>
          )}
          {action}
        </div>
      )}
    </div>
  )
}

/** 初始提示与空报告共用版式。检查入口只在头部，空报告不再显示操作条。 */
export function MaintenanceEmpty({
  message,
  done = false,
  slot = 'maintenance-empty',
}: {
  message: string
  done?: boolean
  slot?: string
}): ReactElement {
  return (
    <div data-dsh-session-delete={slot} className="sd-maint-empty" data-done={done} role="status">
      {done ? <IconCheckCircleOutlineRegular size={18} /> : <IconSearchOutlineRegular size={18} />}
      <div className="sd-maint-note">{message}</div>
    </div>
  )
}

/** 维护项的结果横幅：警示图标 + 说明行。 */
export function MaintenanceBanner({ slot, children }: { slot?: string; children: ReactNode }): ReactElement {
  return (
    <div data-dsh-session-delete={slot} style={{ ...CARD, alignItems: 'flex-start', gap: 12 }}>
      <span
        style={{ display: 'inline-flex', flex: 'none', paddingTop: 2, color: 'var(--dsw-alias-state-warn-primary)' }}
        aria-hidden="true"
      >
        <IconWarningOutlineRegular size={16} />
      </span>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 }}>{children}</div>
    </div>
  )
}

/** 维护项的底部操作条：左侧汇总、右侧唯一动作。`danger` 让主按钮走破坏色，默认中性主色。 */
export function MaintenanceActionBar({
  summary,
  label,
  busy,
  disabled = false,
  danger = false,
  onClick,
}: {
  summary: string
  label: string
  busy: boolean
  disabled?: boolean | undefined
  danger?: boolean | undefined
  onClick: () => void
}): ReactElement {
  return (
    <div data-dsh-session-delete="maintenance-actionbar" className="sd-maint-actionbar">
      <span className="sd-maint-actionbar-summary">{summary}</span>
      <Button
        variant="primary"
        size="sm"
        {...(danger ? { style: BULK_DANGER } : {})}
        disabled={busy || disabled}
        onClick={onClick}
      >
        {label}
      </Button>
    </div>
  )
}

export function MaintenanceFailure({
  slot,
  message,
  busy,
  t,
  onRetry,
}: {
  slot?: string
  message: string
  busy: boolean
  t: Translate
  onRetry: () => void
}): ReactElement {
  return (
    <div
      data-dsh-session-delete={slot}
      role="status"
      style={{ ...CARD, alignItems: 'flex-start', gap: 10, padding: '10px 12px' }}
    >
      <span
        style={{ display: 'inline-flex', flex: 'none', color: 'var(--dsw-alias-state-error-primary)' }}
        aria-hidden="true"
      >
        <IconWarningOutlineRegular size={15} />
      </span>
      <span
        className="sd-maint-note"
        style={{
          flex: '1 1 auto',
          minWidth: 0,
          wordBreak: 'break-word',
          color: 'var(--dsw-alias-state-error-primary)',
        }}
      >
        {message}
      </span>
      <Button variant="outline" size="sm" style={{ flex: 'none' }} disabled={busy} onClick={onRetry}>
        {t('common.retry')}
      </Button>
    </div>
  )
}

export type MaintenanceCountKey =
  | 'maintenance.orphans.count'
  | 'maintenance.attachments.count'
  | 'maintenance.attachments.navCount'
  | 'maintenance.projection.count'

/** 左栏项目分三组：批量写、检查与清理、设置。分组只改导航的组织方式，不改变右栏的档位与状态归属。 */
export type NavGroup = 'write' | 'check' | 'config'

/** 导航与页头使用同一份检查状态。 */
export function sectionStatus(input: {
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
export function filterStatus(filter: MaintenancePanelState['filter'], t: Translate): MaintenanceStatus {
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
export function ScanHeader({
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

export function ScanEmpty({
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
