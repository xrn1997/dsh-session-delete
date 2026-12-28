/** 所有命中共用结果行、光标和组级操作。命中摘录只决定阅读位置。 */
import { useEffect, useRef, type CSSProperties, type KeyboardEvent, type ReactNode, type ReactElement } from 'react'
import { assertNever } from '../../../shared/assert-never.js'
import { CARD, ROW } from '../../ui/trash-view.js'
import { ELLIPSIS, TABULAR_NUMS } from '../../ui/recipe.js'
import { IconSearchOutlineRegular, IconWarningOutlineRegular } from '../../ui/icons.js'
import { Button } from '../../ui/Button.js'
import { Checkbox } from '../../ui/Checkbox.js'
import { highlight } from './search-text.js'
import type { SearchBodyHitWire, SearchSessionIdHitWire, SearchSkippedWire } from '../../../shared/wire.js'
import { type ResultRow, type OpenTarget, excerptsOf, targetOf, hasChildHit } from './result-rows.js'
import type { Translate } from '../../lib/copy.js'
import type { SearchController } from './use-search.js'

const SECTION_HEAD: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  padding: '6px 10px 4px',
  fontSize: 11,
  lineHeight: '16px',
  color: 'var(--sd-label-tertiary)',
}

const GRID: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }

const RESULT_ROW: CSSProperties = { ...ROW, alignItems: 'center', minHeight: 54, paddingLeft: 12, cursor: 'pointer' }

const RESULT_ROW_CHECKING: CSSProperties = { ...RESULT_ROW, paddingLeft: 33, paddingRight: 12 }

const CELL: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 }

const TITLE: CSSProperties = { ...ELLIPSIS, fontSize: 14, lineHeight: '20px' }

const BADGE: CSSProperties = {
  flex: 'none',
  fontSize: 11,
  lineHeight: '16px',
  padding: '0 6px',
  borderRadius: 999,
  background: 'var(--sd-button-ghost-active-fill)',
  color: 'var(--dsw-alias-label-secondary)',
}

const COUNT: CSSProperties = {
  ...TABULAR_NUMS,
  flex: 'none',
  fontSize: 11,
  lineHeight: '16px',
  color: 'var(--sd-label-tertiary)',
}

const FAILURE: CSSProperties = {
  ...CARD,
  alignItems: 'flex-start',
  gap: 10,
  padding: '10px 12px',
  color: 'var(--dsw-alias-state-error-primary)',
}

function skippedText(skipped: readonly SearchSkippedWire[], t: Translate): string {
  const unreadable = skipped.filter((item) => item.reason === 'unreadable').length
  const tooLarge = skipped.filter((item) => item.reason === 'too-large').length
  const parts: string[] = []
  if (unreadable > 0) parts.push(`${t('search.skipped.unreadable')} ${String(unreadable)}`)
  if (tooLarge > 0) parts.push(`${t('search.skipped.tooLarge')} ${String(tooLarge)}`)
  if (parts.length === 0) return t('search.skipped', { count: skipped.length })
  return t('search.skipped.withReasons', { count: skipped.length, reasons: parts.join(t('list.separator')) })
}

export interface SearchResultsProps {
  readonly controller: SearchController
  /** 收好的结果行：面板的检索接线算一次就交进来，结果组件不再按 `controller.state.page` 重算。 */
  readonly rows: readonly ResultRow[]
  readonly selectedKey: string | null
  readonly onSelect: (row: ResultRow, target?: OpenTarget) => void
  readonly onMove: (row: ResultRow) => void
  readonly onOpenDetail: (row: ResultRow, target?: OpenTarget) => void
  readonly actionsOf: (groupId: string) => { buttons: ReactNode; failure: string | null } | null
  readonly onReloadList: () => void
  readonly selection: {
    readonly checked: ReadonlySet<string>
    readonly toggleCheck: (groupId: string) => void
    readonly rangeCheck: (groupId: string) => void
  } | null
  /** `Esc`：清空检索（确认框开着时由顶层浮层先收，事件到不了这里）。 */
  readonly onClearQuery: () => void
  /** 清册是否可用：可用才能把命中对齐到行、给出动作；不可用时不许把「读不出」折成「没有找到」。 */
  readonly listReady?: boolean
  readonly t: Translate
}

export function SearchResults({
  controller,
  rows,
  selectedKey,
  onSelect,
  onMove,
  actionsOf,
  onReloadList,
  onOpenDetail,
  onClearQuery,
  listReady = true,
  selection,
  t,
}: SearchResultsProps): ReactElement {
  const selectMode = selection !== null
  const state = controller.state
  const gridRef = useRef<HTMLDivElement | null>(null)
  const activeDescendantId = selectedKey === null ? undefined : `sd-search-row-${selectedKey}`

  /** 选中行变化（键盘 / 点击 / 自动选中）后滚进可视区：`aria-activedescendant` 不替视口做这件事。 */
  useEffect(() => {
    if (selectedKey === null) return
    const row = document.getElementById(`sd-search-row-${selectedKey}`)
    // jsdom 没有实现 `scrollIntoView`：缺席就跳过，判据本身仍成立（真机由浏览器滚）。
    if (row !== null && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' })
  }, [selectedKey])

  switch (state.status) {
    case 'failed':
      return (
        <div style={FAILURE} role="status" data-dsh-session-delete="search-failed">
          <span style={{ display: 'inline-flex', flex: 'none', paddingTop: 2 }} aria-hidden="true">
            <IconWarningOutlineRegular size={15} />
          </span>
          <span style={{ flex: '1 1 auto', minWidth: 0, wordBreak: 'break-word' }}>
            <strong style={{ display: 'block', fontWeight: 500 }}>{t('search.failed')}</strong>
            <span style={{ fontSize: 12, lineHeight: '17px' }}>{state.message}</span>
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              controller.refresh()
            }}
          >
            {t('common.retry')}
          </Button>
        </div>
      )
    case 'idle':
    case 'loading':
      return (
        <div style={{ ...SECTION_HEAD, padding: '10px 10px' }} role="status" data-dsh-session-delete="search-loading">
          {t('search.loading')}
        </div>
      )
    case 'ready':
      break
    default:
      return assertNever(state, 'SearchState')
  }

  const page = state.page
  const hitCount = rows.reduce((n, row) => n + Number(row.titleHit !== null) + row.idHits.length + row.hits.length, 0)
  const sessionCount = rows.length
  const isEmpty = rows.length === 0 && page.cursor === null && page.incomplete !== true

  const toggle = (row: ResultRow, range: boolean) => {
    onMove(row)
    if (range) selection?.rangeCheck(row.groupId)
    else selection?.toggleCheck(row.groupId)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      onClearQuery()
      return
    }
    // Ctrl/⌘+Enter 与全选归面板，不能当作行激活吞掉。
    if (event.ctrlKey || event.metaKey || event.altKey) return
    // Tab 能把焦点移到另一行的勾选框或按钮，方向键从实际焦点所在行起步。
    const focusedKey =
      event.target instanceof Element
        ? event.target.closest('[data-search-row]')?.getAttribute('data-search-row')
        : null
    const index = rows.findIndex((row) => row.key === (focusedKey ?? selectedKey))
    if (event.key === 'Enter' || (selectMode && event.key === ' ')) {
      if (event.target instanceof HTMLElement && event.target.closest('button,input')) return
      const current = rows[index]
      if (!current) return
      event.preventDefault()
      if (event.repeat) return
      if (selectMode) toggle(current, event.shiftKey)
      else onOpenDetail(current)
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const delta = event.key === 'ArrowDown' ? 1 : -1
    if (delta > 0 && index === rows.length - 1) controller.loadMore()
    const from = index < 0 ? (delta > 0 ? -1 : rows.length) : index
    const next = rows[Math.min(rows.length - 1, Math.max(0, from + delta))]
    if (!next) return
    gridRef.current?.focus()
    if (selectMode && event.shiftKey) toggle(next, true)
    else onMove(next)
  }

  const renderRow = (row: ResultRow): ReactElement => {
    const actions = actionsOf(row.groupId)
    const childHit = hasChildHit(row)
    const excerpt = (hit: SearchSessionIdHitWire | SearchBodyHitWire) => {
      const key = hit.kind === 'body' ? `body:${hit.rowId}:${hit.messageIndex}` : `id:${hit.rowId}`
      const content = (
        <>
          {hit.isChild ? <span style={BADGE}>{t('search.tag.child')}</span> : null} {highlight(hit.snippet, hit.ranges)}
        </>
      )
      // 多选时摘录是行内容，不抢焦点，点击自然交给整行。
      if (selectMode)
        return (
          <span key={key} className="sd-search-snippet" data-dsh-session-delete="search-snippet">
            {content}
          </span>
        )
      return (
        <button
          type="button"
          key={key}
          className="sd-search-snippet"
          data-dsh-session-delete="search-snippet"
          data-search-snippet-row={hit.rowId}
          onClick={(event) => {
            event.stopPropagation()
            gridRef.current?.focus()
            onSelect(row, targetOf(row, hit))
          }}
          onDoubleClick={(event) => {
            event.stopPropagation()
            onOpenDetail(row, targetOf(row, hit))
          }}
        >
          {content}
        </button>
      )
    }
    const checked = selection?.checked.has(row.groupId) ?? false
    return (
      <div
        key={row.key}
        role="row"
        id={`sd-search-row-${row.key}`}
        aria-selected={selectMode ? checked : row.key === selectedKey}
        tabIndex={-1}
        data-active={row.key === selectedKey}
        data-checking={selectMode ? 'true' : undefined}
        data-checked={selectMode && checked ? 'true' : undefined}
        style={selectMode ? RESULT_ROW_CHECKING : RESULT_ROW}
        className="sd-session-row"
        data-dsh-session-delete="search-row"
        data-search-row={row.key}
        onMouseDown={(event) => {
          // 浏览器原生 Shift+点选字发生在 mousedown；多选态拦住它以免拉出大面积文字选中。
          if (selectMode && event.shiftKey) event.preventDefault()
        }}
        onClick={(event) => {
          gridRef.current?.focus()
          if (selectMode) {
            if (event.detail < 2) toggle(row, event.shiftKey)
            return
          }
          onSelect(row)
        }}
        onDoubleClick={() => {
          if (selectMode) return
          onOpenDetail(row)
        }}
      >
        {selectMode ? (
          <div role="gridcell" className="sd-row-check-cell" style={{ display: 'flex', alignItems: 'center' }}>
            <Checkbox
              checked={checked}
              label={t('trash.select.row', { title: row.title })}
              onChange={(_next, shiftKey) => {
                toggle(row, shiftKey)
              }}
            />
          </div>
        ) : null}
        <span role="gridcell" style={CELL}>
          <span className="sd-session-title" style={TITLE} title={row.title}>
            {row.titleHit ? highlight(row.titleHit.snippet, row.titleHit.ranges) : row.title}
          </span>
          <span className="sd-result-meta">
            {row.titleHit ? <span style={BADGE}>{t('search.titleSection')}</span> : null}
            {row.idHits.length > 0 ? <span style={BADGE}>{t('search.idSection')}</span> : null}
            {row.hits.length > 0 ? (
              <>
                <span style={BADGE}>{t('search.bodySection')}</span>
                <span style={COUNT}>{t('search.hit.count', { count: row.hits.length })}</span>
              </>
            ) : null}
          </span>
          {row.idHits.map(excerpt)}
          {excerptsOf(row).map(excerpt)}
          {childHit ? <span className="sd-search-meta">{t('search.groupScope')}</span> : null}
          {actions?.failure ? (
            <span role="status" className="sd-result-failure">
              {actions.failure}
            </span>
          ) : null}
        </span>
        {actions?.buttons ? (
          <div role="gridcell" className="sd-row-actions" onDoubleClick={(event) => event.stopPropagation()}>
            {actions.buttons}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div data-dsh-session-delete="search-results" style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
      {/* 清单没读出来时结果行对齐不上，任何计数都只会把「读不出」折成「没有」：摘要整条不画。 */}
      {listReady ? (
        <div style={{ ...SECTION_HEAD, paddingBottom: 6 }} role="status" data-dsh-session-delete="search-summary">
          {t('search.summary', { sessions: sessionCount, hits: hitCount })}
        </div>
      ) : null}

      {!listReady ? (
        <div
          style={{ ...SECTION_HEAD, display: 'block', padding: '18px 12px', lineHeight: '18px' }}
          role="status"
          data-dsh-session-delete="search-list-not-ready"
        >
          <span
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--dsw-alias-label-secondary)' }}
          >
            <IconWarningOutlineRegular size={14} />
            {t('search.listNotReady')}
          </span>
          <Button size="sm" variant="ghost" onClick={onReloadList}>
            {t('common.retry')}
          </Button>
        </div>
      ) : isEmpty ? (
        <div style={{ ...SECTION_HEAD, display: 'block', padding: '18px 12px', lineHeight: '18px' }} role="status">
          <span
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--dsw-alias-label-secondary)' }}
          >
            <IconSearchOutlineRegular size={14} />
            {/* 空结果描述的是**产出这一页**的那次查询；输入框里的新词还没落地，不能拿它下结论。 */}
            {t('search.empty.title', { query: state.query })}
          </span>
          <span style={{ display: 'block', marginTop: 4, fontSize: 12 }}>{t('search.empty.hint')}</span>
        </div>
      ) : (
        <div
          role="grid"
          aria-label={t('search.results.label')}
          aria-multiselectable={selectMode ? true : undefined}
          aria-rowcount={rows.length}
          ref={gridRef}
          aria-activedescendant={activeDescendantId}
          style={GRID}
          onKeyDown={onKeyDown}
          // 焦点住在容器上、活动格由 `aria-activedescendant` 指：结果区只此一套键盘契约（不再叠 roving tabindex）。
          tabIndex={0}
        >
          {rows.map(renderRow)}
        </div>
      )}

      <SearchPageFooter controller={controller} t={t} />
    </div>
  )
}

/** 普通与多选结果共用续页、部分结果提示及失败重试。 */
function SearchPageFooter({ controller, t }: { controller: SearchController; t: Translate }) {
  const { state } = controller
  if (state.status !== 'ready') return null
  const { page } = state
  return (
    <>
      {page.cursor !== null ? (
        <div style={{ ...SECTION_HEAD, paddingTop: 8 }} role="status" data-dsh-session-delete="search-scanning">
          <span>{t('search.scanning', { done: page.scanned, total: page.total })}</span>
          {/* 续页的显式入口：只靠「↑↓ 到末行」键盘路径的话，鼠标 / 触屏用户到不了第 2 页。 */}
          <span style={{ marginLeft: 'auto' }}>
            <Button
              variant="ghost"
              size="sm"
              disabled={state.paging}
              onClick={() => {
                controller.loadMore()
              }}
            >
              {t('search.loadMore')}
            </Button>
          </span>
        </div>
      ) : null}

      {page.skipped.length > 0 ? (
        <div style={{ ...SECTION_HEAD, paddingTop: 6 }} role="status" data-dsh-session-delete="search-skipped">
          {skippedText(page.skipped, t)}
        </div>
      ) : null}

      {state.pagingFailure !== null ? (
        <div
          style={{ ...SECTION_HEAD, paddingTop: 6, color: 'var(--dsw-alias-state-error-primary)' }}
          role="status"
          data-dsh-session-delete="search-paging-failed"
        >
          <span style={{ flex: '1 1 auto', minWidth: 0, wordBreak: 'break-word' }}>
            {t('search.pagingFailed', { message: state.pagingFailure })}
          </span>
          <span style={{ marginLeft: 'auto', flex: 'none' }}>
            <Button
              variant="ghost"
              size="sm"
              disabled={state.paging}
              onClick={() => {
                controller.loadMore()
              }}
            >
              {t('common.retry')}
            </Button>
          </span>
        </div>
      ) : null}

      {page.incomplete === true ? (
        <div style={{ ...SECTION_HEAD, paddingTop: 6 }} role="status" data-dsh-session-delete="search-incomplete">
          <span>{t('search.incomplete')}</span>
          <span style={{ marginLeft: 'auto' }}>
            <Button
              variant="ghost"
              size="sm"
              disabled={state.paging}
              onClick={() => {
                controller.refresh()
              }}
            >
              {t('search.incomplete.retry')}
            </Button>
          </span>
        </div>
      ) : null}
    </>
  )
}
