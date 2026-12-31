/**
 * 检索态的**取数**状态机：受控查询 → 去抖 → 首页 → 续页，外加取消与「写后重跑」。
 * 查询串归面板壳（两档共用一个检索框，切档保留检索词），这一层只回答"这个查询在这场扫描里读出了什么"。
 *
 * 三条口径：
 * ① **latest-wins = 序号 + abort**：新请求起跑即中止上一趟传输（`remote.search` 的 `signal`），旧响应落地时再按
 *    请求序号丢弃；这样改词、切档、写后重跑都走同一条路径，不必给每个调用点各配一个控制器。
 * ② **结果只追加不重排**：标题 / 会话 id 区首页给全、之后不再变；正文区按游标追加。分页期间不重排是刻意的——行跳动比慢一点更糟。
 * ③ **写后必须重跑**：恢复 / 彻底删除 / 清空成功后在飞结果立即作废并从头再问一次，否则用户会看到已经恢复掉的会话还在结果里。
 *    这条由 `refresh()` 承担，视图在清单换版（写成功后的重读）时调它——写与检索之间唯一的信号是清单身份。
 *
 * **依赖只收方法引用与原语**（不收外层包装对象、不收 `{ rowId, messageIndex }` 这种每次渲染新建的对象）：
 * 把它们放进 deps 会让"每次父组件渲染都换一个身份"变成 effect 无限重跑——真机上就是一次键入打完内存打满。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { SearchPageLike, SearchPreviewLike, SessionDeleteRemote } from '../../api/remote.js'
import type { SearchScopeWire } from '../../../shared/wire.js'
import { useLatest } from '../../state/value-store.js'

/** 输入到发请求的静默间隔：短到不打断输入节奏，长到不在每个按键上都解一次日志。 */
export const SEARCH_DEBOUNCE_MS = 250

export type SearchState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  /** `query` 是**产出这一页那次请求**的查询串（不是输入框当前值）：预览按它取数，改词还没落地时不拿新词配旧命中。
   *  `version` 每从首页重跑一次就 +1：页面级身份，供视图作废「绑在上一页命中上的预览目标」。 */
  | {
      readonly status: 'ready'
      readonly page: SearchPageLike
      readonly paging: boolean
      /** 续页失败原文（首页失败才整面 failed）：已加载结果保留，重试用同一游标。 */
      readonly pagingFailure: string | null
      readonly query: string
      readonly version: number
    }
  | { readonly status: 'failed'; readonly message: string }

export interface SearchController {
  readonly state: SearchState
  /** 输入框当前值（面板交下来的那一份；改词立刻变）。 */
  readonly query: string
  /** 产出当前结果页的查询串；没有结果（idle / loading / failed）时是 `null`。 */
  readonly resultQuery: string | null
  /** 下面两个是**属性声明而不是方法简写**：实现体都不读 `this`，属性形式才允许被摘下来转交
   *  （方法简写会被 `unbound-method` 报成可疑）。 */
  /** 结果列表触底时调用；同一游标不会被并发请求两次。 */
  readonly loadMore: () => void
  /** 写动作成功后调用：丢掉在飞结果、从首页重跑。 */
  readonly refresh: () => void
}

/** 把一页合并进已有结果：标题 / 会话 id 区只认第一页，正文区追加，跳过的会话按 `rowId`（会话单位）累积。 */
function mergePage(previous: SearchPageLike | null, next: SearchPageLike): SearchPageLike {
  if (previous === null) return next
  const skipped = [...previous.skipped]
  const seen = new Set(skipped.map((item) => item.rowId))
  for (const item of next.skipped) {
    if (seen.has(item.rowId)) continue
    seen.add(item.rowId)
    skipped.push(item)
  }
  return {
    titleHits: previous.titleHits,
    sessionIdHits: previous.sessionIdHits,
    bodyHits: [...previous.bodyHits, ...next.bodyHits],
    cursor: next.cursor,
    // `scanned` 服务端按「这一场检索已扫会话」累计（游标点之前那段由服务端补上），这里只接最新读数。
    scanned: next.scanned,
    total: next.total,
    skipped,
    // 游标失效是终局标记（`cursor:null`），不会被后续页覆盖。
    ...(next.incomplete === true ? { incomplete: true as const } : {}),
  }
}

export interface UseSearchOptions {
  readonly search: SessionDeleteRemote['search']
  readonly scope: SearchScopeWire
  /** 检索是否启用：不启用时不发请求，也不保留旧结果。 */
  readonly active: boolean
  /** 受控查询串：面板壳持有（两档共用一个检索框）。 */
  readonly query: string
}

export function useSearch({ search, scope, active, query }: UseSearchOptions): SearchController {
  const [state, setState] = useState<SearchState>({ status: 'idle' })
  /** 请求序号：落地时与当前序号不符即丢弃（latest-wins）。 */
  const seqRef = useRef(0)
  /** 已累积的页：续页要拿它合并，放 ref 避免把合并逻辑塞进 setState 的两趟渲染。 */
  const pageRef = useRef<SearchPageLike | null>(null)
  /** 在飞请求的形态：续页时挡住重复触发。 */
  const pagingRef = useRef(false)
  /** 首页版本：每次从首页重跑就 +1；续页不改（同一场检索的同一页集合）。 */
  const versionRef = useRef(0)
  /** 查询串与激活态的最新值：`run` / `refresh` 现读，避免失活档位误发检索请求。 */
  const queryRef = useLatest(query)
  const activeRef = useLatest(active)
  /** 去抖定时器句柄：`refresh()` 必须先清它，否则窗口内重跑会连发两次相同首页请求。 */
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 在飞检索的中止面：新请求起跑 / 改词 / active 转 false / 卸载都中止上一趟。 */
  const abortRef = useRef<AbortController | null>(null)
  /** 卸载后响应仍可能回来：不再往已卸的组件里写状态。 */
  const disposedRef = useRef<boolean>(false)

  const run = useCallback(
    async (cursor: string | undefined): Promise<void> => {
      seqRef.current += 1
      const seq = seqRef.current
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      const trimmed = queryRef.current.trim()
      if (trimmed === '') {
        pagingRef.current = false
        pageRef.current = null
        setState({ status: 'idle' })
        return
      }
      if (cursor === undefined) {
        pagingRef.current = false
        versionRef.current += 1
        pageRef.current = null
        setState({ status: 'loading' })
      } else {
        pagingRef.current = true
        setState((current) =>
          current.status === 'ready' ? { ...current, paging: true, pagingFailure: null } : current,
        )
      }
      const outcome = await search(
        {
          scope,
          query: trimmed,
          ...(cursor === undefined ? {} : { cursor }),
        },
        controller.signal,
      )
      // 序号守卫必须在清 `pagingRef` 之前：旧响应落地不许把新一轮在飞续页的锁清掉。
      if (disposedRef.current || seq !== seqRef.current) return
      pagingRef.current = false
      if (!outcome.ok) {
        // 续页失败不把已加载的结果整面丢掉：保留 page、挂一行原文，重试用同一游标；首页失败才整面 failed。
        setState((current) =>
          cursor !== undefined && current.status === 'ready'
            ? { ...current, paging: false, pagingFailure: outcome.failure.message }
            : { status: 'failed', message: outcome.failure.message },
        )
        return
      }
      const merged = mergePage(pageRef.current, outcome.value)
      pageRef.current = merged
      setState({
        status: 'ready',
        page: merged,
        paging: false,
        pagingFailure: null,
        query: trimmed,
        version: versionRef.current,
      })
    },
    [search, scope, queryRef],
  )

  // 输入去抖：改词即重跑首页（并作废在飞的续页与在飞的旧查询响应——序号在窗口开始就作废，不等新请求发出）。
  useEffect(() => {
    seqRef.current += 1
    // 改词/停用当场中止在飞传输：等 250ms 再去 abort 会让旧请求白跑完一整页扫描。
    abortRef.current?.abort()
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (!active || query.trim() === '') {
      pageRef.current = null
      pagingRef.current = false
      setState({ status: 'idle' })
      return
    }
    // 防抖窗口即清过期 ready：输入词已变时不再露出旧词的结果页，续页也让路等新首页。
    setState((current) =>
      current.status === 'ready' && current.query !== query.trim() ? { status: 'loading' } : current,
    )
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      void run(undefined)
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [active, query, run])

  const loadMore = useCallback(() => {
    const page = pageRef.current
    // 去抖窗口内输入框已经是新词、页仍属于上一词：这时续页会拿旧游标配新查询（服务端按契约回 400）。
    // 等窗口落地后首页会自己起跑，不在这里抢跑。
    if (page === null || page.cursor === null || pagingRef.current || timerRef.current !== null) return
    void run(page.cursor)
  }, [run])

  // 卸载时中止在飞请求：面板关掉后服务端扫描没有接收方，通道也不该继续占着。
  useEffect(() => {
    // StrictMode 的模拟卸载会先跑 cleanup 再一次 mount：这里复位，别让第一次 cleanup 把后续请求全丢掉。
    disposedRef.current = false
    return () => {
      disposedRef.current = true
      abortRef.current?.abort()
    }
  }, [])

  const refresh = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (!activeRef.current || queryRef.current.trim() === '') return
    void run(undefined)
  }, [activeRef, queryRef, run])

  // 输入词一变，当帧就撤下旧词的 ready 页：去抖窗口里不把旧结果与新输入摆在一起。
  const trimmedQuery = query.trim()
  const stale = state.status === 'ready' && state.query !== trimmedQuery
  const cleared = (!active || trimmedQuery === '') && state.status !== 'idle'
  const visibleState: SearchState = cleared ? { status: 'idle' } : stale ? { status: 'loading' } : state
  return {
    state: visibleState,
    query,
    resultQuery: visibleState.status === 'ready' ? visibleState.query : null,
    loadMore,
    refresh,
  }
}

export interface SearchPreviewState {
  readonly status: 'idle' | 'loading' | 'ready' | 'failed'
  readonly preview: SearchPreviewLike | null
  readonly message: string | null
}

export interface UseSearchPreviewOptions {
  readonly searchPreview: SessionDeleteRemote['searchPreview']
  readonly scope: SearchScopeWire
  readonly query: string
  /** 命中位置：只用它的两个原语当依赖，**不要把对象整个放进 deps**。 */
  readonly target: { readonly rowId: string; readonly messageIndex: number } | null
}

const PREVIEW_IDLE: SearchPreviewState = { status: 'idle', preview: null, message: null }

/** 预览取数：选中一条正文命中时按 `(rowId, messageIndex)` 取窗口；换选即作废旧请求（latest-wins）。 */
export function useSearchPreview({ searchPreview, scope, query, target }: UseSearchPreviewOptions): SearchPreviewState {
  const [result, setResult] = useState<SearchPreviewState>(PREVIEW_IDLE)
  const seqRef = useRef(0)
  const rowId = target?.rowId
  const messageIndex = target?.messageIndex

  // 组级动作随选中立即换目标，首帧绘制前同步撤下上一条的正文。
  useLayoutEffect(() => {
    seqRef.current += 1
    const seq = seqRef.current
    // 空查询是"正在退出检索"的中间帧：这时候发预览请求注定被判请求不对（服务端 400），直接回 idle。
    if (rowId === undefined || messageIndex === undefined || query.trim() === '') {
      setResult(PREVIEW_IDLE)
      return
    }
    setResult({ status: 'loading', preview: null, message: null })
    // 换选/清空/卸载即中止上一趟：预览是整本日志读，旧目标没有接收方时不该继续等。
    const controller = new AbortController()
    void (async () => {
      const outcome = await searchPreview({ scope, query, rowId, messageIndex }, controller.signal)
      // 中止即清理：cleanup 会 abort，落地分支不再往已换选/已卸的组件写状态。
      if (controller.signal.aborted || seq !== seqRef.current) return
      if (!outcome.ok) {
        setResult({ status: 'failed', preview: null, message: outcome.failure.message })
        return
      }
      setResult({ status: 'ready', preview: outcome.value, message: null })
    })()
    return () => {
      controller.abort()
    }
  }, [searchPreview, scope, query, rowId, messageIndex])

  return result
}
