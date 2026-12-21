/**
 * 会话行菜单的**删除动作现场**（跨槽位现场之一）：一张待移入回收站的请求队列 + 递增序号 + 认领标记。
 *
 * 请求由菜单行落下（`requestDelete`），动作宿主（`write/delete-action-host.tsx`）认领并清场；
 * **现场本身不碰写链**——它只持有可实例化的请求队列（同批连续两次不同会话的删除都保留，宿主按队首依次处理；
 * 同一会话已在队列 / 在飞时不重复入队，避免首趟完成后补跑一趟注定 not-found 的删除）
 * 与跨重挂载的认领标记（HMR / 重挂时同一请求不会二次删除）。
 * 归 state 的依据与其余现场相同：可实例化、可复位、跨槽位共享同一实例（ADR-0067）。
 */
import { createStore } from './value-store.js'
import { getDefaultClientScene, useClientScene } from './scene-context.js'
import type { PickItem } from './batch-selection-store.js'

/** 现场里的一张请求：形状就是一条待移入回收站的会话，外加认领用的序号。 */
export interface DeleteActionRequest extends PickItem {
  readonly seq: number
}

export interface DeleteActionScene {
  request(input: PickItem): void
  /** 认领一次请求：每个请求对象只能被认领一次（跨组件重挂载仍只生效一次）。 */
  claim(expected: DeleteActionRequest): boolean
  clear(expected: DeleteActionRequest): void
  use(): DeleteActionRequest | null
  reset(): void
}

const EMPTY_QUEUE: readonly DeleteActionRequest[] = []

export function createDeleteActionScene(): DeleteActionScene {
  const queueStore = createStore<readonly DeleteActionRequest[]>(EMPTY_QUEUE)
  let nextSeq = 0
  let claimed = new WeakSet<DeleteActionRequest>()
  return {
    request(input): void {
      queueStore.update((queue) => {
        if (queue.some((item) => item.sessionId === input.sessionId)) return queue
        nextSeq += 1
        return [...queue, { seq: nextSeq, sessionId: input.sessionId, title: input.title }]
      })
    },
    claim(expected): boolean {
      if (claimed.has(expected)) return false
      claimed.add(expected)
      return true
    },
    clear(expected): void {
      queueStore.update((queue) => (queue[0] === expected ? queue.slice(1) : queue))
    },
    use(): DeleteActionRequest | null {
      return queueStore.useSelector((queue) => queue[0] ?? null)
    },
    reset(): void {
      queueStore.reset()
      nextSeq = 0
      claimed = new WeakSet()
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
