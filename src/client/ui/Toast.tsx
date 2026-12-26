/**
 * `Toast`（**照抄** `@deepseek-ai/dsh-client-ui-primitives@0.2.0-rc.2` 的 Toast，出处与三条改写规则
 * 见 `ui.css` 头注）：顶部居中的一次性横幅——滑入、全不透明停留、淡出，然后回调 `onDone` 让 owner
 * 卸载它。用 body portal 渲染，免得被有 transform / filter 的祖先困在它的盒子里。
 *
 * **保留下来的行为**：
 * - 时长只有一个来源：`holdMs` 同时驱动卸载计时器与样式表的淡出延迟（后者以 `--dsh-toast-hold`
 *   自定义属性读它）⇒ 两者不可能再对不上、把横幅卡在淡出中途卸载。
 * - 同一个 `holdMs` 下，父组件重渲染**不延长**寿命（`onDone` 走 ref，不进 effect 依赖）。
 * - 完成回调拿到的永远是最新的 `onDone`；已经淡完的动作不再接输入（CSS 里那张表面本就穿透点击）。
 * - `tone="success"` 自带官方那枚圆圈对勾（此时忽略传入的 `icon`）。
 *
 * **砍掉的**：`anchor`（把横幅对齐到某个元素的水平中心——本插件的撤销提示就是窗口居中）、
 * `actions[].prefix`（动作文案前的连接词，本插件只用「撤销」两个字）。**没砍 `text`/`icon`/`tone`/
 * `holdMs`/`actions`/`onDone`**：唯一的调用点这几样都在用。
 * **本插件加的**：`paused`（撤销在飞时冻结停留与淡出，失败原文要落回同一条横幅；官方没有这个开关）；
 * `detail`（排在动作按钮之后的副行槽位，撤销横幅放写入进度行，避免块级节点把按钮挤到下一行）；
 * `regionLabel` / `closeLabel` 与随之而来的三条行为（**焦点不加权重的三条，见
 * `references` 里 `persistent-toast-notifications` 指南**）：① 焦点在横幅里的控件上时**暂停自动熄灭**
 * （否则键盘用户 Tab 到「撤销」后 6s 横幅消失、焦点掉回 `body`）；② 显式关闭钮（`closeLabel`），
 * 可聚焦但不自动抢焦点；③ 横幅统一挂进 `role="region"` 的容器（同一处，读屏能按区域名找回来），
 * 手动关掉时把焦点还给挂载那一刻的落点。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type ReactElement,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { IconCheckCircleOutlineRegular, IconCloseOutlineRegular } from './icons.js'

/** 不指定时全不透明的停留时长。 */
const DEFAULT_HOLD_MS = 3000
/** 淡出时长。必须与样式表里 `sd-toast-fade` 的时长一致。 */
const FADE_MS = 1000

/** 所有横幅共用的容器（`role="region"`）：标签随当前 locale 改，节点只建一次。 */
const REGION_ID = 'sd-toast-region'

function ensureRegion(label: string): HTMLElement {
  let region = document.getElementById(REGION_ID)
  if (region === null) {
    region = document.createElement('div')
    region.id = REGION_ID
    region.setAttribute('role', 'region')
    document.body.appendChild(region)
  }
  if (region.getAttribute('aria-label') !== label) region.setAttribute('aria-label', label)
  return region
}

/** 正在占用同一容器的挂载横幅数：同一次提交里 key 换代（旧卸载、新挂载）时避免旧横幅的清理把新容器摘离 DOM。 */
const regionUsers = new WeakMap<HTMLElement, number>()

function acquireRegion(label: string): HTMLElement {
  const container = ensureRegion(label)
  regionUsers.set(container, (regionUsers.get(container) ?? 0) + 1)
  return container
}

function releaseRegion(container: HTMLElement): void {
  const next = Math.max(0, (regionUsers.get(container) ?? 1) - 1)
  regionUsers.set(container, next)
}

function removeRegionIfIdle(container: HTMLElement): void {
  if ((regionUsers.get(container) ?? 0) === 0 && container.childElementCount === 0 && container.isConnected) {
    container.remove()
  }
}

export interface ToastAction {
  label: string
  onClick: () => void
  /** 在飞/不可用时按灰并挡住点击（Toast 是本地配方，动作面按调用点的需要长）。 */
  disabled?: boolean
}

export interface ToastProps {
  /** 已解析好的横幅文案（本地化由调用面负责）。副行走 `detail`，主句保持纯文本。 */
  text: string
  /** 排在动作按钮之后的副行（如在飞进度行）：主句与行内按钮先落第一行，块级副行另起第二行，不把按钮挤下去。 */
  detail?: ReactNode
  /** 前导 glyph；`tone="success"` 时被忽略（那一档自带对勾）。 */
  icon?: ReactNode
  tone?: 'success'
  /** 全不透明停留时长；缺省 3000。 */
  holdMs?: number
  /** 句尾的行内动作（照着句子的顺序排）。 */
  actions?: readonly ToastAction[] | undefined
  /** 暂停自动熄灭：这一趟还有下文（撤销在飞），先把横幅留着——失败原文要靠它上屏。
   *  焦点停在横幅里的控件上时组件自己也走这一档（见 `focusInside`），两条合并生效。 */
  paused?: boolean | undefined
  /** 横幅容器的可及名（`role="region"`）：缺省不建容器，直接挂 `body`（直接渲染原语的测试面如此）。 */
  regionLabel?: string | undefined
  /** 显式关闭钮的可及名；缺省时不出关闭钮（同上的原语直渲面）。 */
  closeLabel?: string | undefined
  /** 淡出完成时调用一次：在这里卸载。 */
  onDone: () => void
}

export function Toast({
  text,
  detail,
  icon,
  tone,
  holdMs = DEFAULT_HOLD_MS,
  actions,
  paused = false,
  regionLabel,
  closeLabel,
  onDone,
}: ToastProps): ReactElement | null {
  const latestOnDone = useRef(onDone)
  useLayoutEffect(() => {
    latestOnDone.current = onDone
  }, [onDone])
  /** 暂停时剩下的停留时间：`null` = 还没起表（新挂载）。淡出动画被 `animationPlayState` 冻住，
   *  timer 也从同一冻结点续，两者才不会一个先到终点。 */
  const remaining = useRef<number | null>(null)
  /** 焦点停在横幅里（那颗「撤销」或关闭钮）时不许到时卸掉：节点一消失，键盘用户的焦点就掉回
   *  `body`。指南 `persistent-toast-notifications`：短时自动熄灭的横幅，焦点在里面的控件上时
   *  要暂停熄灭，等焦点离开再续。 */
  const [focusInside, setFocusInside] = useState(false)
  const frozen = paused || focusInside
  useEffect(() => {
    if (frozen) return
    const wait = remaining.current ?? holdMs + FADE_MS
    const deadline = Date.now() + wait
    const timer = setTimeout(() => {
      latestOnDone.current()
    }, wait)
    return () => {
      clearTimeout(timer)
      // 暂停（或卸载）时把剩下的停留记下来；恢复时从这里续，不重新计满——重新计时会让
      // 冻住的淡出先走完，留下一条透明却仍占着 `role=alert` 的横幅。
      remaining.current = Math.max(0, deadline - Date.now())
    }
  }, [holdMs, frozen])
  /** 挂载那一刻的焦点落点：手动关掉横幅时还给它（指南「手动 dismiss 时管焦点」）。 */
  const priorFocus = useRef<Element | null>(null)
  const root = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    priorFocus.current = document.activeElement
  }, [])
  const dismiss = useCallback((): void => {
    const back = priorFocus.current
    latestOnDone.current()
    // 落点已经不在文档里、或它自己就在这条横幅里（不会活到下一拍）：不抢焦点。
    if (
      back instanceof HTMLElement &&
      back.isConnected &&
      back !== document.body &&
      root.current?.contains(back) !== true
    ) {
      back.focus()
    }
  }, [])
  /** 横幅挂同一个容器：读屏能按「通知」这个区域找回来（指南「统一容器 + 区域名」）；在 layout effect 创建，
   *  避免并发渲染丢弃帧时向 `document.body` 泄漏空地标，最后一条退场后由引用计数归零且无子节点时移出 DOM。 */
  const [region, setRegion] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (regionLabel === undefined) {
      setRegion(null)
      return
    }
    const container = acquireRegion(regionLabel)
    setRegion(container)
    return () => {
      releaseRegion(container)
      queueMicrotask(() => {
        removeRegionIfIdle(container)
      })
    }
  }, [regionLabel])
  useEffect(() => {
    if (region === null) return
    return () => {
      // React 会在 layout cleanup 之后才摘除 HostPortal 子节点，passive effect 清理时才看到真实的空容器。
      removeRegionIfIdle(region)
    }
  }, [region])
  if (regionLabel !== undefined && region === null) return null
  return createPortal(
    <div
      ref={root}
      className="sd-toast"
      role="alert"
      style={
        {
          '--dsh-toast-hold': `${String(holdMs)}ms`,
          // 退场动画与 JS timer 同源：暂停时连淡出也一起停住（只停 timer 会留下一条透明但仍占着
          // `role=alert` 的横幅），恢复时两者从同一冻结点继续。
          ...(frozen ? { animationPlayState: 'paused' } : {}),
        } as CSSProperties
      }
      onFocus={(): void => {
        setFocusInside(true)
      }}
      onBlur={(event: ReactFocusEvent<HTMLDivElement>): void => {
        // 横幅内部换焦点（撤销 → 关闭钮）不算离开。
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
        setFocusInside(false)
      }}
    >
      {tone === 'success' ? (
        <span className="sd-toast-icon sd-toast-icon-success" aria-hidden="true">
          <IconCheckCircleOutlineRegular />
        </span>
      ) : icon === undefined ? null : (
        <span className="sd-toast-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <span className="sd-toast-text">
        {text}
        {actions?.map((action) => (
          <button
            key={action.label}
            type="button"
            className="sd-toast-action"
            disabled={action.disabled}
            onClick={action.onClick}
          >
            {action.label}
          </button>
        ))}
        {detail}
      </span>
      {/* 不抢焦点：只在用户自己走到它时亮焦点环（指南「dismiss 可聚焦但不自动抢焦点」）。 */}
      {closeLabel === undefined ? null : (
        <button type="button" className="sd-toast-close" aria-label={closeLabel} onClick={dismiss}>
          <IconCloseOutlineRegular size={14} />
        </button>
      )}
    </div>,
    region ?? document.body,
  )
}
