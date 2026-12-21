/**
 * 回收站清单的失效通告台：动过回收站的动作戳一下，挂载时取一次数的面板据此重读（移入回收站住在侧栏菜单，
 * 两者无共同父级）。语义只有"变过"——一个递增修订号；实例由 `scene.ts` 创建并装成默认实例。
 * 修订台的胶水与归档档共用 `revision-store.ts` 的 `createRevisionScene`，但两档各持一份实例。
 */
import { getDefaultClientScene, useClientScene } from './scene-context.js'
import { createRevisionScene, type RevisionScene } from './revision-store.js'

/** 一台回收站修订台：戳一下 / 订阅 / 收场。 */
export type TrashRevisionScene = RevisionScene

export function createTrashRevisionScene(): TrashRevisionScene {
  return createRevisionScene()
}

/** 兼容自由函数：给了场景就用它，缺席（旧调用点与测试）才委托默认场景的实例。 */
export function invalidateTrash(scene?: { readonly trashRevisions: TrashRevisionScene }): void {
  ;(scene ?? getDefaultClientScene()).trashRevisions.invalidate()
}

/** 供面板订阅（生产走 Provider 的那一份；测试无 Provider 回退默认场景）。 */
export function useTrashRevision(): number {
  return useClientScene().trashRevisions.use()
}
