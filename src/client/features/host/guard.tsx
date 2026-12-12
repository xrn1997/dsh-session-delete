/**
 * 槽位贡献的**包装件**：把通用错误边界（`ui/ErrorBoundary.tsx`）与场景实例（`scene.ts`）装进同一个
 * 组件——注册表里登记的组件就是这一层。
 *
 * **为什么这一层不在 `ui/`**：边界是能独立用的通用控件，场景是应用知识。`ui/` 作为库不碰应用知识
 * （层序门对「指向 `scene.ts` 的边」豁免，所以这是形态选择、不是机器判据）；把「场景随贡献进子树」
 * 放在这里，两边都不越界。
 * 宿主各槽位是互不相邻的 React 树，跨槽位共享靠同一实例（不是树），所以 Provider 只能挂在条目边界上。
 */
import type { ComponentType, ReactElement } from 'react'
import { ClientSceneProvider, type ClientScene } from '../../scene.js'
import { ErrorBoundary } from '../../ui/ErrorBoundary.js'

/**
 * 把一条槽位贡献包进边界：`displayName` 带上来源，测试与宿主调试面板都能一眼看出这是被隔离过的那颗。
 * 生产传场景实例；测试/旧调用点省略 ⇒ 组件里的 `useClientScene()` 回退默认场景。
 */
export function withErrorBoundary<P extends object>(
  Wrapped: ComponentType<P>,
  fallback: string,
  scene?: ClientScene,
): ComponentType<P> {
  const Guarded = (props: P): ReactElement => (
    <ErrorBoundary fallback={fallback}>
      {scene === undefined ? (
        <Wrapped {...props} />
      ) : (
        <ClientSceneProvider scene={scene}>
          <Wrapped {...props} />
        </ClientSceneProvider>
      )}
    </ErrorBoundary>
  )
  // 先认显式 `displayName`，再认函数/类的名字（宿主调试面板与测试都靠它认出这是哪一颗被隔离过）。
  const named = Wrapped as { displayName?: string; name?: string }
  Guarded.displayName = `withErrorBoundary(${named.displayName ?? named.name ?? 'Component'})`
  return Guarded
}
