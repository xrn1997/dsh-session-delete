/**
 * 两档共用的**检索框**：放大镜 + 输入 + 清除钮。查询串归面板壳（切档保留检索词、结果按新档重算），
 * 这里只画壳与转发输入——两档各写一份会走出两套键盘行为。
 *
 * `type="search"` 要留着：`role=searchbox` 是这档语义（用例按角色取框；面板拿 ref 聚焦）。WebKit / Blink 还会给
 * **有词**的框挂一颗原生清除钮，和我们自己那颗并排长成两个 ✕。判据：语义留、第二颗 ✕ 不要——原生那颗
 * 由 `layout-detail.css` 的 `.sd-search-input` 规则收掉（那条只认这里交出的类名），清除只留这一个入口。
 *
 * `Escape` 只做一件事：有词就清空（回到清单），没词就还焦点给面板。浮层开着时由顶层浮层名单先收，
 * 不归这里（`src/client/ui/top-layer.ts` 的判据）。
 */
import { useClientScene } from '../../scene.js'
import type { ReactElement } from 'react'
import { IconCloseOutlineRegular, IconSearchOutlineRegular } from '../../ui/icons.js'
import { SEARCH_QUERY_MAX } from '../../../shared/wire.js'
import type { Translate } from '../../lib/copy.js'

/** 输入框 ref 的可写形态：面板要能读它来聚焦，也要让 React 在挂载/卸载时写它。 */
export interface SearchInputRef {
  current: HTMLInputElement | null
}

export interface SearchBoxProps {
  readonly label?: string | undefined
  readonly query: string
  readonly onQuery: (next: string) => void
  readonly inputRef: SearchInputRef
  readonly t: Translate
}

export function SearchBox({
  query,
  onQuery,
  inputRef,
  t,
  label = t('search.placeholder'),
}: SearchBoxProps): ReactElement {
  const binding = useClientScene().searchBinding.use()
  return (
    <span className="sd-search-box" data-dsh-session-delete="search-box">
      <IconSearchOutlineRegular size={17} />
      <input
        ref={(node) => {
          inputRef.current = node
        }}
        type="search"
        className="sd-search-input sd-search-field"
        value={query}
        maxLength={SEARCH_QUERY_MAX}
        placeholder={label}
        aria-label={label}
        aria-keyshortcuts={binding?.aria}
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
      {query === '' ? (
        binding && <kbd className="sd-search-kbd">{binding.keys.join(' ')}</kbd>
      ) : (
        <button
          type="button"
          className="sd-icon-btn sd-search-clear"
          aria-label={t('search.clear')}
          title={t('search.clear')}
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
