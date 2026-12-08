/**
 * jsdom 补桩的那一层（与 `observe-width.ts` 给 `ResizeObserver` 补桩是同一条路子）。
 *
 * 洞只剩捕获那三个方法：jsdom 31 有真的 `PointerEvent`（`clientX` / `pointerId` 都喂得进），但
 * `Element.prototype.setPointerCapture` / `releasePointerCapture` / `hasPointerCapture` 仍然缺——
 * 拖动一碰捕获就抛，那是环境的洞，不是实现的 bug。
 *
 * 所以这里做两件事：① 给 `Element.prototype` 补上捕获那三个方法（真 Chromium 有）；
 * ② 提供 `firePointer`：一个窄封装，把任意 `pointer*` 类型、`clientX` 与确定的 `pointerId` 塞进
 * `PointerEvent` 并在 `act()` 里派发（自己 `dispatchEvent` 就得自己补这一步，见下）。React 18 的
 * pointer 事件仍走根容器委托，所以 `bubbles: true` 就能被接住。
 *
 * **生产代码里不许出现 `?.` 之类的"环境兜门"**：真宿主是 Chromium，这些 API 必然在场。
 */
import { act } from '@testing-library/react'

const capture = Element.prototype as unknown as {
  setPointerCapture: () => void
  releasePointerCapture: () => void
  hasPointerCapture: () => boolean
}

capture.setPointerCapture = () => {}
capture.releasePointerCapture = () => {}
capture.hasPointerCapture = () => true

export interface PointerInit {
  clientX: number
  pointerId?: number
}

export function firePointer(target: Element, type: string, init: PointerInit): void {
  const event = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX,
    pointerId: init.pointerId ?? 1,
  })
  // 绕开 `fireEvent` 就得自己补这一层：它内部是用 `act` 派发并冲刷 React 的更新队列的，
  // 裸 `dispatchEvent` 出去，handler 里的 `setState` 不会在这一句之后已经反映到 DOM 上。
  act(() => {
    target.dispatchEvent(event)
  })
}
