/**
 * 维护卡「补暖投影缓存」的续跑状态机（ADR-0086）：按服务端回的 `nextCursor` 一趟趟发，累计 `filled` / `failed`，
 * 通道失败就停并把已补的数留在结果行；旧宿主 `available:false` 只说一句「不支持」，不算失败。
 *
 * 不挂取数 effect、不挂定时器：只有点击触发。忙碌期再点不重复发（`inFlight` 是 ref，不受闭包新旧影响）。
 */
import { useEffect, useRef, useState } from 'react'
import { useClientScene } from '../../scene.js'
import type { Translate } from '../../lib/copy.js'
import type { SessionDeleteRemote } from '../../api/remote.js'

/** 这一趟累计的计数：`filled` = 折出并交给宿主写回；`failed` = 打不开 / 折不出。 */
export interface ProjectionWarmResult {
  readonly filled: number
  readonly failed: number
}

export interface ProjectionWarmView {
  readonly busy: boolean
  /** 跑完（或半途停在通道失败）时的累计计数；一次都没跑 = null。 */
  readonly result: ProjectionWarmResult | null
  /** 中性提示（宿主没有补暖面时，作为未知/迟到回写的兜底；入口本身会按 `supported` 隐藏）。 */
  readonly notice: string | null
  readonly failure: string | null
  /** 宿主有没有补暖面：`false` ⇒ 入口整块隐藏；`undefined` = 还没探到，保持既有 UI。 */
  readonly supported: boolean | undefined
  run(): Promise<void>
}

interface WarmState {
  readonly busy: boolean
  readonly result: ProjectionWarmResult | null
  readonly notice: string | null
  readonly failure: string | null
  readonly supported: boolean | undefined
}

const idleState = (supported: boolean | undefined): WarmState => ({
  busy: false,
  result: null,
  notice: null,
  failure: null,
  supported,
})

export function useProjectionWarm({
  deps,
  t,
}: {
  deps: Pick<SessionDeleteRemote, 'warmProjectionCache'>
  t: Translate
}): ProjectionWarmView {
  const scene = useClientScene()
  const [state, setState] = useState<WarmState>(() => idleState(scene.capabilities.warm()))
  const inFlight = useRef(false)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const run = async (): Promise<void> => {
    if (inFlight.current) return
    inFlight.current = true
    setState({ ...idleState(scene.capabilities.warm()), busy: true })
    let filled = 0
    let failed = 0
    let cursor: string | undefined
    try {
      for (;;) {
        const outcome = await deps.warmProjectionCache(cursor)
        if (!alive.current) return
        if (!outcome.ok) {
          setState({
            ...idleState(scene.capabilities.warm()),
            result: filled + failed > 0 ? { filled, failed } : null,
            failure: t('maintenance.warm.error', { message: outcome.failure.message }),
          })
          return
        }
        if (!outcome.value.available) {
          // 两种不可用给不同的话：宿主没有回写面（入口随之隐藏），读面暂不可用（重试 / 修读面才有）。
          const unsupported = outcome.value.reason === 'unsupported'
          if (unsupported) scene.capabilities.setWarm(false)
          setState({
            ...idleState(unsupported ? false : scene.capabilities.warm()),
            notice: t(unsupported ? 'maintenance.warm.unsupported' : 'maintenance.warm.unreadable'),
          })
          return
        }
        filled += outcome.value.filled
        failed += outcome.value.failed
        cursor = outcome.value.nextCursor
        if (cursor === undefined) break
      }
      scene.capabilities.setWarm(true)
      setState({ ...idleState(true), result: { filled, failed } })
    } catch (error) {
      // 通道直接抛（不是失败信封）也要落地：否则 `busy` 永远停在 true、按钮永久禁用，还留一个未处理 rejection。
      if (alive.current) {
        setState({
          ...idleState(scene.capabilities.warm()),
          result: filled + failed > 0 ? { filled, failed } : null,
          failure: t('maintenance.warm.error', { message: error instanceof Error ? error.message : String(error) }),
        })
      }
    } finally {
      inFlight.current = false
    }
  }

  return { ...state, run }
}
