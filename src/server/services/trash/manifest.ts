/**
 * 回收站清单的 **raw 索引端口**：只给 `src/server/services/trash/ledger.ts` 与对账实现；动词与路由只认 ledger，不认 storage domain 的形状；宿主 storage domain 的绑定在 `host-manifest.ts`
 *  （`list()` 不保证与 `session-trash/` 目录一致；对账在 ledger 的 `list()`）。
 *
 * **介质按「批」分记录（ADR-0087）**：单条搬移还是一条记录（键=条目 id，形状与旧装机一致，迁移零动作）；
 * 批量搬移把整段缓冲写成**一条 chunk 记录**（键 `chunk-*`，值 `{ entries }`）。这样：
 * - 批量 N 条只有一次原子写（宿主 per-record 介质的一次调用一次 fsync 不再乘 N）；
 * - 单条增删只动自己那一条小记录，不必重写整份清单；
 * - 从一条 chunk 里摘一行只重写那一条 chunk（几百条 · 几十 KB），不是 O(全部条目)。
 *
 * 旧装机的 per-record 行本来就是「一条记录一条行」，读时按同一套形状折进来，**没有迁移步骤**、没有一次性重写。
 */
import { randomUUID } from 'node:crypto'
import type { TrashEntry } from './entry.js'

/** chunk 记录的键前缀：宿主的 per-record 键必须过 `[a-zA-Z0-9_-]+`，所以不用冒号分隔。 */
export const MANIFEST_CHUNK_KEY_PREFIX = 'chunk-'

/** 批内缓冲的落盘水位：攒到这么多条就写一条 chunk 记录。
 *  它同时是**崩溃时的元数据窗口**：进程崩在「目录已搬、这段缓冲还没落盘」之间，最多这么多行要由对账按目录重建
 *  （`title` / `workspaceId` / `wasArchived` 降级，会话本体不丢）。取小值把窗口压到与单条搬移同一量级，
 *  写次数仍远低于每条一次（10k 条目 / 256 ≈ 40 条 chunk 记录）。摘除侧反过来：目录已删而清册行还在，
 *  由对账按「目录不在」收掉。 */
export const MANIFEST_BATCH_FLUSH_SIZE = 256

/** 一条 chunk 记录：批量搬移时一段缓冲里的全部行。 */
export interface ManifestChunk {
  readonly entries: readonly TrashEntry[]
}

/** 域里能读到的两种记录：chunk（批量写）与单条行（单条搬移 / 旧装机）。 */
export type ManifestRecord = TrashEntry | ManifestChunk

/** 一条记录是不是 chunk：只认 `entries` 数组这一格（单条行没有它）。 */
export function isManifestChunk(value: ManifestRecord): value is ManifestChunk {
  return Array.isArray((value as { readonly entries?: unknown }).entries)
}

/** 一条记录是不是单条行：以 `ManifestRecord` 为输入，判别只服务「单条记录」这一支。 */
export function isTrashEntryRecord(value: ManifestRecord): value is TrashEntry {
  return typeof (value as { readonly sessionId?: unknown }).sessionId === 'string'
}

/** 宿主 storage domain 的最小面。这是**接缝**，不是对宿主 API 的断言：探针只枚举到 `ctx.storageDomain` 有 `open` / `get` / `domains` / `reserved`
 *  等成员，**没有**枚举 `open()` 返回的 domain 句柄面 ⇒ 真实绑定由 `host-manifest.ts` 的 `createHostStorageManifest` 写一层薄适配。
 *
 *  读写都带键：chunk 与单条行靠键归属；`deleteMany` 是宿主的单写槽批量删（一次 fsync）。 */
export interface StorageDomainLike {
  readAll(): Promise<ReadonlyArray<{ readonly key: string; readonly value: ManifestRecord }>>
  put(key: string, value: ManifestRecord): Promise<void>
  deleteMany(keys: readonly string[]): Promise<void>
}

/** 批内缓冲写的把手（**双向**）：`add` / `remove` 只进内存，攒到 {@link MANIFEST_BATCH_FLUSH_SIZE} 或显式
 *  `flush` 才落盘。flush 先按批删的 id 归并它们所在的记录，再把批加的条目写成一条 chunk：两半各走一次
 *  端口整批写（同一批同时有加有删时就是两次 `readAll`；当前调用方一批只加或只删）。
 *  只在一个 `/apply` 批 / 一次 `/empty` 的范围内存在——跨批共享会让失败批的行与下一批抢同一段缓冲。 */
export interface ManifestBatchOptions {
  /** 一段批删成功落盘后的通知钩子（同进程内清册清理 retry 缓存与广播离场事件用）。 */
  readonly onCommittedRemoves?: (ids: readonly string[]) => void
}

export interface ManifestBatch {
  /** 到水位才写。失败时逐行通知原搬移组；没有接收者时仍向 flush 调用方抛出。 */
  add(entry: TrashEntry, onFailure?: (error: unknown) => void): Promise<void>
  /** 记一条要摘掉的行；到水位时**等这一次原子写**落定后返回。id 不在域里是 no-op（与 `remove` 幂等同义）。
   *  提供 `onFailure` 时，落盘失败逐条回调原恢复组（由组级回滚撤销）；未提供时其余待删放回缓冲，本条按未摘除抛出。 */
  remove(id: string, onFailure?: (error: unknown) => void): Promise<void>
  /** 撤销一条**尚未落盘**的批内摘除（恢复回滚用）：还在缓冲里 ⇒ 取消并回 `true`；已落盘、正在落盘、落盘失败或本无待删 ⇒ `false`（正在落盘的记入取消集，失败时不复活、成功时不通告）。 */
  cancelRemove(id: string): boolean
  /** 回滚撤销：目录已回去时连同落盘行摘掉；仍在回收站时只撤销缓冲，避免批尾覆盖单条补记。 */
  discard(id: string, mode?: 'pending-only'): Promise<void>
  /** 整段回滚撤销：缓冲或落盘失败的行在内存中丢弃，仅对已落盘的行发一次批删。 */
  discardMany(ids: readonly string[]): Promise<void>
  /** 把剩下的缓冲全部落盘（批尾与失败路都调一次；空缓冲是 no-op）。 */
  flush(): Promise<void>
  /** 取走「已成功落盘的批删 id」（取后清空）：调用方据此在**提交之后**补通告 / 清缓存。
   *  只有删那半真的写成功才记录；失败不记录。一次 flush 最多一段。 */
  takeCommittedRemoves(): readonly string[]
}

export interface ManifestPort {
  /** 属性声明：`list` 会被摘下来转交给对账（`manifest: { list: manifest.list, … }`），实现不读 `this`。 */
  list: () => Promise<TrashEntry[]>
  add: (entry: TrashEntry) => Promise<void>
  addMany: (entries: readonly TrashEntry[]) => Promise<void>
  remove: (id: string) => Promise<void>
  removeMany: (ids: readonly string[]) => Promise<void>
  /** 开一个批内缓冲（ADR-0087、ADR-0089）：批量搬移与批量摘除用它把每条一次写收成一段一次写。 */
  beginBatch: (options?: ManifestBatchOptions) => ManifestBatch
}

/** 一批一份，原子写、逐组失败和回滚均通过同一清册端口。 */
export function createManifestBatch(
  port: Pick<ManifestPort, 'addMany' | 'removeMany' | 'remove'>,
  options?: ManifestBatchOptions,
): ManifestBatch {
  const pendingAdds = new Map<string, { entry: TrashEntry; onFailure: ((error: unknown) => void) | undefined }>()
  /** 本批落盘失败、确定未写入域的条目 id：回滚撤销时跳过无意义的 port.remove。 */
  const failedAdds = new Set<string>()
  const pendingRemoves = new Map<string, ((error: unknown) => void) | undefined>()
  /** 正在落盘中的批删所对应的并发取消集：落盘失败时不再把期间已 `cancelRemove` 的 id 复活回待删队列。 */
  const activeRemoveCancels = new Set<Set<string>>()
  /** 已成功落盘的批删 id：交给调用方在提交之后补通告（`takeCommittedRemoves` 取走即清）。 */
  const committedRemoves: string[] = []
  const pending = (): number => pendingAdds.size + pendingRemoves.size
  /** await 前换出这一段，其他并发组可继续入列。写失败时只通知这一段，保留原组的回滚依据。
   *  摘除落盘失败时：带 `onFailure` 的逐条通知原组回滚（由于多键/多 chunk 删除非原子，不假定行仍在域中）；
   *  不带 `onFailure` 的放回缓冲待重试（`failedRemove` 与并发取消的除外）。 */
  const flushPending = async (failedRemove?: string): Promise<void> => {
    if (pending() === 0) return
    const adds = [...pendingAdds.values()]
    const removes = [...pendingRemoves.entries()]
    pendingAdds.clear()
    pendingRemoves.clear()
    // 走端口上的整批写（不是本文件的 const）：批的两次落盘与单条路径同一份实现，也同一道可注入的面。
    if (removes.length > 0) {
      const removeIds = removes.map(([id]) => id)
      const canceled = new Set<string>()
      activeRemoveCancels.add(canceled)
      let removeFailed = false
      try {
        await port.removeMany(removeIds)
      } catch (error) {
        removeFailed = true
        let shouldThrow = false
        for (const [id, onFailure] of removes) {
          if (onFailure !== undefined) {
            if (!canceled.has(id)) onFailure(error)
          } else {
            shouldThrow = true
            if (id !== failedRemove && !canceled.has(id)) pendingRemoves.set(id, undefined)
          }
        }
        if (shouldThrow) throw error
      } finally {
        activeRemoveCancels.delete(canceled)
      }
      if (!removeFailed) {
        const effectiveIds = canceled.size === 0 ? removeIds : removeIds.filter((id) => !canceled.has(id))
        if (effectiveIds.length > 0) {
          committedRemoves.push(...effectiveIds)
          options?.onCommittedRemoves?.(effectiveIds)
        }
      }
    }
    if (adds.length === 0) return
    try {
      await port.addMany(adds.map(({ entry }) => entry))
    } catch (error) {
      for (const { entry, onFailure } of adds) {
        failedAdds.add(entry.id)
        onFailure?.(error)
      }
      if (adds.some((row) => row.onFailure === undefined)) throw error
    }
  }
  return {
    async add(entry, onFailure) {
      // 批内先删后加：同一 id 的最后意图是「在」——把待删的那一格抵掉。
      pendingRemoves.delete(entry.id)
      failedAdds.delete(entry.id)
      pendingAdds.set(entry.id, { entry, onFailure })
      if (pending() >= MANIFEST_BATCH_FLUSH_SIZE) await flushPending()
    },
    async remove(id, onFailure) {
      // 批内先加后删且加的那条还在缓冲里：抵掉即可，域里从没出现过它。
      if (pendingAdds.delete(id)) return
      if (failedAdds.delete(id)) return
      pendingRemoves.set(id, onFailure)
      if (pending() >= MANIFEST_BATCH_FLUSH_SIZE) await flushPending(id)
    },
    cancelRemove(id) {
      if (pendingRemoves.delete(id)) return true
      for (const canceled of activeRemoveCancels) canceled.add(id)
      return false
    },
    async discard(id, mode) {
      // 还在缓冲里或落盘已失败：丢掉就等于没写过；已落过盘：从它所在的那条记录里摘掉（回滚路径本来就少见）。
      if (pendingAdds.delete(id) || failedAdds.delete(id)) return
      // 回滚一次尚未落盘的批内摘除：行本来就没动过。
      if (pendingRemoves.delete(id)) return
      if (mode !== 'pending-only') await port.remove(id)
    },
    async discardMany(ids) {
      const persisted: string[] = []
      for (const id of ids) {
        if (pendingAdds.delete(id) || failedAdds.delete(id) || pendingRemoves.delete(id)) continue
        persisted.push(id)
      }
      if (persisted.length > 0) await port.removeMany(persisted)
    },
    async flush() {
      await flushPending()
    },
    takeCommittedRemoves() {
      return committedRemoves.splice(0)
    },
  }
}

interface LoadedState {
  readonly rows: Map<string, TrashEntry>
  /** 每条 id 出现在过的全部记录键（chunk 或单条键）：重复落盘时摘除一并清干净，防僵尸复活。 */
  readonly locations: Map<string, string[]>
  /** chunk 键 → 该 chunk 当前的全部行（重写时用；值是快照，不再是活引用）。 */
  readonly chunks: Map<string, readonly TrashEntry[]>
}

/**
 * 「一批记录」模型上的清单实现。写全部经一条本进程内的串行队列：宿主的域写链只保证「一次写」之间有序，
 * 管不了「读到的记录 + 这次要写的记录」之间的交错；并发批先读后写时必须串起来。
 */
export function createStorageManifest(domain: StorageDomainLike): ManifestPort {
  let chain: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
    const next = chain.then(run, run)
    chain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /** 折出「id → 入口」、「id → 全部所在记录键」与「chunk 键 → 行集」，同一 id 跨多条记录出现时全部记账。 */
  const loadState = async (): Promise<LoadedState> => {
    const records = await domain.readAll()
    const rows = new Map<string, TrashEntry>()
    const locations = new Map<string, string[]>()
    const chunks = new Map<string, readonly TrashEntry[]>()
    const track = (entry: TrashEntry, key: string): void => {
      rows.set(entry.id, entry)
      const list = locations.get(entry.id)
      if (list === undefined) locations.set(entry.id, [key])
      else list.push(key)
    }
    for (const record of records) {
      if (isManifestChunk(record.value)) {
        chunks.set(record.key, record.value.entries)
        for (const entry of record.value.entries) track(entry, record.key)
        continue
      }
      if (isTrashEntryRecord(record.value)) track(record.value, record.key)
    }
    return { rows, locations, chunks }
  }

  /** 把 ids 从它们出现的**全部**记录里摘掉（包括跨单条与 chunk 残留的重复副本）：单条记录合一次批删；chunk 改写（空 chunk 直接删）。 */
  const dropLocated = async (state: LoadedState, ids: readonly string[]): Promise<void> => {
    const chunkKeys = new Set<string>()
    const singleKeys = new Set<string>()
    for (const id of ids) {
      for (const key of state.locations.get(id) ?? []) {
        if (state.chunks.has(key)) chunkKeys.add(key)
        else singleKeys.add(key)
      }
    }
    if (singleKeys.size > 0) await domain.deleteMany([...singleKeys])
    if (chunkKeys.size === 0) return
    const drop = new Set(ids)
    const emptied: string[] = []
    for (const key of chunkKeys) {
      const next = (state.chunks.get(key) ?? []).filter((entry) => !drop.has(entry.id))
      if (next.length === 0) emptied.push(key)
      else await domain.put(key, { entries: next })
    }
    if (emptied.length > 0) await domain.deleteMany(emptied)
  }

  /** 一次原子写：整段条目写成一条 chunk 记录。重复 id（重试/并发）先把旧的那份摘掉，保持「同一 id 只有一行」的幂等。 */
  const addMany = async (entries: readonly TrashEntry[]): Promise<void> => {
    if (entries.length === 0) return
    await exclusive(async () => {
      const state = await loadState()
      const duplicates = entries.flatMap((entry) => (state.rows.has(entry.id) ? [entry.id] : []))
      if (duplicates.length > 0) await dropLocated(state, duplicates)
      await domain.put(`${MANIFEST_CHUNK_KEY_PREFIX}${Date.now().toString(36)}-${randomUUID()}`, { entries })
    })
  }

  const removeMany = async (ids: readonly string[]): Promise<void> => {
    if (ids.length === 0) return
    await exclusive(async () => {
      const state = await loadState()
      await dropLocated(state, ids)
    })
  }

  const port: ManifestPort = {
    async list() {
      const state = await exclusive(loadState)
      return [...state.rows.values()].sort((a, b) => b.deletedAt - a.deletedAt)
    },
    async add(entry) {
      // 单条：一条小记录（键=条目 id）。旧副本若跨多处或落在 chunk 里先摘掉非本键旧副本，避免复活。
      await exclusive(async () => {
        const state = await loadState()
        const keys = state.locations.get(entry.id) ?? []
        if (keys.some((key) => key !== entry.id || state.chunks.has(key))) {
          await dropLocated(state, [entry.id])
        }
        await domain.put(entry.id, entry)
      })
    },
    addMany,
    async remove(id) {
      await removeMany([id])
    },
    removeMany,
    beginBatch: (options) => createManifestBatch(port, options),
  }
  return port
}
