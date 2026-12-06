// `inertProps` 的取值判据：宿主两代（React 18 / 19）都要「属性在场上」且控制台零告警。
// 空串在 19 里按 false 处理（属性被摘掉），`'true'` / `'false'` 字符串会触发 19 dev `console.error`，
// 所以这里钉的是 HTML 布尔属性规范名 `'inert'` 这一格，并实际挂载 DOM 校验开关切换与零告警。
import { createElement } from 'react'
import { render } from '@testing-library/react'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { inertProps } from '../../../src/client/ui/inert.js'

describe('inertProps', () => {
  it('要 inert 时交回规范名字符串 "inert"（避开 19 对 "" 的 false 语义与对 "true" 的 dev 报错）', () => {
    const props = inertProps(true) as { inert?: unknown }
    expect(props.inert).toBe('inert')
  })

  it('不要时一个属性都不交（不是 inert: undefined）', () => {
    expect(inertProps(false)).toEqual({})
  })

  it('真实挂载与开关切换：DOM 正确落入/摘除 inert 且控制台零 error/warn', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => {
      errorSpy.mockRestore()
      warnSpy.mockRestore()
    })

    const { getByTestId, rerender } = render(
      createElement('div', { 'data-testid': 'box', ...inertProps(true) }),
    )
    expect(getByTestId('box').hasAttribute('inert')).toBe(true)

    rerender(createElement('div', { 'data-testid': 'box', ...inertProps(false) }))
    expect(getByTestId('box').hasAttribute('inert')).toBe(false)

    expect(errorSpy).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
  })
})