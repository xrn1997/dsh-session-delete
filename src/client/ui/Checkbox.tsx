/**
 * 勾选框，回收站多选态用。
 *
 * 样式与行为抄自 `@deepseek-ai/dsh-client-ui-primitives` 的 `lib/Checkbox.module.css` 与 `Checkbox.tsx`
 * （`@deepseek-ai/dsh-client-ui-primitives@0.3.0-rc.2`）：**本体是原生 `input[type=checkbox]` +
 * `appearance: none` 自绘方框，对勾与半选横杠是叠在框上的两层**，不再靠系统勾选框的 `accent-color`。
 * 部分移动端浏览器会忽略原生控件的尺寸、按系统比例放大勾选框（2026-12 真机反馈）；
 * 自绘方框把 16px 钉在 CSS 里，键盘与读屏语义仍是原生的。
 *
 * 一处与官方 `Checkbox` 的差异是**结构上的**：官方那版是 `<label>` 包 input + 可见文字，
 * 我们这一格只有框、名字走 `aria-label`（行本身就是可点的整块，再挂一份可见文字是重复）。
 *
 * **`stopPropagation` 不是可有可无的**：清单整行是个点击目标（多选态下"点行=切换勾选"），
 * 勾选框住在行里。不拦住冒泡，点框这一下会被行再处理一次 ⇒ 勾上又立刻取消，看起来像"点不动"。
 */
import { useEffect, useRef, type MouseEvent as ReactMouseEvent, type ReactElement } from 'react'
import { IconCheckOutlineRegular } from './icons.js'

export interface CheckboxProps {
  checked: boolean
  /**
   * 半选（横杠）。**它不是属性，是 DOM 上的一个 IDL 字段**——`indeterminate` 只能命令式赋值，
   * 写进 JSX 里 React 会当未知属性丢掉。所以这里挂 ref 在 effect 里现设（组头那颗用它说
   * "这个项目只勾了几条"）。
   */
  indeterminate?: boolean
  onChange: (checked: boolean) => void
  /** 只给读屏的名字（视觉上这一格没有文字）。 */
  label: string
  disabled?: boolean
  /** 原生 input 的 onClick 原样透传（可选）：鼠标修饰键（Shift+点范围勾选）只在 click 上有，
   *  `onChange` 带不出来。不传时行为与旧面完全一致。 */
  onClick?: (event: ReactMouseEvent<HTMLInputElement>) => void
}

export function Checkbox({
  checked,
  indeterminate = false,
  onChange,
  label,
  disabled = false,
  onClick,
}: CheckboxProps): ReactElement {
  const input = useRef<HTMLInputElement | null>(null)
  useEffect(() => {
    if (input.current !== null) input.current.indeterminate = indeterminate
  }, [indeterminate])
  return (
    <span
      className="sd-checkbox"
      onClick={(event) => {
        event.stopPropagation()
      }}
    >
      <span className="sd-checkbox-control">
        <input
          ref={input}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-label={label}
          aria-checked={indeterminate ? 'mixed' : checked}
          onChange={(event) => {
            onChange(event.target.checked)
          }}
          onClick={onClick}
        />
        <span className="sd-checkbox-mark" aria-hidden="true">
          <IconCheckOutlineRegular size={12} />
        </span>
        <span className="sd-checkbox-dash" aria-hidden="true" />
      </span>
    </span>
  )
}
