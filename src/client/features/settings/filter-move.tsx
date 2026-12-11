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
import { IconWarningOutlineRegular } from '../../ui/icons.js'
import { Notice } from '../../ui/notice.js'
import { ELLIPSIS, TABULAR_NUMS } from '../../ui/recipe.js'
import { CARD, displayNameOf, projectLabel } from '../../ui/trash-view.js'
import { WriteProgressLine } from '../write/index.js'
import { MaintenanceFailure } from './maintenance-parts.js'
import type { FilterMoveView } from './use-filter-move.js'

export interface FilterMovePaneProps {
  readonly filter: FilterMoveView
  readonly t: Translate
}

export function FilterMovePane({ filter, t }: FilterMovePaneProps): ReactElement {
  const inputIdPrefix = useId()
  const prefixInputId = `${inputIdPrefix}-prefix`
  const titleInputId = `${inputIdPrefix}-title`
  const { report, truncated, excludedIds, moving, busy } = filter
  const hasMatches = !busy && report !== null && report.totalSessions > 0
  const allSelected = !truncated && report !== null && report.preview.length > 0 && excludedIds.size === 0

  return (
    <section data-dsh-session-delete="maintenance-filter" className="sd-maint-pane">
      <div className="sd-maint-head">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 }}>
          <div style={{ fontSize: 15, lineHeight: '21px', fontWeight: 600 }}>{t('maintenance.filter.title')}</div>
          <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
            {t('maintenance.filter.hint')}
          </div>
        </div>
        {filter.scanning ? (
          <span
            style={{
              flex: 'none',
              paddingTop: 4,
              fontSize: 12,
              lineHeight: '17px',
              color: 'var(--sd-label-tertiary)',
              whiteSpace: 'nowrap',
            }}
          >
            {t('maintenance.filter.scanning')}
          </span>
        ) : null}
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
      </div>

      <div className="sd-maint-body sd-stable-scroll">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="sd-maint-filter-grid">
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
              <label htmlFor={prefixInputId} style={{ fontSize: 12.5, lineHeight: '18px', fontWeight: 500 }}>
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
              <label htmlFor={titleInputId} style={{ fontSize: 12.5, lineHeight: '18px', fontWeight: 500 }}>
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
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12.5,
                lineHeight: '18px',
                cursor: busy ? 'default' : 'pointer',
              }}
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
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12.5,
                lineHeight: '18px',
                cursor: busy ? 'default' : 'pointer',
              }}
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

          {filter.hasCondition ? null : (
            <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
              {t('maintenance.filter.needCondition')}
            </div>
          )}
        </div>

        {filter.corpusMissing ? (
          <div
            data-dsh-session-delete="filter-corpus-missing"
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
                fontSize: 12,
                lineHeight: '17px',
                color: 'var(--dsw-alias-label-secondary)',
              }}
            >
              {t('maintenance.filter.corpusMissing')}
            </span>
          </div>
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
          <div
            data-dsh-session-delete="filter-result-failure"
            role="status"
            style={{ ...CARD, alignItems: 'flex-start', gap: 10, padding: '10px 12px' }}
          >
            <span
              style={{
                display: 'inline-flex',
                flex: 'none',
                paddingTop: 2,
                color: 'var(--dsw-alias-state-error-primary)',
              }}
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
                color: 'var(--dsw-alias-state-error-primary)',
              }}
            >
              {filter.resultFailure}
            </span>
          </div>
        )}

        {!busy && report !== null && report.totalSessions === 0 ? (
          <div
            data-dsh-session-delete="filter-empty"
            role="status"
            style={{
              ...CARD,
              padding: '10px 12px',
              fontSize: 12.5,
              lineHeight: '18px',
              color: 'var(--dsw-alias-label-secondary)',
            }}
          >
            {t('maintenance.filter.none')}
          </div>
        ) : null}

        {hasMatches ? (
          <>
            <div data-dsh-session-delete="filter-banner" style={{ ...CARD, alignItems: 'flex-start', gap: 12 }}>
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
                  {t('maintenance.filter.found', {
                    count: report.totalSessions,
                    size: fileSizeText(report.totalBytes),
                  })}
                  {report.missingSizeCount > 0
                    ? t('maintenance.filter.missingSize', { count: report.missingSizeCount })
                    : ''}
                </div>
                <div style={{ fontSize: 12, lineHeight: '16px', color: 'var(--sd-label-tertiary)' }}>
                  {t('maintenance.filter.foundMeta', {
                    unowned: report.unownedCount,
                    archived: report.archivedCount,
                    subagents: report.subagentCount,
                  })}
                </div>
                {filter.ownedCount > 0 ? (
                  <div style={{ fontSize: 12, lineHeight: '16px', color: 'var(--dsw-alias-state-warn-primary)' }}>
                    {t('maintenance.filter.ownedWarn', { count: filter.ownedCount })}
                  </div>
                ) : null}
              </div>
            </div>

            {report.groups.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 12, lineHeight: '17px', fontWeight: 500, color: 'var(--sd-label-tertiary)' }}>
                  {t('maintenance.filter.groupsHeading')}
                </div>
                <div style={{ borderTop: '0.5px solid var(--dsw-alias-border-l2)' }}>
                  {report.groups.map((group) => {
                    const text = t('maintenance.filter.groupRow', {
                      project: projectLabel(group.projectDir, t),
                      count: group.count,
                      size: fileSizeText(group.bytes),
                    })
                    return (
                      <div
                        key={group.projectDir}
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

            {report.preview.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ fontSize: 12, lineHeight: '17px', fontWeight: 500, color: 'var(--sd-label-tertiary)' }}>
                    {t('maintenance.filter.previewHeading')}
                  </div>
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
                        <div
                          style={{ display: 'flex', flexDirection: 'column', gap: 1, flex: '1 1 auto', minWidth: 0 }}
                        >
                          <div style={{ ...ELLIPSIS, fontSize: 13, lineHeight: '18px' }} title={title}>
                            {title}
                          </div>
                          <div
                            style={{
                              ...ELLIPSIS,
                              fontSize: 11.5,
                              lineHeight: '16px',
                              color: 'var(--sd-label-tertiary)',
                            }}
                          >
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
              <p style={{ margin: 0, fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>
                {t('maintenance.filter.previewTruncated', {
                  shown: report.preview.length,
                  total: report.totalSessions,
                })}
              </p>
            ) : null}
          </>
        ) : null}
      </div>

      {hasMatches ? (
        <div data-dsh-session-delete="maintenance-actionbar" className="sd-maint-actionbar">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 }}>
            <span
              style={{ fontSize: 12.5, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)', ...TABULAR_NUMS }}
            >
              {truncated
                ? t('maintenance.filter.allSummary', { total: report.totalSessions })
                : t('maintenance.filter.selectedSummary', {
                    selected: filter.selectedCount,
                    total: report.totalSessions,
                  })}
            </span>
          </div>
          <Button
            variant="primary"
            size="sm"
            disabled={filter.selectedCount === 0 || busy}
            onClick={() => {
              filter.openConfirm()
            }}
          >
            {truncated
              ? t('maintenance.filter.confirmAll', { count: report.totalSessions })
              : t('maintenance.filter.confirmSelected', { count: filter.selectedCount })}
          </Button>
        </div>
      ) : null}

      {filter.confirmOpen && report !== null ? (
        <ConfirmDialog
          title={t('maintenance.filter.confirmTitle', { count: filter.selectedCount })}
          closeLabel={t('common.close')}
          cancelLabel={t('common.cancel')}
          confirmLabel={
            truncated
              ? t('maintenance.filter.confirmAll', { count: report.totalSessions })
              : t('maintenance.filter.confirmSelected', { count: filter.selectedCount })
          }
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
          <p>{t('maintenance.filter.confirmBody')}</p>
          <WriteProgressLine face={filter.movingFace} t={t} />
          {filter.ownedCount > 0 ? (
            <p style={{ color: 'var(--dsw-alias-state-warn-primary)' }}>
              {t('maintenance.filter.confirmOwnedWarn', { count: filter.ownedCount })}
            </p>
          ) : null}
        </ConfirmDialog>
      ) : null}
    </section>
  )
}
