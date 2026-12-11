/**
 * 维护卡「补暖投影缓存」的续跑状态机（ADR-0086）：按服务端回的 `nextCursor` 一趟趟发，累计 `filled` / `failed`，
 * 通道失败就停并把已补的数留在结果行；旧宿主 `available:false` 只说一句「不支持」，不算失败。
 *
 * 不挂取数 effect、不挂定时器：只有点击触发。忙碌期再点不重复发（`inFlight` 是 ref，不受闭包新旧影响）。
 */
import { useEffect, useRef, useState } from 'react'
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
  /** 中性提示（旧宿主没有补暖面）。 */
  readonly notice: string | null
  readonly failure: string | null
  run(): Promise<void>
}

interface WarmState {
  readonly busy: boolean
  readonly result: ProjectionWarmResult | null
  readonly notice: string | null
  readonly failure: string | null
}

const IDLE: WarmState = { busy: false, result: null, notice: null, failure: null }

export function useProjectionWarm({
  deps,
  t,
}: {
  deps: Pick<SessionDeleteRemote, 'warmProjectionCache'>
  t: Translate
}): ProjectionWarmView {
  const [state, setState] = useState<WarmState>(IDLE)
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
    setState({ ...IDLE, busy: true })
    let filled = 0
    let failed = 0
    let cursor: string | undefined
    try {
      for (;;) {
        const outcome = await deps.warmProjectionCache(cursor)
        if (!alive.current) return
        if (!outcome.ok) {
          setState({
            busy: false,
            result: filled + failed > 0 ? { filled, failed } : null,
            notice: null,
            failure: t('maintenance.warm.error', { message: outcome.failure.message }),
          })
          return
        }
        if (!outcome.value.available) {
          // 两种不可用给不同的话：旧宿主升级才有，读面不可用重试 / 修读面才有（不把后者说成旧版本）。
          setState({
            ...IDLE,
            notice: t(
              outcome.value.reason === 'unsupported' ? 'maintenance.warm.unsupported' : 'maintenance.warm.unreadable',
            ),
          })
          return
        }
        filled += outcome.value.filled
        failed += outcome.value.failed
        cursor = outcome.value.nextCursor
        if (cursor === undefined) break
      }
      setState({ busy: false, result: { filled, failed }, notice: null, failure: null })
    } catch (error) {
      // 通道直接抛（不是失败信封）也要落地：否则 `busy` 永远停在 true、按钮永久禁用，还留一个未处理 rejection。
      if (alive.current) {
        setState({
          busy: false,
          result: filled + failed > 0 ? { filled, failed } : null,
          notice: null,
          failure: t('maintenance.warm.error', { message: error instanceof Error ? error.message : String(error) }),
        })
      }
    } finally {
      inFlight.current = false
    }
  }

  return { ...state, run }
}
