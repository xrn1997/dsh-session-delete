/**
 * 浏览器半的**场景 seam**：各份跨槽位现场聚成一个实例。进程场景必须由注册面安装（未装即接线错，不懒建第二份账）；
 * 测试每例换新；各槽位经 `ClientSceneProvider` 读同一实例（宿主槽位是互不相邻的 React 树）。
 */
import { createStore, type ClientStore } from './state/value-store.js'
import { installScene } from './state/scene-context.js'
export { ClientSceneProvider, getDefaultClientScene, useClientScene } from './state/scene-context.js'
import { createArchiveRevisionScene, type ArchiveRevisionScene } from './state/archive-store.js'
import { createBatchSelectionScene, type BatchSelectionScene } from './state/batch-selection-store.js'
import { createCapabilitiesScene, type CapabilitiesScene } from './state/capabilities.js'
import { createDeleteActionScene, type DeleteActionScene } from './state/delete-action.js'
import { createHostRowsScene, type HostRowsScene } from './state/host-rows.js'
import { createMainViewScene, type MainViewScene } from './state/main-view.js'
import { createTrashRevisionScene, type TrashRevisionScene } from './state/trash-store.js'
import { createTrashSnapshotScene, type TrashSnapshotScene } from './state/trash-snapshot.js'
import { createUndoNoticeScene, type UndoNoticeScene } from './state/undo-notices.js'

/** ui-settings 共享表单。条目身份交给 get，写入只提交操作和编辑时的版本。 */
export interface ConfigSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  revision: number | undefined
  writable: boolean
  value: unknown
  base: unknown
  user: unknown
}
export type SettingsChange =
  | { op: 'set'; path: string[]; value: number | string | boolean }
  | { op: 'unset'; path: string[] }

export interface ConfigForm {
  getSnapshot(): ConfigSnapshot
  subscribe(listener: () => void): () => void
  mutate(ops: readonly SettingsChange[], expectedRevision: number): Promise<boolean>
}

export interface ConfigForms {
  get(entryId: string): ConfigForm
  describe(): {
    getSnapshot(): { error: string | null }
    subscribe(listener: () => void): () => void
    ensure(): Promise<void>
  }
}

type SearchTarget = () => (() => void) | null
interface SearchBinding {
  readonly keys: readonly string[]
  readonly aria: string | undefined
}

export interface ClientScene {
  readonly trashRevisions: TrashRevisionScene
  readonly archiveRevisions: ArchiveRevisionScene
  readonly snapshot: TrashSnapshotScene
  readonly undo: UndoNoticeScene
  readonly mainView: MainViewScene
  readonly hostRows: HostRowsScene
  readonly batchSelection: BatchSelectionScene
  readonly deleteAction: DeleteActionScene
  /** 宿主能力（激活时探测一次；`undefined` = 未知）。 */
  readonly capabilities: CapabilitiesScene
  readonly settings: ClientStore<ConfigForms | null>
  readonly searchTarget: ClientStore<SearchTarget | null>
  readonly searchBinding: ClientStore<SearchBinding | null>
  /** 场景收场：各份现场一起回初值（测试收场只调这一条）。 */
  reset(): void
}

export function createClientScene(): ClientScene {
  const scene: ClientScene = {
    trashRevisions: createTrashRevisionScene(),
    archiveRevisions: createArchiveRevisionScene(),
    snapshot: createTrashSnapshotScene(),
    undo: createUndoNoticeScene(),
    mainView: createMainViewScene(),
    hostRows: createHostRowsScene(),
    batchSelection: createBatchSelectionScene(),
    deleteAction: createDeleteActionScene(),
    capabilities: createCapabilitiesScene(),
    settings: createStore<ConfigForms | null>(null),
    searchTarget: createStore<SearchTarget | null>(null),
    searchBinding: createStore<SearchBinding | null>(null),
    reset(): void {
      scene.settings.reset()
      scene.searchTarget.reset()
      scene.searchBinding.reset()
      scene.trashRevisions.reset()
      scene.archiveRevisions.reset()
      scene.snapshot.reset()
      scene.undo.reset()
      scene.mainView.reset()
      scene.hostRows.reset()
      scene.batchSelection.reset()
      scene.deleteAction.reset()
      scene.capabilities.reset()
    },
  }
  return scene
}

export function installClientScene(candidate?: ClientScene, options: { readonly replace?: boolean } = {}): ClientScene {
  return installScene(candidate, createClientScene, options)
}
