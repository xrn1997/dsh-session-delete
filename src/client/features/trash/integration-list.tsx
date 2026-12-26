/** 其他会话与回收站、归档共用分组网格及导航。只打开当前选中的记录，不按悬停预读。 */
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { Translate } from '../../lib/copy.js'
import { Checkbox } from '../../ui/Checkbox.js'
import { displayNameOf, type ProjectGroup } from '../../ui/trash-view.js'
import {
  integrationRole,
  integrationTitle,
  itemId,
  moveId,
  STATUS_FILTERS,
  type Group,
  type IntegrationItem,
} from './integration-rows.js'
import { SessionList, useRowFocus, type ListDom, type SessionRowView } from './session-list.js'
import { useTrashNav } from './trash-nav.js'
import { useListSelection } from './use-list-selection.js'

const DOM: ListDom = { kind: 'integrations', idAttr: 'data-integration-row-id' }
const sectionIdOf = (item: IntegrationItem) => item.group.id

export function useIntegrationList({
  rows,
  groups,
  split,
  scope,
  readBlocked,
  writeBlocked,
}: {
  rows: readonly IntegrationItem[]
  groups: readonly ProjectGroup<IntegrationItem>[]
  split: boolean
  scope: RefObject<HTMLElement | null>
  readBlocked: boolean
  writeBlocked: boolean
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const focusRow = useRowFocus(listRef, DOM.idAttr)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [drilled, setDrilled] = useState(false)
  const selection = useListSelection({ rows, groups, idOf: itemId, checkIdOf: moveId, sectionIdOf })
  const selected = rows.find((item) => item.id === activeId)
  const detailMounted = split || (drilled && selected !== undefined)
  const returning = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (split) setDrilled(false)
    if (!drilled && returning.current !== null) {
      focusRow(returning.current)
      returning.current = null
    }
  }, [drilled, focusRow, split])
  const back = useCallback(() => {
    returning.current = activeId
    setDrilled(false)
  }, [activeId])
  const select = useCallback(
    (item: IntegrationItem, options?: { drill?: boolean }) => {
      if (readBlocked) return
      setActiveId(item.id)
      setDrilled(!split && options?.drill === true)
    },
    [readBlocked, split],
  )
  const nav = useTrashNav({
    ordered: selection.ordered,
    idOf: itemId,
    selectedId: activeId,
    selectMode: selection.selectMode,
    drillEnabled: !split,
    drilled,
    select,
    toggleCheck: (id) => {
      if (!writeBlocked) selection.toggleCheck(id)
    },
    rangeCheck: (id) => {
      if (!writeBlocked) selection.rangeCheck(id)
    },
    enterSelect: (id) => {
      if (!writeBlocked) selection.enterSelect(id)
    },
    back,
    focusRow,
    scope,
  })
  function reset() {
    setActiveId(null)
    setDrilled(false)
    selection.uncheckIds(selection.checkedIds)
  }
  return { nav, activeId, selected, listRef, selection, detailMounted, select, back, reset, readBlocked, writeBlocked }
}

interface Props {
  browser: ReturnType<typeof useIntegrationList>
  groups: readonly ProjectGroup<IntegrationItem>[]
  refreshing: boolean
  failures: ReadonlyMap<string, string>
  titles: ReadonlyMap<string, string>
  onMove: (groups: Group[]) => void
  onManage: (group: Group) => void
  onReviewNotes: (preview: NonNullable<Group['segmentNotes']>) => void
  t: Translate
}

export function IntegrationList({
  browser,
  groups,
  refreshing,
  failures,
  titles,
  onMove,
  onManage,
  onReviewNotes,
  t,
}: Props) {
  const { nav, activeId, select, selection, listRef, readBlocked, writeBlocked } = browser
  const anchors = new Map(selection.choices?.visible.map(({ group, id }) => [group.id, id]))
  const rowOf = useCallback(
    (item: IntegrationItem): SessionRowView => {
      const { id, row } = item
      const title = displayNameOf({ sessionId: row.sessionId, title: integrationTitle(row, titles) }, t)
      const meta = [
        row.reason === 'protected' ? t('integrations.protected') : '',
        row.location === 'conflict' && row.readSource ? t(STATUS_FILTERS[row.readSource]) : '',
        row.location === 'session' && row.archived ? t('archive.detail.status') : t(STATUS_FILTERS[row.location]),
        row.hasSegmentNote ? t('integrations.hasNote') : '',
        integrationRole(item.group, row, t),
      ]
        .filter(Boolean)
        .join(' · ')
      const open = () => select(item, { drill: true })
      return {
        id,
        title,
        titleTip: `${title} · ${row.sessionId}`,
        meta,
        metaTip: meta,
        failure: failures.get(row.sessionId) ?? null,
        checkLabel: null,
        previewLabel: t('list.select.preview', { title }),
        previewText: t('list.select.previewShort'),
        onSelect: open,
        onPreview: open,
        actions: null,
      }
    },
    [select, t, failures, titles],
  )
  return (
    <SessionList
      dom={DOM}
      listRef={listRef}
      gridLabel={t('integrations.title')}
      refreshing={refreshing}
      notice={null}
      groups={groups}
      groupCheckLabel={(label) => t('integrations.checkPlugin', { title: label })}
      groupBadge={({ rows }) => {
        const installation = rows[0]?.group.installation
        return (
          installation && (
            <span className="sd-integration-status" data-installation={installation}>
              {t(STATUS_FILTERS[installation])}
            </span>
          )
        )
      }}
      sectionHeading={({ group }, previous) => {
        if (group === previous?.group) return null
        const showSource = group.sourceLabel !== group.pluginLabel && group.sourceLabel !== group.label
        const anchor = anchors.get(group.id)
        const notes = group.segmentNotes
        let shift = false
        return (
          <div className="sd-integration-conversation">
            {anchor && selection.selectMode && (
              <Checkbox
                checked={selection.checked.has(group.id)}
                disabled={writeBlocked}
                label={t('integrations.checkGroup', { title: group.label })}
                onClick={(event) => {
                  shift = event.shiftKey
                }}
                onChange={() => {
                  if (shift) selection.rangeCheck(anchor)
                  else selection.toggleCheck(anchor)
                }}
              />
            )}
            <div>
              {showSource && <span>{group.sourceLabel}</span>}
              <strong title={group.label}>{group.label}</strong>
              {group.noteCount > 0 && <span>{t('integrations.notesCount', { count: group.noteCount })}</span>}
              {!notes &&
                group.blocked &&
                (group.blocked !== 'protected' || group.installation === 'uninstalled') &&
                !group.trashEntryIds.length && <span>{t(`integrations.reason.${group.blocked}`)}</span>}
            </div>
            {notes && !selection.selectMode && (
              <button
                type="button"
                className="sd-sub-btn"
                aria-description={group.label}
                disabled={writeBlocked}
                onClick={() => onReviewNotes(notes)}
              >
                {t('integrations.cleanNotes')}
              </button>
            )}
            {group.trashEntryIds.length > 0 && !selection.selectMode && (
              <button
                type="button"
                className="sd-sub-btn"
                aria-description={group.label}
                disabled={writeBlocked}
                onClick={() => onManage(group)}
              >
                {t('integrations.manage')}
              </button>
            )}
            {anchor && !selection.selectMode && (
              <button
                type="button"
                className="sd-sub-btn"
                aria-label={t('integrations.moveGroup', { title: group.label })}
                disabled={writeBlocked}
                onClick={() => onMove([group])}
              >
                {t('integrations.move')}
              </button>
            )}
          </div>
        )
      }}
      selection={selection}
      disabled={readBlocked}
      selectionDisabled={writeBlocked}
      nav={nav}
      activeId={activeId}
      rowOf={rowOf}
      t={t}
    />
  )
}
