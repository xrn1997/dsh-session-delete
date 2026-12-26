/** 其他会话与回收站、归档共用分组网格及导航。只打开当前选中的记录，不按悬停预读。 */
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { IntegrationRowWire } from '../../../shared/wire.js'
import type { Translate } from '../../lib/copy.js'
import { IconTrashOutlineRegular } from '../../ui/icons.js'
import { displayNameOf, type ProjectGroup } from '../../ui/trash-view.js'
import { canMove, integrationTitle, itemId, moveId, STATUS_FILTERS, type IntegrationItem } from './integration-rows.js'
import { SessionList, useRowFocus, type ListDom, type SessionRowView } from './session-list.js'
import { useTrashNav } from './trash-nav.js'
import { useListSelection } from './use-list-selection.js'

const DOM: ListDom = { kind: 'integrations', idAttr: 'data-integration-row-id' }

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
  const selection = useListSelection({ rows, groups, idOf: itemId, checkIdOf: moveId })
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
  onMove: (rows: IntegrationRowWire[]) => void
  t: Translate
}

export function IntegrationList({ browser, groups, refreshing, failures, titles, onMove, t }: Props) {
  const { nav, activeId, select, selection, listRef, readBlocked, writeBlocked } = browser
  const rowOf = useCallback(
    (item: IntegrationItem): SessionRowView => {
      const { id, row, links } = item
      const title = displayNameOf({ sessionId: row.sessionId, title: integrationTitle(row, titles) }, t)
      const group = links[0]?.group
      const movable = canMove(row)
      const meta = [
        movable ? t('integrations.movable') : row.reason === 'protected' ? t('integrations.protected') : '',
        row.location === 'conflict' && row.readSource ? t(STATUS_FILTERS[row.readSource]) : '',
        row.location === 'session' && row.archived ? t('archive.detail.status') : t(STATUS_FILTERS[row.location]),
        t(`integrations.role.${row.role}`) + (row.order === undefined ? '' : ` #${row.order}`),
        group && group.label !== group.pluginLabel ? group.label : '',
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
        checkLabel: t('trash.select.row', { title }),
        previewLabel: t('list.select.preview', { title }),
        previewText: t('list.select.previewShort'),
        onSelect: open,
        onPreview: open,
        actions: movable ? (
          <button
            type="button"
            className="sd-icon-btn sd-row-action sd-icon-btn-danger"
            aria-label={t('archive.row.delete')}
            title={t('archive.row.deleteHint')}
            disabled={writeBlocked}
            onClick={(event) => {
              event.stopPropagation()
              onMove([row])
            }}
          >
            <IconTrashOutlineRegular size={14} />
          </button>
        ) : null,
      }
    },
    [select, t, failures, titles, writeBlocked, onMove],
  )
  return (
    <SessionList
      dom={DOM}
      listRef={listRef}
      gridLabel={t('integrations.title')}
      refreshing={refreshing}
      notice={null}
      groups={groups}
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
