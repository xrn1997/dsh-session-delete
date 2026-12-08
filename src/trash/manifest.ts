/**
 * 回收站清单的 **raw 索引端口**：只给 `src/trash/ledger.ts` 与对账实现；动词与路由只认 ledger，不认 storage domain 的形状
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
 *  写次数仍远低于每条一次（10k 条目 / 256 ≈ 40 条 chunk 记录）。 */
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
 *  等成员，**没有**枚举 `open()` 返回的 domain 句柄面 ⇒ 真实绑定由 `src/trash/storage-manifest.ts` 的 `createHostStorageManifest` 写一层薄适配。
 *
 *  读写都带键：chunk 与单条行靠键归属；`deleteMany` 是宿主的单写槽批量删（一次 fsync）。 */
export interface StorageDomainLike {
  readAll(): Promise<ReadonlyArray<{ readonly key: string; readonly value: ManifestRecord }>>
  put(key: string, value: ManifestRecord): Promise<void>
  deleteMany(keys: readonly string[]): Promise<void>
}

/** 批内缓冲写的把手：`add` 只进内存，攒到 {@link MANIFEST_BATCH_FLUSH_SIZE} 或显式 `flush` 才写成一条 chunk。
 *  只在一个 `/apply` 批的范围内存在——跨批共享会让失败批的行与下一批抢同一段缓冲。 */
export interface ManifestBatch {
  /** 记一条已搬进回收站的行；到水位时**等这一次原子写**落定后返回（崩溃窗口因此有上界）。 */
  add(entry: TrashEntry): Promise<void>
  /** 回滚撤销：还在缓冲里就丢掉；已经落过盘则从它所在的记录里摘掉。 */
  discard(id: string): Promise<void>
  /** 把剩下的缓冲全部落盘（批尾与失败路都调一次；空缓冲是 no-op）。 */
  flush(): Promise<void>
}

export interface ManifestPort {
  /** 属性声明：`list` 会被摘下来转交给对账（`manifest: { list: manifest.list, … }`），实现不读 `this`。 */
  list: () => Promise<TrashEntry[]>
  add: (entry: TrashEntry) => Promise<void>
  addMany: (entries: readonly TrashEntry[]) => Promise<void>
  remove: (id: string) => Promise<void>
  removeMany: (ids: readonly string[]) => Promise<void>
  /** 开一个批内缓冲（ADR-0087）：批量搬移用它把每条一次写收成一段一次写。 */
  beginBatch: () => ManifestBatch
}

/** 一条已读到的行与它所在的记录键：摘除时要回到那条记录（chunk 要整体重写，单条直接删键）。 */
interface LocatedRow {
  readonly key: string
  readonly entry: TrashEntry
}

interface LoadedState {
  readonly rows: Map<string, LocatedRow>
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
    chain = next.then(() => undefined, () => undefined)
    return next
  }

  /** 折出「id → 所在记录」与「chunk 键 → 行集」。同一 id 出现在多条记录里是异常态（重试撞出的重复）：
   *  后读到的覆盖先读到的，摘除时只摘这一份，另一份留给下一次迁移/重试清理（不在这里猜哪份真）。 */
  const loadState = async (): Promise<LoadedState> => {
    const records = await domain.readAll()
    const rows = new Map<string, LocatedRow>()
    const chunks = new Map<string, readonly TrashEntry[]>()
    for (const record of records) {
      if (isManifestChunk(record.value)) {
        chunks.set(record.key, record.value.entries)
        for (const entry of record.value.entries) rows.set(entry.id, { key: record.key, entry })
        continue
      }
      if (isTrashEntryRecord(record.value)) rows.set(record.value.id, { key: record.key, entry: record.value })
    }
    return { rows, chunks }
  }

  /** 把 ids 从它们所在的记录里摘掉：单条记录合一次批删；chunk 改写（空 chunk 直接删）。
   *  调用方已持锁；本函数只发写。 */
  const dropLocated = async (state: LoadedState, ids: readonly string[]): Promise<void> => {
    const chunkKeys = new Set<string>()
    const singleKeys: string[] = []
    for (const id of ids) {
      const located = state.rows.get(id)
      if (located === undefined) continue
      if (state.chunks.has(located.key)) chunkKeys.add(located.key)
      else singleKeys.push(located.key)
    }
    if (singleKeys.length > 0) await domain.deleteMany(singleKeys)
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
      return [...state.rows.values()].map((row) => row.entry).sort((a, b) => b.deletedAt - a.deletedAt)
    },
    async add(entry) {
      // 单条：一条小记录（键=条目 id）。重复加入是覆盖，与旧装机的键语义一致。
      await exclusive(async () => {
        const state = await loadState()
        const located = state.rows.get(entry.id)
        // 旧副本在 chunk 里就先摘掉（chunk 重写）；在单条记录里则直接覆盖同一个键。
        if (located !== undefined && state.chunks.has(located.key)) await dropLocated(state, [entry.id])
        await domain.put(entry.id, entry)
      })
    },
    addMany,
    async remove(id) { await removeMany([id]) },
    removeMany,
    beginBatch() {
      const pending = new Map<string, TrashEntry>()
      const flushPending = async (): Promise<void> => {
        if (pending.size === 0) return
        const entries = [...pending.values()]
        pending.clear()
        await addMany(entries)
      }
      return {
        async add(entry) {
          pending.set(entry.id, entry)
          if (pending.size >= MANIFEST_BATCH_FLUSH_SIZE) await flushPending()
        },
        async discard(id) {
          // 还在缓冲里：丢掉就等于没写过；已落过盘：从它所在的那条记录里摘掉（回滚路径本来就少见）。
          if (pending.delete(id)) return
          await port.remove(id)
        },
        async flush() { await flushPending() },
      }
    },
  }
  return port
}