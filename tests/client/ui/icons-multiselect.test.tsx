// 多选两态字形（自绘）：叠层勾选框 = 进入多选；框 + 叉 = 退出多选。
// 几何是设计决定（用户 2026-12-02 样张 → 本族 16×16 / 1px 重画），所以这里逐字钉 path。
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { ReactElement } from 'react'
import { IconMultiSelectExit, IconMultiSelectStack } from '../../../src/client/ui/icons.js'

const glyphOf = (ui: ReactElement): SVGSVGElement =>
  render(ui).container.querySelector('svg') as SVGSVGElement

describe('多选两态字形（自绘）', () => {
  it('叠层勾选框：前框 + 勾 + 右下叠层线', () => {
    const glyph = glyphOf(<IconMultiSelectStack size={14} />)
    expect(glyph.getAttribute('viewBox')).toBe('0 0 16 16')
    expect(glyph.getAttribute('width')).toBe('14')
    expect(glyph.getAttribute('aria-hidden')).toBe('true')
    expect(glyph.innerHTML).toContain('x="2.5" y="2.5" width="9" height="9" rx="2.5"')
    expect(glyph.innerHTML).toContain('M4.6 7.1 6.1 8.7 9.4 5.3')
    expect(glyph.innerHTML).toContain('M6 13.5H10.5C12.05 13.5 13.5 12.05 13.5 10.5V6')
  })

  it('框 + 叉：11×11 圆角框与两笔叉', () => {
    const glyph = glyphOf(<IconMultiSelectExit size={14} />)
    expect(glyph.innerHTML).toContain('x="2.5" y="2.5" width="11" height="11" rx="3"')
    expect(glyph.innerHTML).toContain('M5.6 5.6 10.4 10.4')
    expect(glyph.innerHTML).toContain('M10.4 5.6 5.6 10.4')
  })
})