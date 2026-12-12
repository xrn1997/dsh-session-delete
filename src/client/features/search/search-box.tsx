/**
 * 两档共用的**检索框**：放大镜 + 输入 + 清除钮。查询串归面板壳（切档保留检索词、结果按新档重算），
 * 这里只画壳与转发输入——两档各写一份会走出两套键盘行为。
 *
 * `type="search"` 要留着：`role=searchbox` 是这档语义（用例按角色取框；面板拿 ref 聚焦）。WebKit / Blink 还会给
 * **有词**的框挂一颗原生清除钮，和我们自己那颗并排长成两个 ✕。判据：语义留、第二颗 ✕ 不要——原生那颗
 * 由 `layout.css` 的 `.sd-search-input` 规则收掉（那条只认这里交出的类名），清除只留这一个入口。
 *
 * `Escape` 只做一件事：有词就清空（回到清单），没词就还焦点给面板。浮层开着时由顶层浮层名单先收，
 * 不归这里（`src/client/ui/top-layer.ts` 的判据）。
 */
import type { CSSProperties, ReactElement } from 'react'
import { IconCloseOutlineRegular, IconSearchOutlineRegular } from '../../ui/icons.js'
import { SEARCH_QUERY_MAX } from '../../../shared/wire.js'
import type { Translate } from '../../lib/copy.js'

const BOX: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 5,
  flex: '1 1 240px',
  minWidth: 120,
  height: 26,
  padding: '0 7px',
  boxSizing: 'border-box',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 'var(--sd-radius-md)',
  color: 'var(--sd-label-tertiary)',
}

const INPUT: CSSProperties = {
  flex: '1 1 auto',
  minWidth: 0,
  border: 'none',
  outline: 'none',
  background: 'none',
  font: 'inherit',
  fontSize: 12,
  color: 'var(--dsw-alias-label-primary)',
}

/** 输入框 ref 的可写形态：面板要能读它来聚焦，也要让 React 在挂载/卸载时写它。 */
export interface SearchInputRef {
  current: HTMLInputElement | null
}

export interface SearchBoxProps {
  readonly query: string
  readonly onQuery: (next: string) => void
  readonly inputRef: SearchInputRef
  readonly t: Translate
}

export function SearchBox({ query, onQuery, inputRef, t }: SearchBoxProps): ReactElement {
  return (
    <span style={BOX} data-dsh-session-delete="search-box">
      <IconSearchOutlineRegular size={13} />
      <input
        ref={(node) => {
          inputRef.current = node
        }}
        type="search"
        className="sd-search-input"
        value={query}
        maxLength={SEARCH_QUERY_MAX}
        placeholder={t('search.placeholder')}
        aria-label={t('search.placeholder')}
        style={INPUT}
        onChange={(event) => {
          onQuery(event.target.value)
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          if (query === '') {
            inputRef.current?.blur()
            return
          }
          onQuery('')
        }}
      />
      {query === '' ? null : (
        <button
          type="button"
          className="sd-icon-btn"
          aria-label={t('search.clear')}
          title={t('search.clear')}
          style={{ width: 18, height: 18 }}
          onClick={() => {
            onQuery('')
          }}
        >
          <IconCloseOutlineRegular size={11} />
        </button>
      )}
    </span>
  )
}
