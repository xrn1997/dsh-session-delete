/**
 * 场景实例的安装状态、默认读取与 Provider（从 `scene.ts` 拆出）：本文件只许 `import type { ClientScene }`，
 * 让 `scene.ts → 本文件 → state/*` 在值依赖上单向；环由 dependency-cruiser 守。
 */
import { createContext, createElement, useContext, type ReactElement, type ReactNode } from 'react'
import type { ClientScene } from '../scene.js'
let activeScene: ClientScene | null = null

export function getDefaultClientScene(): ClientScene {
  if (activeScene === null) {
    throw new Error('ClientScene 尚未安装：注册面先 installClientScene()，测试走 tests/client/support/setup.ts')
  }
  return activeScene
}

/** 已有就沿用（HMR 二次激活不换现场）；省略候选时只在未安装时现造一份；`replace` 只给测试。返回 Provider 要用的那一份。 */
export function installScene(
  candidate: ClientScene | undefined,
  createClientScene: () => ClientScene,
  options: { readonly replace?: boolean } = {},
): ClientScene {
  if (activeScene === null || options.replace === true) activeScene = candidate ?? createClientScene()
  return activeScene
}

const SceneContext = createContext<ClientScene | null>(null)

export function useClientScene(): ClientScene {
  return useContext(SceneContext) ?? getDefaultClientScene()
}

/** 宿主各槽位是互不相邻的 React 树：每个贡献各包一次，拿到的是同一实例（ADR-0048 无共同父级）。 */
export function ClientSceneProvider({
  scene,
  children,
}: {
  readonly scene: ClientScene
  readonly children?: ReactNode
}): ReactElement {
  return createElement(SceneContext.Provider, { value: scene }, children)
}
