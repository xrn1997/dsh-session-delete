/**
 * 会话行菜单的**删除动作现场**（八份跨槽位现场之一）：一张「待移入回收站的请求」+ 一个递增序号。
 *
 * 请求由菜单行落下（`requestDelete`），动作宿主（`write/delete-action-host.tsx`）认领并清场；
 * **现场本身不碰写链**——它只持有一个可实例化的请求槽。归 state 的依据与其余现场相同：
 * 可实例化、可复位、跨槽位共享同一实例（ADR-0067）。
 */
import { createStore } from '../core/value-store.js'
import { getDefaultClientScene, useClientScene } from '../scene.js'
import type { PickItem } from './batch-selection-store.js'

/** 现场里的一张请求：形状就是一条待移入回收站的会话，外加认领用的序号。 */
export interface DeleteActionRequest extends PickItem {
  readonly seq: number
}

export interface DeleteActionScene {
  request(input: PickItem): void
  clear(expected: DeleteActionRequest): void
  use(): DeleteActionRequest | null
  reset(): void
}

export function createDeleteActionScene(): DeleteActionScene {
  const requestStore = createStore<DeleteActionRequest | null>(null)
  return {
    request(input): void {
      requestStore.publish((seq) => ({ seq, sessionId: input.sessionId, title: input.title }))
    },
    clear(expected): void {
      requestStore.update((current) => (current === expected ? null : current))
    },
    use(): DeleteActionRequest | null {
      return requestStore.use()
    },
    reset(): void {
      requestStore.reset()
    },
  }
}

/** 菜单行落下一次请求（委托进程场景的实例）。 */
export function requestDelete(input: PickItem): void {
  getDefaultClientScene().deleteAction.request(input)
}

/** 动作宿主读当前请求（委托进程场景的实例）。 */
export function useDeleteActionRequest(): DeleteActionRequest | null {
  return useClientScene().deleteAction.use()
}
