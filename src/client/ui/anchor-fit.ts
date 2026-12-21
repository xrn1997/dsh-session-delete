/**
 * 浮层挂锚点的两份纯数学：**竖直翻转**与**横向夹边**。Tooltip、PopupMenu 与拖放胶囊（`trash-entry.tsx`）
 * 各抄过一份同样的分支，这里收成唯一实现——几处再各自演进，视口边界行为就会开始分叉。
 *
 * 为什么是 JS 而不是 CSS：`position-area` + `position-try-fallbacks: flip-block, flip-inline`
 * 正是这件事的现代写法，但锚点定位目前是 **Limited availability**（Chrome 157 / Safari 27，
 * Firefox 不支持），现在换过去等于让 Firefox 拿到一个没有锚定的框。这份实现就是指南
 * `viewport-aware-dropdowns` 认可的那份 fallback；等锚点定位进 Baseline，把这两个函数删掉、
 * 换成一屏 CSS 即可（调用点住 `Tooltip.tsx`、`PopupMenu.tsx` 与 `trash-entry.tsx`）。
 *
 * 只做两件事，不认识 DOM、不读全局：入参给视口与锚点盒，出参给落点。
 */

/** 竖直方向的落点：`top` = 气泡底缘贴锚点顶（调用方按 -100% 位移或自己减高度），`bottom` = 气泡顶缘贴锚点底。 */
export type BlockPlacement = 'top' | 'bottom'

export interface BlockFitOptions {
  /** 锚点盒在视口坐标里的上下缘。 */
  readonly anchorTop: number
  readonly anchorBottom: number
  /** 气泡自己的高度（量过之后才调；未量到不要调）。 */
  readonly blockSize: number
  /** 首选方位。 */
  readonly preferred: BlockPlacement
  /** 锚点到气泡的距离。 */
  readonly gap: number
  /** 视口四边的安全边距。 */
  readonly edgeMargin: number
  /** 视口高度。 */
  readonly viewportBlockSize: number
}

export interface BlockFit {
  /** 实际方位：首选侧装不下、另一侧装得下时翻面，两边都装不下就维持首选。 */
  readonly placement: BlockPlacement
  /** 竖直落点：`top` 方位是气泡**底缘**，`bottom` 方位是气泡**顶缘**（视口坐标）。 */
  readonly boundary: number
}

/** 竖直翻转：装不下就翻到另一侧，翻不过去就维持首选（宁可贴边，也不跳到没有锚定的位置）。 */
export function fitBlock(options: BlockFitOptions): BlockFit {
  const { anchorTop, anchorBottom, blockSize, preferred, gap, edgeMargin, viewportBlockSize } = options
  const fitsBelow = anchorBottom + gap + blockSize <= viewportBlockSize - edgeMargin
  const fitsAbove = anchorTop - gap - blockSize >= edgeMargin
  const placement =
    preferred === 'bottom' && !fitsBelow && fitsAbove
      ? 'top'
      : preferred === 'top' && !fitsAbove && fitsBelow
        ? 'bottom'
        : preferred
  return {
    placement,
    boundary: placement === 'top' ? anchorTop - gap : anchorBottom + gap,
  }
}

/**
 * 横向夹边：给定元素**中心**与宽度，把它夹进「左右各留 `edgeMargin`」的视口里，返回左缘坐标。
 * 元素比视口还宽时按左缘贴边收口（先 `min` 后 `max`），不会算出负的左缘——与两份旧实现同序。
 */
export function clampInline(center: number, size: number, edgeMargin: number, viewportSize: number): number {
  const half = size / 2
  return Math.max(edgeMargin, Math.min(center - half, viewportSize - edgeMargin - size))
}
