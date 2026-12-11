/**
 * 两档共用的**修订台**（失效通告台）：一个递增修订号 + 订阅。回收站与归档各持一台实例，
 * 只共享这台胶水，不共享版本源——`invalidateTrash` 与 `invalidateArchive` 戳的仍是各自的 store
 * （ADR-0060 决定第 4 条、ADR-0067 的「场景实例各一份」）。
 *
 * 每台实例的 per-key 订阅粒度由 `createStore` 保：一个修订号变化只让订阅它的组件重渲，不是把两档
 * 并成一份全局修订。
 */
import { createStore } from './value-store.js'

export interface RevisionScene {
  /** 通告一次「这一档的可见性变过了」。 */
  invalidate(): void
  /** 当前修订号（当场读；显式 reload 用来同步消费当拍已达修订）。 */
  read(): number
  /** 供组件订阅：修订号进 `useGatedRefresh` 的修订集合。 */
  use(): number
  /** 场景收场：修订号归零（订阅者随组件卸载自行退订）。 */
  reset(): void
}

export function createRevisionScene(): RevisionScene {
  const revisionStore = createStore(0)
  return {
    invalidate(): void {
      revisionStore.update((revision) => revision + 1)
    },
    read(): number {
      return revisionStore.get()
    },
    use(): number {
      return revisionStore.use()
    },
    reset(): void {
      revisionStore.reset()
    },
  }
}
