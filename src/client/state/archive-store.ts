/**
 * 归档档的**失效通告台**：动过归档可见性的动作戳一下（递增修订号），归档档据此重新取数。
 * 移入回收站/撤销不戳这里——那条链由 `useArchiveQuery` 直接订阅 `useTrashRevision()`；消费者只有它。
 * 修订台的胶水与回收站档共用 `revision-store.ts` 的 `createRevisionScene`，但两档各持一份实例。
 */
import { getDefaultClientScene, useClientScene } from './scene-context.js'
import { createRevisionScene, type RevisionScene } from './revision-store.js'

export type ArchiveRevisionScene = RevisionScene

export function createArchiveRevisionScene(): ArchiveRevisionScene {
  return createRevisionScene()
}

export function invalidateArchive(scene?: { readonly archiveRevisions: ArchiveRevisionScene }): void {
  ;(scene ?? getDefaultClientScene()).archiveRevisions.invalidate()
}

/** 供归档查询订阅（生产走 Provider 的那一份；测试无 Provider 回退默认场景）。 */
export function useArchiveRevision(): number {
  return useClientScene().archiveRevisions.use()
}

export function resetArchiveStore(): void {
  getDefaultClientScene().archiveRevisions.reset()
}
