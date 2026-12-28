/**
 * 检索态的**选中与预览状态机**（两档共用）：结果行选中、预览目标、自动选中、清空还原、写后重跑、跳转落点解析。
 *
 * 同一组只保留一行，光标与组内阅读目标分开。详情如何选中及还原交给面板。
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
import type { SearchPreviewWire, SearchScopeWire } from '../../../shared/wire.js'
import { targetOf, type OpenTarget, type ResultRow } from './result-rows.js'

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
  /** 结果视图是否露面（查询词非空）：自动选中与预览只在这时跑；多选态由 previewMounted=false 压住预览。 */
  readonly active: boolean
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
  /** 右栏可见时同步普通详情，切换到正文预览则取消旧的子会话请求。 */
  readonly showSubject: (row: ResultRow, target: OpenTarget) => void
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
  readonly previewing: boolean
  readonly selectRow: (row: ResultRow, target?: OpenTarget) => void
  readonly previewActions: (row: ResultRow, value: SearchPreviewWire) => PreviewActions
  readonly openTargetOf: (row: ResultRow) => OpenTarget
  /** 「在完整详情中打开」显式跳目标：取消「清空检索还原选中」。 */
  readonly cancelRestore: () => void
}

export function useSearchViewState<TSelection>(input: SearchViewStateInput<TSelection>): SearchViewState {
  const latest = useLatest(input)
  // 光标始终在当前可见的行内。只有用户显式选中的摘录或上一处/下一处需要单独记住。
  const [cursor, setCursor] = useState<{ key: string; version: number; target?: OpenTarget | undefined } | null>(null)
  const selectedRow = input.active ? (input.rows.find((row) => row.key === cursor?.key) ?? input.rows[0] ?? null) : null
  const selectedKey = selectedRow?.key ?? null
  const explicit = cursor?.key === selectedKey && cursor.version === input.pageVersion ? cursor.target : undefined
  const target = selectedRow ? targetOf(selectedRow, explicit) : null
  const previewing = target !== null && target.messageIndex !== null
  const mounted = input.previewMounted !== false
  const preview = useSearchPreview({
    searchPreview: input.searchPreview,
    scope: input.scope,
    query: input.query,
    target:
      mounted && target && target.messageIndex !== null
        ? { rowId: target.rowId, messageIndex: target.messageIndex }
        : null,
  })

  /** 「是否还原」：检索会临时改变控制器选中，清空时必须还原。值本身不住这里。 */
  const restoreOnExitRef = useRef(false)
  const prevActiveRef = useRef<boolean | null>(null)
  useLayoutEffect(() => {
    const was = prevActiveRef.current
    prevActiveRef.current = input.active
    // 视图在检索态挂载（切档往返）：还原点住面板壳；没有它才拿当前选中记一次。
    if (was === null) {
      if (input.active) {
        if (latest.current.restorePoint.read() === null) latest.current.restorePoint.capture()
        restoreOnExitRef.current = true
      }
      return
    }
    if (input.active === was) return
    if (input.active) {
      latest.current.restorePoint.capture()
      restoreOnExitRef.current = true
      return
    }
    if (!restoreOnExitRef.current) return
    restoreOnExitRef.current = false
    latest.current.restorePoint.restore()
  }, [input.active, latest])

  // 详情跟随同一份光标。退出多选、恢复宽栏时也要重对齐，续页只追加摘录时不重读。
  const subjectId = target?.rowId
  const show = useLatest({ row: selectedRow, target })
  useLayoutEffect(() => {
    if (cursor !== null && cursor.key !== selectedKey) setCursor(null)
    const current = show.current
    if (mounted && current.row && current.target) latest.current.showSubject(current.row, current.target)
  }, [selectedKey, subjectId, previewing, mounted, input.pageVersion, latest, show, cursor])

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

  const selectRow = useCallback(
    (row: ResultRow, destination?: OpenTarget) => {
      setCursor({ key: row.key, version: latest.current.pageVersion, target: destination })
    },
    [latest],
  )

  const cancelRestore = useCallback((): void => {
    restoreOnExitRef.current = false
  }, [])

  const previewActions = (row: ResultRow, value: SearchPreviewWire): PreviewActions => {
    const move = (messageIndex: number): void => {
      selectRow(row, { rowId: value.rowId, messageIndex, time: null })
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

  // 页外相邻命中的时间只随预览返回。把它记在本页的光标上，窄屏返回清单卸载预览后仍能跳转。
  const ready = preview.preview
  useLayoutEffect(() => {
    if (!cursor || !explicit || explicit.messageIndex === null || explicit.time !== null) return
    if (ready?.rowId !== explicit.rowId) return
    const message = ready.messages.find((m) => m.isHit && m.messageIndex === explicit.messageIndex)
    if (message) setCursor({ ...cursor, target: { ...explicit, time: message.time } })
  }, [cursor, explicit, ready])

  const openTargetOf = (row: ResultRow): OpenTarget => {
    const current = row.key === selectedKey && target ? target : targetOf(row)
    if (current.messageIndex === null || current.time !== null) return current
    return row.hits.find((hit) => hit.rowId === current.rowId && hit.messageIndex === current.messageIndex) ?? current
  }

  return { selectedKey, selectedRow, preview, previewing, selectRow, previewActions, openTargetOf, cancelRestore }
}
