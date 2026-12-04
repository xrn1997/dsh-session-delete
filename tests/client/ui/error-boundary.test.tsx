/**
 * 槽位条目的通用错误边界（`src/client/ui/ErrorBoundary.tsx`）。
 *
 * 钉两件事：① 渲染期抛错的子树只画本地化占位、不再往上炸（宿主那一格不被连坐成空白）；
 * ② 原文与组件栈留在 `console.error`（诊断不吞）。包装件 `withErrorBoundary` 住 `host/guard.tsx`，
 * 用例在 `tests/client/host/guard.test.tsx`。
 */
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ErrorBoundary } from '../../../src/client/ui/ErrorBoundary.js'

const FALLBACK = '这一块暂时显示不出来（其余部分照常）'

function Bomb(): never {
  throw new Error('组件炸了')
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ErrorBoundary', () => {
  it('子组件渲染期抛错：只画本地化占位，不把异常继续抛给宿主', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // 修复前没有边界：React 的默认错误处理会把整棵根卸载（测试里直接抛出）。
    render(
      <ErrorBoundary fallback={FALLBACK}>
        <Bomb />
      </ErrorBoundary>,
    )
    expect(screen.getByRole('alert')).toHaveTextContent(FALLBACK)
    expect(error.mock.calls.some((call) => String(call[0]).includes('客户端条目渲染失败'))).toBe(true)
    expect(error.mock.calls.some((call) => call[1] instanceof Error)).toBe(true)
  })

  it('没有崩溃时原样渲染子节点，不插占位', () => {
    render(
      <ErrorBoundary fallback={FALLBACK}>
        <span>正常内容</span>
      </ErrorBoundary>,
    )
    expect(screen.getByText('正常内容')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
