/**
 * 槽位贡献的包装件（`src/client/features/host/guard.tsx`）：把通用错误边界与场景实例装进注册表登记的那颗组件。
 *
 * 钉三件事：① 正常时原样透传 props，`displayName` 能认出被隔离过的那颗（注册处自检靠它）；
 * ② 崩溃时只收起自己那一块；③ 传了 `scene` 就经 Provider 进子树，省略时回退已安装的默认场景。
 * 边界本身的渲染由本文件的崩溃用例覆盖（`withErrorBoundary` 内的 `ErrorBoundary`）。
 */
import { render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withErrorBoundary } from '../../../../src/client/features/host/guard.js'
import {
  createClientScene,
  getDefaultClientScene,
  useClientScene,
  type ClientScene,
} from '../../../../src/client/scene.js'

const FALLBACK = '这一块暂时显示不出来（其余部分照常）'

function Bomb(): never {
  throw new Error('组件炸了')
}

/** 把子树读到的场景与调用方给的期望实例对一下：Provider 没进子树时会读到默认场景。 */
function SceneProbe({ expected }: { expected: ClientScene }): ReactElement {
  return <span data-testid="scene-probe">{useClientScene() === expected ? 'same' : 'other'}</span>
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('withErrorBoundary（注册处的包装）', () => {
  it('包出来的组件带 displayName（优先显式名，其次函数/类名），正常渲染透传 props', () => {
    const Inner = ({ label }: { label: string }) => <span>{label}</span>
    const Guarded = withErrorBoundary(Inner, FALLBACK)
    expect(Guarded.displayName).toBe('withErrorBoundary(Inner)')
    render(<Guarded label="透传的标签" />)
    expect(screen.getByText('透传的标签')).toBeInTheDocument()
  })

  it('包出来的组件崩溃时同样只收起自己那一块', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const Guarded = withErrorBoundary(Bomb as unknown as (props: Record<string, never>) => never, FALLBACK)
    render(<Guarded />)
    expect(screen.getByRole('alert')).toHaveTextContent(FALLBACK)
  })

  it('传了 scene 时子树经 Provider 读到同一实例', () => {
    const scene = createClientScene()
    const Guarded = withErrorBoundary(SceneProbe, FALLBACK, scene)
    render(<Guarded expected={scene} />)
    expect(screen.getByTestId('scene-probe')).toHaveTextContent('same')
  })

  it('省略 scene 时子树读已安装的默认场景，不多造第二份', () => {
    const installed = getDefaultClientScene()
    const Guarded = withErrorBoundary(SceneProbe, FALLBACK)
    render(<Guarded expected={installed} />)
    expect(screen.getByTestId('scene-probe')).toHaveTextContent('same')
  })
})
