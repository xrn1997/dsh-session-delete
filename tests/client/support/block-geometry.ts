// 提问轨的「当前句」读的是**块的位置**（`use-prompt-rail.ts` 的 `update()` 按 `getBoundingClientRect().top`
// 与让位线比较）；jsdom 没有布局，矩形恒 0 ⇒ 每一块都算「已滚过视口顶」，当前句恒是最后一句。
// 这里给详情栏装一具**最小几何**：被 `scrollIntoView` 到的那块落在让位线上，DOM 序在它之前的块
// 已滚过视口顶、之后的还在下面，容器有高度。生产代码一行都不为测试让路（手法同 `observe-width.ts`：
// 只换量法，不换判据）。按 DOM 序记账是因为版面单调（文档序即纵向序）；若只把「其余块」一律放下面，
// 向前跳（目标不是第一块）时 `update()` 会在第一块就断掉、当前句静默丢失。
//
// 为什么需要它：React 18 与 19 都是 `useLayoutEffect`（`reveal`）先于 passive `useEffect`（`update()`）。
// 无布局几何时补页后全块 `top` 为 0，`update()` 最终都会把高亮覆盖回最后一句；18 下仅靠 `waitFor`
// 在 `useLayoutEffect` 同步提交后、passive `useEffect` 异步 flush 前撞见中间帧，19 的 flush 时机把该假象暴露出来。
// 装了几何后两代给出同一结论。

/** 容器顶（视口坐标）与高度。取值的不变量：目标块落在让位线上，`UNSCROLLED_TOP` 在让位线之下、
 *  `SCROLLED_PAST_TOP` 在让位线之上（让位线的判据见 `use-prompt-rail.ts` 的 `update`）；与滚动量
 *  的替身（`use-prompt-rail.test.tsx`）合用进「已到底」分支时，`UNSCROLLED_TOP` 还得落在容器视口
 *  之外，否则会让位线之下的块被当成「仍可见」。 */
const VIEWPORT_TOP = 100
const VIEWPORT_HEIGHT = 800
/** 一块的高度。 */
const BLOCK_HEIGHT = 24
/** 没被滚到的那块的位置：DOM 序在目标之前的已滚过视口顶（让位线之上），之后的远在让位线之下。 */
const SCROLLED_PAST_TOP = -BLOCK_HEIGHT
const UNSCROLLED_TOP = 400

const rectOf = (top: number, height: number): DOMRect => ({
  x: 0,
  y: top,
  top,
  left: 0,
  right: 0,
  bottom: top + height,
  height,
  width: 0,
  toJSON: () => ({}),
})

/**
 * 装一具「滚动会移动块」的几何，返回还原函数（挂 `onTestFinished` 或 try/finally）。
 * @param offset - 让位线离容器顶的距离（像素）；缺省 44，与 `JUMP_SCROLL_MARGIN_PX` 同值。
 */
export function installBlockGeometry(offset = 44): () => void {
  // 用属性描述符存取：直接读方法引用会被 lint 的 `unbound-method` 拦（也真的会丢 `this`）。
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  const originalRect = Object.getOwnPropertyDescriptor(Element.prototype, 'getBoundingClientRect')
  /** 最近一次被滚到的块 id：几何跟着它走，滚动之后那块才在让位线上。 */
  let scrolledTo: string | null = null

  HTMLElement.prototype.scrollIntoView = function (this: HTMLElement): void {
    const id = this.getAttribute('data-block-id')
    if (id !== null) scrolledTo = id
  }

  Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
    // 详情栏的滚动容器：有高度、顶在 VIEWPORT_TOP。
    if (this.classList.contains('sd-stable-scroll')) return rectOf(VIEWPORT_TOP, VIEWPORT_HEIGHT)
    const id = this.getAttribute('data-block-id')
    // 其余元素保持 jsdom 的零矩形（宽度量法另有替身，见 observe-width.ts）。
    if (id === null) return rectOf(0, 0)
    if (id === scrolledTo) return rectOf(VIEWPORT_TOP + offset, BLOCK_HEIGHT)
    // 目标前后按 DOM 序记账（在目标之前 → 已滚过视口顶；之后 → 还在下面）。块序取自
    // ownerDocument 全文档：多栏同挂且 data-block-id 撞名时会认错目标。
    const blocks = Array.from(this.ownerDocument.querySelectorAll('[data-block-id]'))
    const here = blocks.indexOf(this)
    const target = blocks.findIndex((node) => node.getAttribute('data-block-id') === scrolledTo)
    // 目标元素查不到（翻页把它换掉了等）时退回「都在下面」的旧账，不猜。
    const scrolledPast = target !== -1 && here !== -1 && here < target
    return rectOf(scrolledPast ? SCROLLED_PAST_TOP : UNSCROLLED_TOP, BLOCK_HEIGHT)
  }

  return () => {
    if (originalRect === undefined) Reflect.deleteProperty(Element.prototype, 'getBoundingClientRect')
    else Object.defineProperty(Element.prototype, 'getBoundingClientRect', originalRect)
    if (originalScrollIntoView === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    else Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
  }
}
