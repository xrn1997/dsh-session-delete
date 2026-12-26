/**
 * 一颗复制按钮自己的反馈状态（**照** `@deepseek-ai/dsh-client-ui-primitives@0.3.0-rc.1` 的
 * `src/client/use-clipboard-copy.ts`；出处与改写规则见 `ui.css` 头注，差异列在下面）。
 *
 * 与官方的四处差异：
 * - 官方只有一个 `copied` 布尔；本仓要求失败也出声，所以状态是三档，成功 1 秒、失败 2 秒。
 * - 官方把反馈交给按钮的 `aria-label`；这里另交一句 `message`，由调用方挂进 `role="status"` 的活区——
 *   读屏与视力用户看到同一句（Modern Web Guidance 的 copy-button 指导）。
 * - 官方在反馈期间吞掉重复点击；这里只吞「写入在飞」的那一拍，反馈期间再点会重新写、重新计时。
 * - 同一句连续播报时补一个不换行空格：VoiceOver 会跳过与上一条完全相同的活区文本。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { writeClipboard } from './clipboard.js'

/** 复制按钮的三档状态：空闲 / 写成功 / 写失败。 */
export type CopyState = 'idle' | 'copied' | 'failed'

/** 两句话由调用方按活跃语言给（本层不碰字典）。 */
export interface CopyFeedback {
  readonly copied: string
  readonly failed: string
}

export interface CopyAction {
  readonly state: CopyState
  /** 活区那一句；空闲时是空串（不留上一次的「已复制」给读屏浏览模式）。 */
  readonly message: string
  readonly copy: () => void
}

const COPIED_MS = 1000
const FAILED_MS = 2000

/** 上一条活区文本（整页一份）：只用来判这次会不会被 VoiceOver 跳过，不参与渲染判据。 */
let lastAnnouncement = ''

/**
 * 管一颗复制按钮的写入、反馈与计时；卸载后晚到的写入不再上屏。
 * @param text - 点击时要写进剪贴板的文本。
 * @param feedback - 成功与失败各播报哪一句（按调用方的活跃语言）。
 * @returns 当前状态、活区文案与点击入口。
 */
export function useCopyAction(text: string, feedback: CopyFeedback): CopyAction {
  const [state, setState] = useState<CopyState>('idle')
  const [message, setMessage] = useState('')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 每次发起 / 卸载都 +1：晚到的那次写入凭它认出自己已经不作数。 */
  const epoch = useRef(0)
  const pending = useRef(false)
  const { copied, failed } = feedback

  const stopTimer = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current)
      timer.current = null
    }
  }, [])

  useEffect(
    () => () => {
      epoch.current += 1
      pending.current = false
      stopTimer()
    },
    [stopTimer],
  )

  const settle = useCallback(
    (next: Exclude<CopyState, 'idle'>) => {
      const base = next === 'copied' ? copied : failed
      const announcement = base === lastAnnouncement ? `${base}\u00A0` : base
      lastAnnouncement = announcement
      setState(next)
      setMessage(announcement)
      stopTimer()
      timer.current = setTimeout(
        () => {
          timer.current = null
          // 反馈撤下就把「上一句」也清掉：重复播报只在同一段反馈窗口内需要补空格，
          // 留着它会让下一个实例（或下一例测试）继承上一条的状态。
          lastAnnouncement = ''
          setState('idle')
          setMessage('')
        },
        next === 'copied' ? COPIED_MS : FAILED_MS,
      )
    },
    [copied, failed, stopTimer],
  )

  const copy = useCallback(() => {
    if (pending.current) return
    pending.current = true
    const run = ++epoch.current
    void writeClipboard(text)
      .catch(() => false)
      .then((ok) => {
        if (run !== epoch.current) return
        pending.current = false
        settle(ok ? 'copied' : 'failed')
      })
  }, [settle, text])

  return { state, message, copy }
}
