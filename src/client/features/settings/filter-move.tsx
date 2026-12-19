/**
 * 面板「维护」档里的「按条件移入回收站」工作区：
 * 上方填写筛选条件并点「筛选预览」，命中汇总、按项目分布与完整命中会话清单直接内联铺在右区滚动域里，
 * 支持行内逐条勾选或全选/取消全选；底部操作条常驻汇总与执行按钮，点击只出紧凑确认框与写入进度行。
 */
import { useId, type ReactElement } from 'react'
import type { Translate } from '../../lib/copy.js'
import { fileSizeText } from '../../lib/format.js'
import { Button } from '../../ui/Button.js'
import { Checkbox } from '../../ui/Checkbox.js'
import { ConfirmDialog } from '../../ui/confirm-dialog.js'
import { Notice } from '../../ui/notice.js'
import { ELLIPSIS, TABULAR_NUMS } from '../../ui/recipe.js'
import { displayNameOf, projectLabel } from '../../ui/trash-view.js'
import type { ProgressDeps } from '../../api/remote.js'
import { useWriteProgress, WriteProgressLine } from '../write/index.js'
import {
  MaintenanceActionBar,
  MaintenanceBanner,
  MaintenanceEmpty,
  type MaintenanceStatus,
  MaintenanceFailure,
  MaintenancePane,
  PaneHeader,
} from './maintenance-parts.js'
import type { FilterMoveView } from './use-filter-move.js'

export interface FilterMovePaneProps {
  readonly filter: FilterMoveView
  readonly status: MaintenanceStatus
  readonly deps: ProgressDeps
  readonly t: Translate
}

function FilterMoveProgress({
  deps,
  ids,
  busy,
  t,
}: {
  deps: ProgressDeps
  ids: readonly string[]
  busy: boolean
  t: Translate
}): ReactElement {
  const face = useWriteProgress(deps, { action: 'delete', ids }, busy)
  return <WriteProgressLine face={face} t={t} />
}

export function FilterMovePane({ filter, status, deps, t }: FilterMovePaneProps): ReactElement {
  const inputIdPrefix = useId()
  const prefixInputId = `${inputIdPrefix}-prefix`
  const titleInputId = `${inputIdPrefix}-title`
  const { report, truncated, excludedIds, moving, busy } = filter
  const hasMatches = !busy && report !== null && report.totalSessions > 0
  const allSelected = !truncated && report !== null && report.preview.length > 0 && excludedIds.size === 0
  const following = filter.affectedCount - filter.selectedCount
  const followNotice =
    following > 0 ? t('maintenance.filter.following', { selected: filter.selectedCount, following }) : null
  const moveLabel = truncated
    ? t('maintenance.filter.confirmAll', { count: filter.affectedCount })
    : t('maintenance.filter.confirmSelected', { count: filter.affectedCount })

  return (
    <MaintenancePane
      slot="maintenance-filter"
      header={
        <PaneHeader
          title={t('maintenance.filter.title')}
          hint={t('maintenance.filter.hint')}
          status={status}
          action={
            <Button
              variant="outline"
              size="sm"
              style={{ flex: 'none' }}
              disabled={!filter.hasCondition || busy}
              onClick={() => {
                void filter.runScan()
              }}
            >
              {t('maintenance.filter.scan')}
            </Button>
          }
        />
      }
      action={
        hasMatches ? (
          <MaintenanceActionBar
            summary={
              truncated
                ? t('maintenance.filter.allSummary', { total: report.totalSessions })
                : t('maintenance.filter.selectedSummary', {
                    selected: filter.selectedCount,
                    total: report.totalSessions,
                  })
            }
            label={moveLabel}
            busy={busy}
            disabled={filter.selectedCount === 0}
            onClick={() => {
              filter.openConfirm()
            }}
          />
        ) : undefined
      }
      confirm={
        filter.confirmOpen && report !== null ? (
          <ConfirmDialog
            title={t('maintenance.filter.confirmTitle', { count: filter.affectedCount })}
            closeLabel={t('common.close')}
            cancelLabel={t('common.cancel')}
            confirmLabel={moveLabel}
            confirmDisabled={filter.selectedCount === 0}
            busy={moving !== null}
            busyLabel={
              moving === null
                ? t('progress.working')
                : t('maintenance.filter.movingProgress', { done: moving.done, total: moving.total })
            }
            onCancel={() => {
              filter.closeConfirm()
            }}
            onConfirm={() => {
              void filter.runMove()
            }}
          >
            {followNotice !== null ? <p>{followNotice}</p> : null}
            <p>{t('maintenance.filter.confirmBody')}</p>
            <FilterMoveProgress deps={deps} ids={filter.movingIds} busy={moving !== null} t={t} />
            {filter.ownedCount > 0 ? (
              <p style={{ color: 'var(--dsw-alias-state-warn-primary)' }}>
                {t('maintenance.filter.confirmOwnedWarn', { count: filter.ownedCount })}
              </p>
            ) : null}
          </ConfirmDialog>
        ) : undefined
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div className="sd-maint-filter-grid">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
            <label htmlFor={prefixInputId} className="sd-maint-field-label">
              {t('maintenance.filter.idPrefix')}
            </label>
            <input
              id={prefixInputId}
              className="sd-config-input"
              type="text"
              disabled={busy}
              value={filter.idPrefix}
              placeholder={t('maintenance.filter.idPrefixPlaceholder')}
              style={{ width: '100%' }}
              onChange={(event) => {
                filter.setIdPrefix(event.target.value)
              }}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
            <label htmlFor={titleInputId} className="sd-maint-field-label">
              {t('maintenance.filter.titleQuery')}
            </label>
            <input
              id={titleInputId}
              className="sd-config-input"
              type="text"
              disabled={busy}
              value={filter.titleQuery}
              placeholder={t('maintenance.filter.titleQueryPlaceholder')}
              style={{ width: '100%' }}
              onChange={(event) => {
                filter.setTitleQuery(event.target.value)
              }}
            />
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 18, flexWrap: 'wrap' }}>
          <label
            className="sd-maint-row-text"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: busy ? 'default' : 'pointer' }}
          >
            <Checkbox
              checked={filter.unownedOnly}
              label={t('maintenance.filter.unownedOnly')}
              disabled={busy}
              onChange={() => {
                filter.toggleUnownedOnly()
              }}
            />
            <span>{t('maintenance.filter.unownedOnly')}</span>
          </label>
          <label
            className="sd-maint-row-text"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: busy ? 'default' : 'pointer' }}
          >
            <Checkbox
              checked={filter.archivedOnly}
              label={t('maintenance.filter.archivedOnly')}
              disabled={busy}
              onChange={() => {
                filter.toggleArchivedOnly()
              }}
            />
            <span>{t('maintenance.filter.archivedOnly')}</span>
          </label>
        </div>

        {filter.hasCondition ? null : <div className="sd-maint-note">{t('maintenance.filter.needCondition')}</div>}
      </div>

      {filter.corpusMissing ? (
        <Notice slot="filter-corpus-missing" message={t('maintenance.filter.corpusMissing')} tone="muted" />
      ) : null}

      {filter.scanFailure === null ? null : (
        <MaintenanceFailure
          slot="filter-failure"
          message={filter.scanFailure}
          busy={busy}
          t={t}
          onRetry={() => {
            void filter.runScan()
          }}
        />
      )}

      <Notice message={filter.resultNotice} tone="success" />
      {filter.resultFailure === null ? null : (
        <Notice slot="filter-result-failure" message={filter.resultFailure} tone="error" />
      )}

      {status.tone === 'done' ? (
        <MaintenanceEmpty slot="filter-empty" message={t('maintenance.filter.none')} done />
      ) : null}

      {hasMatches ? (
        <>
          <MaintenanceBanner slot="filter-banner">
            <div className="sd-maint-lead" style={TABULAR_NUMS}>
              {t('maintenance.filter.found', {
                count: report.totalSessions,
                size: fileSizeText(report.totalBytes),
              })}
              {report.missingSizeCount > 0
                ? t('maintenance.filter.missingSize', { count: report.missingSizeCount })
                : ''}
            </div>
            <div className="sd-maint-meta">
              {t('maintenance.filter.foundMeta', {
                unowned: report.unownedCount,
                archived: report.archivedCount,
                subagents: report.subagentCount,
              })}
            </div>
            {followNotice !== null ? <div className="sd-maint-meta">{followNotice}</div> : null}
            {filter.ownedCount > 0 ? (
              <div className="sd-maint-meta" style={{ color: 'var(--dsw-alias-state-warn-primary)' }}>
                {t('maintenance.filter.ownedWarn', { count: filter.ownedCount })}
              </div>
            ) : null}
          </MaintenanceBanner>

          {report.groups.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="sd-maint-label">{t('maintenance.filter.groupsHeading')}</div>
              <div style={{ borderTop: '0.5px solid var(--dsw-alias-border-l2)' }}>
                {report.groups.map((group) => {
                  const text = t('maintenance.filter.groupRow', {
                    project: projectLabel(group.projectDir, t),
                    count: group.count,
                    size: fileSizeText(group.bytes),
                  })
                  return (
                    <div key={group.projectDir} title={text} className="sd-maint-preview-row sd-maint-row-text">
                      <span style={{ ...ELLIPSIS, minWidth: 0, flex: '1 1 auto' }}>{text}</span>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}

          {report.preview.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div className="sd-maint-label">{t('maintenance.filter.previewHeading')}</div>
                {truncated ? null : (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      if (allSelected) filter.selectNone()
                      else filter.selectAll()
                    }}
                  >
                    {allSelected ? t('batch.bar.selectNone') : t('batch.bar.selectAll')}
                  </Button>
                )}
              </div>
              <div style={{ borderTop: '0.5px solid var(--dsw-alias-border-l2)' }}>
                {report.preview.map((item) => {
                  const title = displayNameOf(item, t)
                  const checked = !excludedIds.has(item.sessionId)
                  const tags = [
                    filter.followingIds.has(item.sessionId) ? t('maintenance.filter.tag.following') : '',
                    item.owned ? t('maintenance.filter.tag.owned') : t('maintenance.filter.tag.unowned'),
                    item.archived ? t('maintenance.filter.tag.archived') : '',
                    item.subagent ? t('maintenance.filter.tag.subagent') : '',
                    item.sizeBytes === undefined ? '' : fileSizeText(item.sizeBytes),
                  ]
                    .filter(Boolean)
                    .join(' · ')
                  return (
                    <div
                      key={item.sessionId}
                      data-dsh-session-delete="filter-preview-item"
                      className="sd-maint-preview-row"
                    >
                      {truncated ? null : (
                        <Checkbox
                          checked={checked}
                          label={title}
                          disabled={busy}
                          onChange={() => {
                            filter.toggleItem(item.sessionId)
                          }}
                        />
                      )}
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flex: '1 1 auto', minWidth: 0 }}>
                        <div className="sd-maint-row-title" style={ELLIPSIS} title={title}>
                          {title}
                        </div>
                        <div className="sd-maint-row-meta" style={ELLIPSIS}>
                          <code>{item.sessionId}</code>
                          {' · '}
                          {tags}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}

          {truncated ? (
            <p className="sd-maint-note" style={{ margin: 0 }}>
              {t('maintenance.filter.previewTruncated', {
                shown: report.preview.length,
                total: report.totalSessions,
              })}
            </p>
          ) : null}
        </>
      ) : null}
    </MaintenancePane>
  )
}
