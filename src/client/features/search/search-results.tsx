/**
 * 检索结果视图：标题与会话 id 命中区（零延迟、首页给全）+ 正文命中区（按游标追加）+ 状态行。
 *
 * 三条口径：
 * ① **区不混**：标题 / 会话 id 命中按清册来、一次给全；正文命中来自日志扫描、随页追加。混成一列会让"精准命中"
 *    被后面几十条正文命中压住——用户最先要的往往就是标题或 id 对得上的那条。
 * ② **一区一行是按会话算的**：正文命中在线上是一条消息一处，界面按 `groupId` 收成一行（行上最多两条摘录、
 *    右侧「已加载 N 处」）。行身份是判别式联合：标题行只有标题命中、会话 id 行只有 id 命中、正文行只有正文命中——消费者不拿到
 *    另一种分支，就不会在调用点再写一遍哨兵判断。
 * ③ **"没搜到"与"没搜成"分开**：空态只说"没有找到这个查询"，跳过的会话另起一行说"N 个会话未参与检索"——
 *    读不出的会话不是"没有"，界面不能替它下结论（ADR-0074 决定第 3 条）。
 */
import { useCallback, useEffect, useRef, type CSSProperties, type KeyboardEvent, type ReactElement } from 'react'
import { assertNever } from '../../../shared/assert-never.js'
import { CARD, ROW } from '../../ui/trash-view.js'
import { ELLIPSIS, TABULAR_NUMS } from '../../ui/recipe.js'
import { IconSearchOutlineRegular, IconWarningOutlineRegular } from '../../ui/icons.js'
import { Button } from '../../ui/Button.js'
import { highlight } from './search-text.js'
import type {
  SearchBodyHitWire,
  SearchPageWire,
  SearchSessionIdHitWire,
  SearchSkippedWire,
  SearchTitleHitWire,
} from '../../../shared/wire.js'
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

const RESULT_ROW: CSSProperties = { ...ROW, alignItems: 'flex-start', paddingRight: 10, cursor: 'pointer' }

const CELL: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 }

const TITLE: CSSProperties = { ...ELLIPSIS, fontSize: 14, lineHeight: '20px' }

/** 会话 id 行的第二行：命中展示的是 id，真正认得出会话的是组根的显示名。 */
const SECONDARY: CSSProperties = {
  ...ELLIPSIS,
  fontSize: 12,
  lineHeight: '17px',
  color: 'var(--sd-label-tertiary)',
}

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

interface ResultRowBase {
  /** 行的稳定身份：标题、会话 id 与正文区同名会话会同时出现，所以前缀分家（`title:x` / `sessionId:x` / `body:x`）。 */
  readonly key: string
  readonly groupId: string
}

/** 标题命中行：一条标题命中，一行一条。 */
export interface TitleResultRow extends ResultRowBase {
  readonly kind: 'title'
  readonly hit: SearchTitleHitWire
}

/** 会话 id 命中行：一行一条命中会话，命中摘录是 id 本身；`title` 是所在组根的显示名。 */
export interface SessionIdResultRow extends ResultRowBase {
  readonly kind: 'sessionId'
  readonly title: string
  readonly hit: SearchSessionIdHitWire
}

/** 正文命中行：同一会话的命中消息收成一行（行上只画前两条摘录）。 */
export interface BodyResultRow extends ResultRowBase {
  readonly kind: 'body'
  /** 会话显示名（面板清单给的）：正文行的标题用它；标题 / 会话 id 行画命中摘录本身。 */
  readonly title: string
  readonly hits: readonly SearchBodyHitWire[]
  readonly isChild: boolean
}

/** 结果行：判别式联合，`kind` 决定带的是哪种命中。 */
export type ResultRow = TitleResultRow | SessionIdResultRow | BodyResultRow

/** 一行上最多画几条摘录：再多就把结果区撑成正文了。 */
export const ROW_SNIPPET_LIMIT = 2

/** 把一页命中收成结果行：标题与会话 id 区按线上序、正文区按 `groupId` 首次出现序聚合。 */
export function resultRowsOf(
  page: Pick<SearchPageWire, 'titleHits' | 'sessionIdHits' | 'bodyHits'>,
  titleOf: (groupId: string) => string | null,
): ResultRow[] {
  const rows: ResultRow[] = []
  for (const hit of page.titleHits) {
    if (titleOf(hit.groupId) === null) continue
    rows.push({ key: `title:${hit.groupId}`, kind: 'title', groupId: hit.groupId, hit })
  }
  for (const hit of page.sessionIdHits) {
    const title = titleOf(hit.groupId)
    if (title === null) continue
    rows.push({ key: `sessionId:${hit.rowId}`, kind: 'sessionId', groupId: hit.groupId, title, hit })
  }
  const byGroup = new Map<string, SearchBodyHitWire[]>()
  for (const hit of page.bodyHits) {
    const existing = byGroup.get(hit.groupId)
    if (existing === undefined) byGroup.set(hit.groupId, [hit])
    else existing.push(hit)
  }
  for (const [groupId, hits] of byGroup) {
    const title = titleOf(groupId)
    if (title === null) continue
    rows.push({
      key: `body:${groupId}`,
      kind: 'body',
      groupId,
      title,
      hits,
      isChild: hits.some((hit) => hit.isChild),
    })
  }
  return rows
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
  /** 选中行的 key（`title:x` / `sessionId:x` / `body:x`）。 */
  readonly selectedKey: string | null
  /** 单击 / 勾选一条结果行（窄档会下钻到它的预览或详情）。 */
  readonly onSelect: (row: ResultRow) => void
  /** 方向键移动选中：**只移高亮**，窄档不下钻。缺省回退到 `onSelect`（原语直渲面）。 */
  readonly onMove?: ((row: ResultRow) => void) | undefined
  /** 点行内某条摘录：把预览目标换到那一处（组行可能混着父 / 子会话的命中）。 */
  readonly onSelectHit?: ((row: BodyResultRow, hit: SearchBodyHitWire) => void) | undefined
  /** Enter / 双击：打开这一行的完整详情（正文行定位到命中消息所在会话，标题 / 会话 id 行打开该会话详情）。 */
  readonly onOpenDetail: (row: ResultRow) => void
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
  onSelectHit,
  onOpenDetail,
  onClearQuery,
  listReady = true,
  t,
}: SearchResultsProps): ReactElement {
  const state = controller.state
  const gridRef = useRef<HTMLDivElement | null>(null)

  const attachGrid = useCallback(
    (node: HTMLDivElement | null) => {
      gridRef.current = node
      if (node === null) return
      const id = selectedKey === null ? null : `sd-search-row-${selectedKey}`
      if (id === null) node.removeAttribute('aria-activedescendant')
      else node.setAttribute('aria-activedescendant', id)
    },
    [selectedKey],
  )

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
  const titleRows = rows.filter((row): row is TitleResultRow => row.kind === 'title')
  const sessionIdRows = rows.filter((row): row is SessionIdResultRow => row.kind === 'sessionId')
  const bodyRows = rows.filter((row): row is BodyResultRow => row.kind === 'body')
  const hitCount = rows.reduce((sum, row) => sum + (row.kind === 'body' ? row.hits.length : 1), 0)
  /** 「N 个会话」数的是**会话**不是行：同一会话可能既有标题 / 会话 id 命中又有正文命中，数行会把一条会话数两遍。 */
  const sessionCount = new Set(rows.map((row) => row.groupId)).size
  const isEmpty = rows.length === 0 && page.cursor === null && page.incomplete !== true

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      onClearQuery()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Enter') return
    const index = rows.findIndex((row) => row.key === selectedKey)
    if (event.key === 'Enter') {
      // 焦点在行内摘录钮上时让位于原生按钮点击（切换预览目标），不劫持成打开整本详情。
      if (event.target instanceof HTMLElement && event.target.closest('button') !== null) return
      const current = index < 0 ? undefined : rows[index]
      if (current === undefined) return
      event.preventDefault()
      onOpenDetail(current)
      return
    }
    event.preventDefault()
    const delta = event.key === 'ArrowDown' ? 1 : -1
    if (delta > 0 && index === rows.length - 1) controller.loadMore()
    const from = index < 0 ? (delta > 0 ? -1 : rows.length) : index
    const next = rows[Math.min(rows.length - 1, Math.max(0, from + delta))]
    // 方向键是「移光标」不是「激活」：窄档若走 onSelect 会立刻下钻，结果列与容器焦点一起消失。
    if (next !== undefined) (onMove ?? onSelect)(next)
  }

  const renderRow = (row: ResultRow): ReactElement => {
    const isChild = row.kind === 'body' ? row.isChild : row.kind === 'sessionId' ? row.hit.isChild : false
    return (
      <div
        key={row.key}
        role="row"
        id={`sd-search-row-${row.key}`}
        aria-selected={row.key === selectedKey}
        tabIndex={-1}
        data-active={row.key === selectedKey}
        style={RESULT_ROW}
        className="sd-session-row"
        data-dsh-session-delete="search-row"
        data-search-row={row.key}
        onClick={() => {
          gridRef.current?.focus()
          onSelect(row)
        }}
        onDoubleClick={() => {
          onOpenDetail(row)
        }}
      >
        <span role="gridcell" style={CELL}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            {/* 标题 / 会话 id 行画的是命中摘录本身（服务端在**这一串**上算的 ranges，套到完整标题或归档 label 上会错位）；
                正文行的 `ranges` 属于摘录，套到标题上同样是错位高亮——正文行只画纯标题。 */}
            <span className="sd-session-title" style={TITLE}>
              {row.kind === 'body' ? row.title : highlight(row.hit.snippet, row.hit.ranges)}
            </span>
            {row.kind === 'title' ? <span style={BADGE}>{t('search.tag.title')}</span> : null}
            {row.kind === 'sessionId' ? <span style={BADGE}>{t('search.tag.sessionId')}</span> : null}
            {isChild ? <span style={BADGE}>{t('search.tag.child')}</span> : null}
            {row.kind === 'body' ? (
              <span style={COUNT}>{t('search.hit.count', { count: row.hits.length })}</span>
            ) : null}
          </span>
          {row.kind === 'sessionId' ? <span style={SECONDARY}>{row.title}</span> : null}
          {row.kind === 'body'
            ? row.hits.slice(0, ROW_SNIPPET_LIMIT).map((hit) => (
                // 同一行可能混着父 / 子两个会话的命中，`messageIndex` 会重复：key 要带 rowId。
                // 每条摘录可点选：行是组域、预览是会话域，组行里的子会话命中要靠点摘录才走得到。
                <button
                  key={`${hit.rowId}:${String(hit.messageIndex)}`}
                  type="button"
                  className="sd-search-snippet"
                  data-dsh-session-delete="search-snippet"
                  data-search-snippet-row={hit.rowId}
                  onClick={(event) => {
                    event.stopPropagation()
                    gridRef.current?.focus()
                    onSelectHit?.(row, hit)
                  }}
                  // 双击摘录是「切换预览目标」，不许冒泡成整行（= 打开完整详情）。
                  onDoubleClick={(event) => {
                    event.stopPropagation()
                  }}
                >
                  {highlight(hit.snippet, hit.ranges)}
                </button>
              ))
            : null}
        </span>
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
          aria-rowcount={
            rows.length +
            (titleRows.length > 0 ? 1 : 0) +
            (sessionIdRows.length > 0 ? 1 : 0) +
            (bodyRows.length > 0 ? 1 : 0)
          }
          ref={attachGrid}
          style={GRID}
          onKeyDown={onKeyDown}
          // 焦点住在容器上、活动格由 `aria-activedescendant` 指：结果区只此一套键盘契约（不再叠 roving tabindex）。
          tabIndex={0}
        >
          {titleRows.length > 0 ? (
            <>
              <div role="row" style={SECTION_HEAD}>
                <span role="gridcell">{t('search.titleSection')}</span>
              </div>
              {titleRows.map(renderRow)}
            </>
          ) : null}
          {sessionIdRows.length > 0 ? (
            <>
              <div role="row" style={SECTION_HEAD}>
                <span role="gridcell">{t('search.idSection')}</span>
              </div>
              {sessionIdRows.map(renderRow)}
            </>
          ) : null}
          {bodyRows.length > 0 ? (
            <>
              <div role="row" style={SECTION_HEAD}>
                <span role="gridcell">{t('search.bodySection')}</span>
              </div>
              {bodyRows.map(renderRow)}
            </>
          ) : null}
        </div>
      )}

      <SearchPageFooter controller={controller} t={t} />
    </div>
  )
}

/** 普通结果与多选清单共用续页、部分结果提示及失败重试。 */
export function SearchPageFooter({ controller, t }: { controller: SearchController; t: Translate }) {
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
