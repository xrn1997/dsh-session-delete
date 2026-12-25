/** 手动预览与勾选在滚动区内完成，移入操作条常驻底部，确认框只负责复核范围和显示进度。 */
import { useEffect, useRef, type ReactElement } from 'react'
import { absoluteText, type Translate } from '../../lib/copy.js'
import { fileSizeText } from '../../lib/format.js'
import { Button } from '../../ui/Button.js'
import { Checkbox } from '../../ui/Checkbox.js'
import { ConfirmDialog } from '../../ui/confirm-dialog.js'
import { IconFiltersOutlineRegular } from '../../ui/icons.js'
import { Notice } from '../../ui/notice.js'
import { ELLIPSIS } from '../../ui/recipe.js'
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
import { FilterFields } from './filter-fields.js'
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

function reveal(node: HTMLElement | null, block: ScrollLogicalPosition = 'start'): void {
  // jsdom 没有实现 scrollIntoView。
  if (node !== null && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block })
}

export function FilterMovePane({ filter, status, deps, t }: FilterMovePaneProps): ReactElement {
  const { report, truncated, excludedIds, moving, busy } = filter
  const hasMatches = !busy && report !== null && report.totalSessions > 0
  const Row = truncated ? 'div' : 'label'
  const form = useRef<HTMLFormElement>(null)
  const results = useRef<HTMLDivElement>(null)
  // 矮视口里新报告或失败提示可能在折叠线以下；桌面端紧跟紧凑筛选栏时保持不动。
  const outcome = report ?? filter.scanFailure ?? filter.corpusMissing
  const previous = useRef(outcome)
  useEffect(() => {
    if (outcome && outcome !== previous.current) reveal(results.current, 'nearest')
    previous.current = outcome
  }, [outcome])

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
          status={status.tone === 'busy' || status.tone === 'error' ? status : undefined}
          action={
            hasMatches ? (
              <Button
                className="sd-filter-edit"
                size="sm"
                variant="outline"
                icon={<IconFiltersOutlineRegular size={15} />}
                onClick={() => {
                  form.current?.querySelector<HTMLElement>('[data-filter-trigger], input')?.focus({
                    preventScroll: true,
                  })
                  reveal(form.current)
                }}
              >
                {t('maintenance.filter.edit')}
              </Button>
            ) : null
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
      <FilterFields filter={filter} t={t} formRef={form} />

      <div className="sd-filter-results" ref={results}>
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
            <div className="sd-filter-totals" data-dsh-session-delete="filter-banner" role="status">
              <strong className="sd-filter-heading">
                {t('maintenance.filter.found', {
                  count: report.totalSessions,
                  size: fileSizeText(report.totalBytes),
                })}
                {report.missingSizeCount > 0
                  ? t('maintenance.filter.missingSize', { count: report.missingSizeCount })
                  : ''}
              </strong>
              <span className="sd-maint-prose">
                {t('maintenance.filter.foundMeta', {
                  unowned: report.unownedCount,
                  archived: report.archivedCount,
                  subagents: report.subagentCount,
                })}
              </span>
            </div>

            {truncated || followNotice !== null || filter.ownedCount > 0 ? (
              <MaintenanceBanner slot="filter-warnings">
                {truncated ? (
                  <div className="sd-maint-prose">
                    {t('maintenance.filter.previewTruncated', {
                      shown: report.preview.length,
                      total: report.totalSessions,
                    })}
                  </div>
                ) : null}
                {followNotice !== null ? <div className="sd-maint-prose">{followNotice}</div> : null}
                {filter.ownedCount > 0 ? (
                  <div className="sd-maint-prose" style={{ color: 'var(--sd-state-warn-label)' }}>
                    {t('maintenance.filter.ownedWarn', { count: filter.ownedCount })}
                  </div>
                ) : null}
              </MaintenanceBanner>
            ) : null}

            {report.groups.length > 0 ? (
              <details className="sd-filter-projects" open={report.groups.length <= 3}>
                <summary>
                  {t('maintenance.filter.groupsHeading')} ({report.groups.length})
                </summary>
                <div>
                  {report.groups.map((group) => {
                    const text = t('maintenance.filter.groupRow', {
                      project: projectLabel(group.projectDir, t),
                      count: group.count,
                      size: fileSizeText(group.bytes),
                    })
                    return (
                      <span key={group.projectDir} title={text}>
                        {text}
                      </span>
                    )
                  })}
                </div>
              </details>
            ) : null}

            {report.preview.length > 0 ? (
              <div>
                <div className="sd-filter-list-head">
                  <strong>{t('maintenance.filter.previewHeading')}</strong>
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
                {report.preview.map((item) => {
                  const title = displayNameOf(item, t)
                  const tags = [
                    filter.followingIds.has(item.sessionId) ? t('maintenance.filter.tag.following') : '',
                    item.owned ? t('maintenance.filter.tag.owned') : t('maintenance.filter.tag.unowned'),
                    item.archived ? t('maintenance.filter.tag.archived') : '',
                    item.subagent ? t('maintenance.filter.tag.subagent') : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')
                  const project = projectLabel(item.projectDir, t)
                  return (
                    <Row
                      key={item.sessionId}
                      data-dsh-session-delete="filter-preview-item"
                      className="sd-maint-preview-row sd-filter-item"
                    >
                      {truncated ? null : (
                        <Checkbox
                          checked={!excludedIds.has(item.sessionId)}
                          label={title}
                          disabled={busy}
                          onChange={() => filter.toggleItem(item.sessionId)}
                        />
                      )}
                      <span className="sd-filter-data">
                        <span className="sd-filter-name">
                          <span className="sd-maint-row-title" style={ELLIPSIS} title={title}>
                            {title}
                          </span>
                          <code className="sd-maint-row-meta" style={ELLIPSIS} title={item.sessionId}>
                            {item.sessionId}
                          </code>
                        </span>
                        <span className="sd-filter-attributes">
                          <span style={ELLIPSIS} title={project}>
                            {project}
                          </span>
                          <span>{tags}</span>
                          {item.updatedAt === undefined ? null : (
                            <span className="sd-filter-activity">
                              {item.updatedAtSource === 'prompt'
                                ? t('archive.row.lastActivity')
                                : t('archive.row.created')}{' '}
                              {absoluteText(item.updatedAt)}
                            </span>
                          )}
                        </span>
                      </span>
                      {item.sizeBytes === undefined ? null : (
                        <span className="sd-filter-bytes">{fileSizeText(item.sizeBytes)}</span>
                      )}
                    </Row>
                  )
                })}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </MaintenancePane>
  )
}
