/**
 * 详情读路的**通用机制**：账本 + 在飞去重 + 失败 + 保持 + 分页；三个列表共用，取数与账本由各自的详情视图提供。
 * 承重判据：成功才记账（失败不让旧详情顶位）；同一条在飞只发一次；保持只对
 * 顶层且上一条仍在清单里；晚到的更早页不落屏；分页失败只坏分页（正文仍 ready）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { TrashDetailBlockWire } from '../../../shared/wire.js'
import { createDetailLedger, type DetailLedger } from '../../state/detail-ledger.js'
import type { RemoteOutcome } from '../../api/remote.js'

/** 详情值的最小面：分页合并只认这两格。 */
export interface DetailBody {
  readonly blocks: readonly TrashDetailBlockWire[]
  readonly olderCursor: number | null
}

/** 一台详情读路的状态（主体键名 `subject`：回收站实例对外映射成 `entry`，键名语义归各自视图）。 */
export type DetailState<S, D> =
  | { kind: 'idle' }
  | { kind: 'loading'; subject: S }
  | { kind: 'failed'; subject: S; message: string }
  | { kind: 'holding'; subject: S; detail: D }
  | { kind: 'ready'; subject: S; detail: D }

export interface DetailReaderInput<S, D extends DetailBody> {
  readonly fetch: (id: string, before?: number, signal?: AbortSignal) => Promise<RemoteOutcome<D>>
  readonly ledger?: DetailLedger<D>
  readonly subject: S | null
  /** 主体的身份（回收站 = 条目 id；归档 = 会话 id）。 */
  readonly idOf: (subject: S) => string
  /** 主体是清单里的顶层行：孩子视图不保持上一条（它的返回键语义在孩子视图上，会串）。 */
  readonly topLevel: boolean
  /** 上一条已就绪的详情是否仍在清单里：被清单换版收走就不再顶住画面。 */
  readonly present: (id: string) => boolean
  /** 主体换成「还没读过」的那一条时要不要自动补读（兜底那一支）。窄档方向键只移选中、详情栏不在眼前：
   *  那里给 false，别为每次按键打一条 `/detail`；显式 `ensure` 一律照常读。 */
  readonly autoRead?: boolean
}

export interface DetailReader<S, D extends DetailBody> {
  readonly detail: DetailState<S, D>
  /** 「保持期拒绝导航/跳转」的唯一出口：holding ⇒ false，其余 true。两个控制器的守卫与
   *  `use-detail-frame` 的 `outline.disabled` 都只问它，不再各自重推保持。 */
  readonly canNavigate: boolean
  readonly loadingOlder: boolean
  readonly olderFailure: string | null
  readonly ensure: (id: string) => Promise<void>
  readonly prefetch: (id: string) => void
  readonly loadOlder: () => Promise<void>
  readonly retry: () => void
  /** 只收分页的旧失败（切主体 / 回父时）；在飞登记不动。 */
  readonly clearOlderFailure: () => void
  readonly reset: (id: string) => void
  /** 同名换代允许立即读新版本。 */
  readonly invalidate: (ids: ReadonlySet<string>) => void
  readonly forget: (id: string) => void
  /** 整本作废：丢缓存、在飞、保持与失败，回到首次读数（归档集变更时用）。 */
  readonly clearAll: () => void
}

interface DetailFailure {
  id: string
  message: string
}

interface ShownDetail<S, D> {
  ready: { readonly subject: S; readonly detail: D }
  topLevel: boolean
}

/**
 * 一个请求只在这里登记一次。AbortSignal 同时标识请求代次和取消状态，旧请求结束不能清掉同 ID 的新读。
 * 首读允许并行预取，补页只允许当前主体。单条作废保留去重直到返回，整批作废立即释放全部登记。
 */
function useInFlight(mode: 'parallel' | 'latest') {
  const [shownId, show] = useState<string | null>(null)
  const flight = useMemo(() => {
    const requests = new Map<string, AbortController>()
    const dispose = () => {
      for (const controller of requests.values()) controller.abort()
      requests.clear()
    }
    return {
      show,
      begin(id: string) {
        if (requests.has(id)) return undefined
        if (mode === 'latest') dispose()
        const controller = new AbortController()
        requests.set(id, controller)
        return controller.signal
      },
      end(id: string, signal: AbortSignal) {
        if (requests.get(id)?.signal !== signal) return
        requests.delete(id)
        show((current) => (current === id ? null : current))
      },
      cancel(id: string) {
        requests.get(id)?.abort()
      },
      invalidate(ids: ReadonlySet<string>) {
        for (const [id, controller] of requests) {
          if (!ids.has(id)) continue
          controller.abort()
          requests.delete(id)
        }
        show((current) => (current !== null && ids.has(current) ? null : current))
      },
      clear() {
        dispose()
        show(null)
      },
      dispose,
    }
  }, [mode])
  useEffect(() => flight.dispose, [flight])
  return [shownId, flight] as const
}

export function useDetailReader<S, D extends DetailBody>(input: DetailReaderInput<S, D>): DetailReader<S, D> {
  const { fetch, subject, idOf, topLevel, present, autoRead = true } = input
  const ledger = useMemo(() => input.ledger ?? createDetailLedger<D>(), [input.ledger])
  /** 输入引用归一，形状同 `state/value-store.ts` 的 `useLatest`，但写回**必须留在渲染期**：读路与补页在子组件
   *  的 effect 里问「现在画的是哪一条」，父侧 effect 排在其后——提交后才写回会让它们读到旧主体。 */
  const subjectRef = useRef<S | null>(subject)
  subjectRef.current = subject
  const idOfRef = useRef(idOf)
  idOfRef.current = idOf

  const [detailShown, detailFlight] = useInFlight('parallel')
  const [failure, setFailure] = useState<DetailFailure | null>(null)
  const [shown, setShown] = useState<ShownDetail<S, D> | null>(null)
  const [olderShown, olderFlight] = useInFlight('latest')
  const [olderFailure, setOlderFailure] = useState<DetailFailure | null>(null)
  /** 账本被写入后要有一个**必然变化**的 state 把新对象推上屏（极快的响应会把置位/清位合批成净零变化）。 */
  const [version, setVersion] = useState(0)

  /** 一条详情读落地：成功写账本；失败不记账，也不许旧详情替它顶位。`quiet` = 意图预取：只热身账本、
   *  不碰失败态；例外是落地时该条已成主体。 */
  const read = useCallback(
    async (id: string, options: { readonly quiet?: boolean } = {}): Promise<void> => {
      const signal = detailFlight.begin(id)
      if (!signal) return
      let outcome: RemoteOutcome<D>
      try {
        outcome = await fetch(id, undefined, signal)
      } finally {
        detailFlight.end(id, signal)
      }
      if (signal.aborted) return
      if (outcome.ok) {
        ledger.write(id, outcome.value)
        setVersion((value) => value + 1)
        if (options.quiet !== true) {
          setFailure((current) => (current?.id === id ? null : current))
        }
        return
      }
      const subjectId = subjectRef.current === null ? null : idOfRef.current(subjectRef.current)
      if (options.quiet === true && subjectId !== id) return
      ledger.forget(id)
      setFailure({ id, message: outcome.failure.message })
    },
    [fetch, ledger, detailFlight],
  )

  const ensure = useCallback(
    async (id: string): Promise<void> => {
      setOlderFailure(null)
      if (ledger.read(id) !== undefined) {
        detailFlight.show(null)
        setFailure(null)
        return
      }
      // loading 先摆到这一条再判在飞：在飞时早退也得让 loading 跟着选中走。
      detailFlight.show(id)
      setFailure(null)
      await read(id)
    },
    [ledger, detailFlight, read],
  )

  const prefetch = useCallback(
    (id: string): void => {
      if (ledger.read(id) !== undefined) return
      void read(id, { quiet: true })
    },
    [ledger, read],
  )

  const loadOlder = useCallback(async (): Promise<void> => {
    const current = subjectRef.current
    const id = current === null ? undefined : idOfRef.current(current)
    if (id === undefined) return
    const cached = ledger.read(id)
    if (cached === undefined || cached.olderCursor === null) return
    olderFlight.show(id)
    setOlderFailure(null)
    const signal = olderFlight.begin(id)
    if (!signal) return
    let outcome: RemoteOutcome<D>
    try {
      outcome = await fetch(id, cached.olderCursor, signal)
    } finally {
      olderFlight.end(id, signal)
    }
    if (signal.aborted) return
    // 晚到结果只在「用户还在这一条」时落屏。
    const now = subjectRef.current
    if (now === null || idOfRef.current(now) !== id) return
    const latest = ledger.read(id)
    if (latest !== cached) return
    if (outcome.ok) {
      const merged = {
        ...latest,
        blocks: [...outcome.value.blocks, ...latest.blocks],
        olderCursor: outcome.value.olderCursor,
      }
      ledger.write(id, merged)
      setVersion((value) => value + 1)
      return
    }
    setOlderFailure({ id, message: outcome.failure.message })
  }, [fetch, ledger, olderFlight])

  const retry = useCallback((): void => {
    const current = subjectRef.current
    const id = current === null ? undefined : idOfRef.current(current)
    if (id === undefined) return
    setOlderFailure(null)
    void ensure(id)
  }, [ensure])

  const clearOlderFailure = useCallback((): void => {
    setOlderFailure(null)
  }, [])

  const reset = useCallback(
    (id: string): void => {
      detailFlight.cancel(id)
      olderFlight.clear()
      setOlderFailure(null)
    },
    [detailFlight, olderFlight],
  )

  const invalidate = useCallback(
    (ids: ReadonlySet<string>) => {
      detailFlight.invalidate(ids)
      olderFlight.invalidate(ids)
      setFailure((current) => (current && ids.has(current.id) ? null : current))
      setShown((current) => (current && ids.has(idOfRef.current(current.ready.subject)) ? null : current))
      setOlderFailure((current) => (current && ids.has(current.id) ? null : current))
    },
    [detailFlight, olderFlight],
  )

  const forget = useCallback(
    (id: string): void => {
      ledger.forget(id)
      setVersion((value) => value + 1)
    },
    [ledger],
  )

  const clearAll = useCallback((): void => {
    ledger.clear()
    detailFlight.clear()
    olderFlight.clear()
    setFailure(null)
    setOlderFailure(null)
    setShown(null)
    setVersion((value) => value + 1)
  }, [ledger, detailFlight, olderFlight])

  const detail = useMemo<DetailState<S, D>>(() => {
    if (subject === null) return { kind: 'idle' }
    const subjectId = idOf(subject)
    if (detailShown === subjectId) {
      // 每次切换条目都回到骨架会让正文先塌下再展开。请求期间沿用上一条并禁用交互，
      // 请求失败就显示新条目的错误，否则读者看不到重试入口。
      const hold =
        topLevel &&
        shown !== null &&
        shown.topLevel &&
        idOf(shown.ready.subject) !== subjectId &&
        present(idOf(shown.ready.subject))
      if (hold) return { kind: 'holding', subject: shown.ready.subject, detail: shown.ready.detail }
      return { kind: 'loading', subject }
    }
    const cached = ledger.read(subjectId)
    // 失败先于账本：意图预取可以在失败块挂着时把正文读进账本，但那块失败是用户已经看见的结论。
    if (failure?.id === subjectId) {
      return { kind: 'failed', subject, message: failure.message }
    }
    if (cached !== undefined) return { kind: 'ready', subject, detail: cached }
    return { kind: 'loading', subject }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` 是账本被写入的必然变化信号：memo 不读它本身，只靠它重算。
  }, [subject, idOf, detailShown, failure, version, topLevel, shown, present, ledger])

  /**
   * 兜底那一支：这一条没有在读、账本里也没有。不补这一拍骨架会一直挂着；`autoRead=false`（窄档只移
   * 选中）时不补——显式 `ensure` 才是唯一读入口。
   */
  const orphaned = subject !== null && detail.kind === 'loading' && detailShown !== idOf(subject)
  useEffect(() => {
    if (!autoRead) return
    // 判空在前：`orphaned` 的定义已含「subject 非空」，放后面会被别名收窄判成永假分支。
    if (subject === null || !orphaned) return
    void ensure(idOf(subject))
  }, [autoRead, orphaned, subject, idOf, ensure])

  // 记下最后一条已就绪的详情（保持用）；idle 清掉；失败不清（上一条仍该顶住下一次切换）。
  useEffect(() => {
    if (detail.kind === 'ready') {
      setShown((current) =>
        current !== null &&
        idOf(current.ready.subject) === idOf(detail.subject) &&
        current.ready.detail === detail.detail &&
        current.topLevel === topLevel
          ? current
          : { ready: { subject: detail.subject, detail: detail.detail }, topLevel },
      )
      return
    }
    if (detail.kind === 'idle') setShown(null)
  }, [detail, idOf, topLevel])

  /** 分页失败只对当前主体上屏：切到别的条目时那是别人家的旧账。 */
  const subjectId = subject === null ? null : idOf(subject)
  return {
    detail,
    canNavigate: detail.kind !== 'holding',
    loadingOlder: subjectId !== null && olderShown === subjectId,
    olderFailure: olderFailure !== null && olderFailure.id === subjectId ? olderFailure.message : null,
    ensure,
    prefetch,
    loadOlder,
    retry,
    clearOlderFailure,
    reset,
    invalidate,
    forget,
    clearAll,
  }
}
