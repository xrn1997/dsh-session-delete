// 浮层翻转与夹边是两份纯数学（Tooltip 与拖放胶囊共用）：只吃视口与锚点盒，不碰 DOM。
import { describe, expect, it } from 'vitest'
import { clampInline, fitBlock } from '../../../src/client/ui/anchor-fit.js'

const VIEWPORT = 800
const EDGE = 12
const GAP = 8
const BLOCK = 40

function fit(options: Partial<Parameters<typeof fitBlock>[0]> = {}): ReturnType<typeof fitBlock> {
  return fitBlock({
    anchorTop: 300,
    anchorBottom: 320,
    blockSize: BLOCK,
    preferred: 'bottom',
    gap: GAP,
    edgeMargin: EDGE,
    viewportBlockSize: VIEWPORT,
    ...options,
  })
}

describe('fitBlock · 竖直翻转', () => {
  it('首选下方且装得下：落点是锚点底 + gap', () => {
    expect(fit()).toEqual({ placement: 'bottom', boundary: 320 + GAP })
  })

  it('下方装不下、上方装得下：翻到上方，落点是锚点顶 − gap（气泡底缘）', () => {
    const result = fit({ anchorTop: VIEWPORT - 60, anchorBottom: VIEWPORT - 10 })
    expect(result).toEqual({ placement: 'top', boundary: VIEWPORT - 60 - GAP })
  })

  it('首选上方、上方装不下而下方装得下：翻到下方', () => {
    const result = fit({ anchorTop: 4, anchorBottom: 24, preferred: 'top' })
    expect(result).toEqual({ placement: 'bottom', boundary: 24 + GAP })
  })

  it('两侧都装不下：维持首选，不跳到没有锚定的位置', () => {
    const result = fit({ anchorTop: 2, anchorBottom: VIEWPORT - 2 })
    expect(result.placement).toBe('bottom')
    expect(result.boundary).toBe(VIEWPORT - 2 + GAP)
  })
})

describe('clampInline · 横向夹边', () => {
  it('中心落在中间：左缘 = 中心 − 半宽', () => {
    expect(clampInline(400, 100, EDGE, VIEWPORT)).toBe(350)
  })

  it('靠左溢出：左缘贴住边距', () => {
    expect(clampInline(10, 100, EDGE, VIEWPORT)).toBe(EDGE)
  })

  it('靠右溢出：右缘贴住边距', () => {
    expect(clampInline(VIEWPORT - 10, 100, EDGE, VIEWPORT)).toBe(VIEWPORT - EDGE - 100)
  })

  it('元素比视口还宽：按左缘贴边收口，不会算出负值', () => {
    expect(clampInline(200, VIEWPORT + 200, EDGE, VIEWPORT)).toBe(EDGE)
  })
})
