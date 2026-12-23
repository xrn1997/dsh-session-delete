/**
 * 检索态的**选中与预览状态机**（两档共用）：结果行选中、预览目标、自动选中、清空还原、写后重跑、跳转落点解析。
 *
 * 为什么抽出来：这段逻辑原先在两档各写一份（约百行×2），改一处忘另一处就长出「同一个 bug 修两遍」。
 * 差异全部走回调注入——行→条目查找、真正选中哪一条、标题 / 会话 id 行自动喂右栏、清空时还原哪一份选中；
 * 状态机本身不认识回收站还是归档。
 *
 * 四条口径：
 * ① **预览目标绑在结果行 + 页版本上**：同一行的「上一处 / 下一处」由服务端给的相邻命中下标改目标；首页每次重跑
 *    页版本 +1，绑在旧页上的目标在请求前就失效——不会拿新查询 + 旧命中位置去打一次注定 400 的整本日志读。
 * ② **行是组域、预览是会话域**：组行可以混着父 / 子两个会话的命中；行内每条摘录都可点选为预览目标，
 *    相邻命中链只在同一会话内走（服务端只读请求 `rowId` 那一本日志）。
 * ③ **清空检索还原进入前的选中**：检索期间右栏跟着结果行走是临时的；「在完整详情中打开」是显式跳目标，
 *    调用方先 `cancelRestore()`，不许被还原覆盖。视图在检索态挂载（切档往返）也算一次进入。
 * ④ **写后重跑只认清单换版**：`listVersion` 是视图给的稳定身份（不是每帧新建的对象）。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useSearchPreview, type SearchPreviewState } from './use-search.js'
import { useLatest } from '../../state/value-store.js'
import type { SessionDeleteRemote } from '../../api/remote.js'
import type { SearchBodyHitWire, SearchPreviewWire, SearchScopeWire } from '../../../shared/wire.js'
import type { BodyResultRow, ResultRow, SessionIdResultRow, TitleResultRow } from './search-results.js'

/** 预览目标：结果行 key + 实际命中行 + 会话内消息下标 + 所属页版本。 */
interface PreviewTarget {
  readonly rowKey: string
  readonly rowId: string
  readonly messageIndex: number
  readonly version: number
}

/** 「在完整详情中打开」要用的落点：命中会话 + 消息下标（非消息命中为 `null`）+ 命中消息时间（拿不到时间时为 `null`）。 */
export interface OpenTarget {
  readonly rowId: string
  readonly messageIndex: number | null
  readonly time: number | null
}

/** 预览导航的三格：位置 / 相邻是否存在 / 两个动作（由服务端相邻命中下标驱动）。 */
export interface PreviewActions {
  readonly hitIndex: number
  readonly hitCount: number
  readonly canPrev: boolean
  readonly canNext: boolean
  readonly onPrev: () => void
  readonly onNext: () => void
}

export interface SearchViewStateInput<TSelection> {
  /** 结果视图是否露面（查询词非空且不在多选态）：自动选中与预览只在这时跑。 */
  readonly active: boolean
  /** 检索会话是否开着（查询词非空）：还原点只在进入 / 退出检索时捕获与还原，多选态让结果视图退场不算退出检索。 */
  readonly searching: boolean
  readonly rows: readonly ResultRow[]
  readonly searchPreview: SessionDeleteRemote['searchPreview']
  readonly scope: SearchScopeWire
  /** 产出当前结果页的那次查询串（`resultQuery ?? ''`）。 */
  readonly query: string
  /** 页版本：首页每次重跑 +1；绑在旧版本上的预览目标不再发请求。 */
  readonly pageVersion: number
  /** 清单换版的稳定身份（视图传 `listRows` 数组）：变了就重跑检索；每帧新建对象会让 effect 每帧重跑。 */
  readonly listVersion: unknown
  /** 预览栏是否在眼前（宽档，或窄档已下钻/选中）：不在时自动选中与方向键移动不付整本日志的预览读。 */
  readonly previewMounted?: boolean
  /** 写动作成功后重跑检索（调用方给；状态机只在清单换版时调它）。 */
  readonly refresh: () => void
  /**
   * 还原点：**值只有一个主人**（面板的检索接线那一层），本状态机只在 active 翻转时叫它。
   * 原先这里还私存一份 `savedPickRef`，与面板壳的 ref、视图的 capture 回调各存一份，三处都能写。
   */
  readonly restorePoint: SearchRestorePoint<TSelection>
  /** 自动选中标题 / 会话 id 命中行时，把右栏喂成那条的正常详情。 */
  readonly selectTitleRow: (row: TitleResultRow | SessionIdResultRow) => void
}

/** 进入检索前的那一层视图态：谁捕获、存哪、怎么还原都归调用方；这里只留三个动作。 */
export interface SearchRestorePoint<TSelection> {
  /** 挂载那一刻已存的点（切档往返：视图卸载但点还在）。 */
  readonly read: () => TSelection | null
  /** 进入检索：把当前控制器里的选中记成还原点（存 + 持久由调用方做）。 */
  readonly capture: () => void
  /** 清空检索：还原已存的点并作废它。 */
  readonly restore: () => void
}

export interface SearchViewState {
  readonly selectedKey: string | null
  readonly selectedRow: ResultRow | null
  readonly preview: SearchPreviewState
  /** 选中一条结果行；给了 `hit` 就预览那一处，否则预览这一行第一条已加载命中。 */
  readonly selectRow: (row: ResultRow, hit?: SearchBodyHitWire) => void
  /** 方向键只移动结果区选中（不激活）：窄档清单不因此下钻，也不为看不见的右栏读日志。 */
  readonly moveRow: (row: ResultRow) => void
  /** 预览导航三格：位置用会话级计数，相邻是否存在由 wire 下标给。 */
  readonly previewActions: (row: BodyResultRow, value: SearchPreviewWire) => PreviewActions
  /** 当前行正在预览的那一处（优先预览目标，否则本行第一条已加载命中）。 */
  readonly openTargetOf: (row: BodyResultRow) => OpenTarget | null
  /** 「在完整详情中打开」显式跳目标：取消「清空检索还原选中」。 */
  readonly cancelRestore: () => void
}

/** 一行正文命中的默认预览目标：这一行第一条已加载命中。 */
function targetOfRow(row: BodyResultRow, version: number): PreviewTarget | null {
  const hit = row.hits[0]
  if (hit === undefined) return null
  return { rowKey: row.key, rowId: hit.rowId, messageIndex: hit.messageIndex, version }
}

export function useSearchViewState<TSelection>(input: SearchViewStateInput<TSelection>): SearchViewState {
  /** 回调逐渲染换新身份：经 `useLatest` 归一，effect 只认真正的状态变化。 */
  const latest = useLatest(input)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null)
  /** 绑在旧页版本上的目标一律视为不存在：重跑后不许拿新查询配旧命中位置。 */
  const target = previewTarget !== null && previewTarget.version === input.pageVersion ? previewTarget : null
  const preview = useSearchPreview({
    searchPreview: input.searchPreview,
    scope: input.scope,
    // 预览只认**产出当前结果**的那次查询：用输入框原值会让每次击键都拿旧命中位置去撞新词（整本日志读 + 400）。
    query: input.query,
    target: target === null ? null : { rowId: target.rowId, messageIndex: target.messageIndex },
  })

  /** 「是否还原」：检索会临时改变控制器选中，清空时必须还原。值本身不住这里。 */
  const restoreOnExitRef = useRef(false)
  const prevSearchingRef = useRef<boolean | null>(null)
  useLayoutEffect(() => {
    const was = prevSearchingRef.current
    prevSearchingRef.current = input.searching
    // 视图在检索态挂载（切档往返）：还原点住面板壳；没有它才拿当前选中记一次。
    if (was === null) {
      if (input.searching) {
        if (latest.current.restorePoint.read() === null) latest.current.restorePoint.capture()
        restoreOnExitRef.current = true
      }
      return
    }
    if (input.searching === was) return
    if (input.searching) {
      latest.current.restorePoint.capture()
      restoreOnExitRef.current = true
      return
    }
    if (!restoreOnExitRef.current) return
    restoreOnExitRef.current = false
    latest.current.restorePoint.restore()
  }, [input.searching, latest])

  /** 结果集换了（首次到达 / 重跑 / 续页）：在首帧绘制前（layout 阶段）把选中落到第一条并对齐预览目标，避免空选闪烁及事件处理与滞后效果互相覆写。 */
  useLayoutEffect(() => {
    if (!input.active) return
    if (input.rows.length === 0) {
      if (selectedKey !== null) setSelectedKey(null)
      return
    }
    if (selectedKey === null || !input.rows.some((row) => row.key === selectedKey)) {
      const first = input.rows[0]
      setSelectedKey(first?.key ?? null)
      setPreviewTarget(
        first !== undefined && first.kind === 'body' && latest.current.previewMounted !== false
          ? targetOfRow(first, latest.current.pageVersion)
          : null,
      )
      // 右栏在眼前（宽档或已下钻）才喂它；窄档清单里自动选中不许改控制器选中——那会把检索的临时
      // 选中写进跨挂载快照（检索期间右栏跟着结果走是临时的）。
      if ((first?.kind === 'title' || first?.kind === 'sessionId') && latest.current.previewMounted !== false) {
        latest.current.selectTitleRow(first)
      }
      return
    }
    // 选中行还在、但预览目标属于旧页版本（首页重跑 / 写后重跑）：换到本行第一处，别停在失效目标上。
    const current = input.rows.find((row) => row.key === selectedKey)
    if (current?.kind === 'body' && target === null && latest.current.previewMounted !== false) {
      setPreviewTarget(targetOfRow(current, latest.current.pageVersion))
    }
  }, [input.active, input.rows, selectedKey, target, latest, input.previewMounted])

  /** 写动作成功后重跑检索：跳过首次挂载与初读就绪，只在已有清单真的换版时触发。 */
  const prevListVersionRef = useRef(input.listVersion)
  const seenListVersionRef = useRef(input.listVersion !== null)
  useEffect(() => {
    const previous = prevListVersionRef.current
    prevListVersionRef.current = input.listVersion
    // null → 数组：首次就绪不重跑（检索已按当前语料跑过）；但「之前有过清单、读失败一拍又恢复」要补跑——
    // 写成功后的重读可能正好失败过一次，只认数组换版会让已恢复的会话留在结果里。
    const recovered = previous === null && seenListVersionRef.current
    if (input.listVersion !== null) seenListVersionRef.current = true
    if (previous === input.listVersion || input.listVersion === null) return
    if (previous === null && !recovered) return
    if (!latest.current.active) return
    latest.current.refresh()
  }, [input.listVersion, latest])

  /** 结果行变空（清空检索）：选中行与预览在 layout 阶段归零，清单与它的选中交给还原回调。 */
  useLayoutEffect(() => {
    if (input.active) return
    if (selectedKey !== null) setSelectedKey(null)
    if (previewTarget !== null) setPreviewTarget(null)
  }, [input.active, selectedKey, previewTarget])

  const selectRow = useCallback(
    (row: ResultRow, hit?: SearchBodyHitWire): void => {
      setSelectedKey(row.key)
      if (row.kind !== 'body') {
        setPreviewTarget(null)
        return
      }
      setPreviewTarget(
        hit === undefined
          ? targetOfRow(row, latest.current.pageVersion)
          : { rowKey: row.key, rowId: hit.rowId, messageIndex: hit.messageIndex, version: latest.current.pageVersion },
      )
    },
    [latest],
  )

  /** 方向键：只移选中/预览目标；窄档清单不下钻、不取看不见的预览。标题 / 会话 id 行在宽档仍喂右栏详情。 */
  const moveRow = useCallback(
    (row: ResultRow): void => {
      setSelectedKey(row.key)
      setPreviewTarget(
        row.kind === 'body' && latest.current.previewMounted !== false
          ? targetOfRow(row, latest.current.pageVersion)
          : null,
      )
      if ((row.kind === 'title' || row.kind === 'sessionId') && latest.current.previewMounted !== false) {
        latest.current.selectTitleRow(row)
      }
    },
    [latest],
  )

  const cancelRestore = useCallback((): void => {
    restoreOnExitRef.current = false
  }, [])

  const selectedRow = input.rows.find((row) => row.key === selectedKey) ?? null

  const previewActions = (row: BodyResultRow, value: SearchPreviewWire): PreviewActions => {
    const move = (messageIndex: number): void => {
      setPreviewTarget({ rowKey: row.key, rowId: value.rowId, messageIndex, version: input.pageVersion })
    }
    return {
      hitIndex: value.hitIndex,
      hitCount: value.hitCount,
      canPrev: value.previousHitMessageIndex !== null,
      canNext: value.nextHitMessageIndex !== null,
      onPrev: () => {
        const previous = value.previousHitMessageIndex
        if (previous !== null) move(previous)
      },
      onNext: () => {
        const next = value.nextHitMessageIndex
        if (next !== null) move(next)
      },
    }
  }

  const openTargetOf = (row: BodyResultRow): OpenTarget | null => {
    const current = target !== null && target.rowKey === row.key ? target : targetOfRow(row, input.pageVersion)
    if (current === null) return null
    // 打开的是「预览里的那一处」：命中位置可能来自服务端的相邻命中链（不在本页已加载的摘录里），
    // 时间只从预览的命中消息拿；拿不到就退回本行第一条已加载命中。
    const loaded = row.hits.find((hit) => hit.rowId === current.rowId && hit.messageIndex === current.messageIndex)
    const ready = preview.status === 'ready' ? preview.preview : null
    const hitMessage = ready === null ? undefined : ready.messages.find((message) => message.isHit)
    const time =
      loaded?.time ??
      (ready !== null && ready.rowId === current.rowId && hitMessage?.messageIndex === current.messageIndex
        ? hitMessage.time
        : null)
    return { rowId: current.rowId, messageIndex: current.messageIndex, time }
  }

  return { selectedKey, selectedRow, preview, selectRow, moveRow, previewActions, openTargetOf, cancelRestore }
}
