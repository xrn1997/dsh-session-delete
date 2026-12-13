/**
 * 回收站清单的 **raw 索引端口**：只给 `src/server/services/trash/ledger.ts` 与对账实现；动词与路由只认 ledger，不认 storage domain 的形状（本文件同时拥有宿主 storage domain 的绑定 `createHostStorageManifest`）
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
import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { REQUIRED_ENTRY_FIELDS, type TrashEntry } from './entry.js'

/** chunk 记录的键前缀：宿主的 per-record 键必须过 `[a-zA-Z0-9_-]+`，所以不用冒号分隔。 */
export const MANIFEST_CHUNK_KEY_PREFIX = 'chunk-'

/** 批内缓冲的落盘水位：攒到这么多条就写一条 chunk 记录。
 *  它同时是**崩溃时的元数据窗口**：进程崩在「目录已搬、这段缓冲还没落盘」之间，最多这么多行要由对账按目录重建
 *  （`title` / `workspaceId` / `wasArchived` 降级，会话本体不丢）。取小值把窗口压到与单条搬移同一量级，
 *  写次数仍远低于每条一次（10k 条目 / 256 ≈ 40 条 chunk 记录）。摘除侧反过来：目录已删而清册行还在，
 *  由对账按「目录不在」收掉（ADR-0089）。 */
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
 *  等成员，**没有**枚举 `open()` 返回的 domain 句柄面 ⇒ 真实绑定由 同文件的 `createHostStorageManifest` 写一层薄适配。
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
export interface ManifestBatch {
  /** 记一条已搬进回收站的行；到水位时**等这一次原子写**落定后返回（崩溃窗口因此有上界）。 */
  add(entry: TrashEntry): Promise<void>
  /** 记一条要摘掉的行；到水位时**等这一次原子写**落定后返回。id 不在域里是 no-op（与 `remove` 幂等同义）。 */
  remove(id: string): Promise<void>
  /** 回滚撤销：还在缓冲里就丢掉；已经落过盘则从它所在的记录里摘掉。 */
  discard(id: string): Promise<void>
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
  /** 开一个批内缓冲（ADR-0087 / 0089）：批量搬移与批量摘除用它把每条一次写收成一段一次写。 */
  beginBatch: () => ManifestBatch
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
    beginBatch() {
      const pendingAdds = new Map<string, TrashEntry>()
      const pendingRemoves = new Set<string>()
      /** 已成功落盘的批删 id：交给调用方在提交之后补通告（`takeCommittedRemoves` 取走即清）。 */
      const committedRemoves: string[] = []
      const pending = (): number => pendingAdds.size + pendingRemoves.size
      /** 一次 flush 只做两个整批写：先 `removeMany` 归并批删命中的记录，再 `addMany` 写一条 chunk。
       *  两半都用单条路径同一份实现（chunk 归并只写一遍）；缓冲在 await 之前就换出（与 `addMany` 同法）：
       *  写失败时这一批不再重放，留下的行由下一次对账收。 */
      const flushPending = async (): Promise<void> => {
        if (pending() === 0) return
        const adds = [...pendingAdds.values()]
        const removes = [...pendingRemoves]
        pendingAdds.clear()
        pendingRemoves.clear()
        // 走端口上的整批写（不是本文件的 const）：批的两次落盘与单条路径同一份实现，也同一道可注入的面。
        if (removes.length > 0) {
          await port.removeMany(removes)
          committedRemoves.push(...removes)
        }
        if (adds.length > 0) await port.addMany(adds)
      }
      return {
        async add(entry) {
          // 批内先删后加：同一 id 的最后意图是「在」——把待删的那一格抵掉。
          pendingRemoves.delete(entry.id)
          pendingAdds.set(entry.id, entry)
          if (pending() >= MANIFEST_BATCH_FLUSH_SIZE) await flushPending()
        },
        async remove(id) {
          // 批内先加后删且加的那条还在缓冲里：抵掉即可，域里从没出现过它。
          if (pendingAdds.delete(id)) return
          pendingRemoves.add(id)
          if (pending() >= MANIFEST_BATCH_FLUSH_SIZE) await flushPending()
        },
        async discard(id) {
          // 还在缓冲里：丢掉就等于没写过；已落过盘：从它所在的那条记录里摘掉（回滚路径本来就少见）。
          if (pendingAdds.delete(id)) return
          // 回滚一次批内摘除：行本来就没动过。
          if (pendingRemoves.delete(id)) return
          await port.remove(id)
        },
        async flush() {
          await flushPending()
        },
        takeCommittedRemoves() {
          return committedRemoves.splice(0)
        },
      }
    },
  }
  return port
}

/* ------------------------------------------------------------------ *
 * 清单：宿主 storage domain 的绑定
 * ------------------------------------------------------------------ */

/** 本插件自己的域（`ARCHITECTURE.md` §7 的「清册」条：介质落在数据根下的 `storages/`）。**名字必须带插件专属前缀**：domain 名是 facility 里的**全局键**，
 *  一个名字只能 `open()` 一次（句柄归调用方所有）——别人先占了同名域，本插件会**在激活时**抛错，整个插件不工作。前缀取 npm scope（`xrn1997`）。
 *  名字还要过宿主的 `UNIT_NAME_RE`（asar `dsh-storage/lib/index.js` 原文 `/^[a-z][a-z0-9_]*$/`）⇒ 只能小写字母数字下划线。 */
const TRASH_DOMAIN_NAME = 'xrn1997_session_delete_trash'

const UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/

/**
 * `defineDomain` / `domainTable` 的窄镜像。官方实现在 asar `dsh/node_modules/@deepseek-ai/dsh-storage-domain/lib/index.js`：
 * `domainTable(schema)` 回 `{ valueSchema: schema }`；
 * `defineDomain(spec)` 逐项校验（`UNIT_NAME_RE`、version 为非负整数、`compatibleVersions` 必须低于 version、`layout` ∈ {single, per-record}、
 * `invalidRecords` ∈ {backup-and-skip}、表名同样过 `UNIT_NAME_RE`）后**原样返回 spec**。它是宿主包：跨插件值 import 是红线，它也不在本插件依赖里
 * ⇒ 照原文写一份本地镜像。
 */
function domainTable<T>(schema: T): { valueSchema: T } {
  return { valueSchema: schema }
}

interface DomainSpecLike {
  name: string
  version: number
  compatibleVersions?: readonly number[]
  layout?: 'single' | 'per-record'
  invalidRecords?: 'backup-and-skip'
  tables: Record<string, { valueSchema: { parse: (value: unknown) => unknown } }>
}

function defineDomain<T extends DomainSpecLike>(spec: T): T {
  if (!UNIT_NAME_RE.test(spec.name)) throw new Error(`domain name '${spec.name}' must match ${UNIT_NAME_RE}`)
  if (!Number.isInteger(spec.version) || spec.version < 0) {
    throw new Error(`domain '${spec.name}' version must be a non-negative integer, got ${spec.version}`)
  }
  for (const version of spec.compatibleVersions ?? []) {
    if (!Number.isInteger(version) || version < 0 || version >= spec.version) {
      throw new Error(
        `domain '${spec.name}' compatibleVersions must be non-negative integers below ${spec.version}, got ${version}`,
      )
    }
  }
  // spec 来自宿主/持久化面（过线值）：类型镜像写的是合法联合，运行时却可能带来别的名字；局部放宽成 string 再校验。
  const layout: string | undefined = spec.layout
  if (layout !== undefined && layout !== 'single' && layout !== 'per-record') {
    throw new Error(`domain '${spec.name}' layout must be 'single' or 'per-record', got ${layout}`)
  }
  const invalidRecords: string | undefined = spec.invalidRecords
  if (invalidRecords !== undefined && invalidRecords !== 'backup-and-skip') {
    throw new Error(`domain '${spec.name}' invalidRecords must be 'backup-and-skip' when present`)
  }
  for (const table of Object.keys(spec.tables)) {
    if (!UNIT_NAME_RE.test(table))
      throw new Error(`domain '${spec.name}' table name '${table}' must match ${UNIT_NAME_RE}`)
  }
  return spec
}

/**
 * 记录校验器：**域要的那种 schema** 只有一个方法会被域调用——`open()` 里对每条已存记录 `tableSpec.valueSchema.parse(raw)`。
 * 必填那几格的清单**不在这里**，它住在 `src/server/services/trash/entry.ts` 紧贴 `TrashEntry` 接口（ADR-0003）——抄一份在这里，运行期校验就看不见接口的变更了。
 *
 * 官方配方里记录 schema 是 **zod**；`zod` 解析不到 ⇒ 这里按域要求的**那一个方法**写本地校验器。
 * 这是本插件唯一一处偏离官方配方的地方：换 zod 只需把这张对象换成 `z.object({...})`，`spec` 其余部分一字不动。
 * **本仓的契约面**只提供 `parse`；测试钉不住宿主换用 `safeParse` / `_def` 时仍成立——宿主换代先用真实 `storageDomain.open` 做一次冒烟。
 */
/** 一条行记录的字段校验（旧装机的单条文档与 chunk 文档里的每一行共用这一份）。 */
function parseTrashEntry(raw: unknown): TrashEntry {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TypeError('session trash entry record must be a plain object')
  }
  const obj = raw as Record<string, unknown>
  for (const [field, kind] of Object.entries(REQUIRED_ENTRY_FIELDS)) {
    const val = obj[field]
    if (typeof val !== kind) {
      throw new TypeError(`session trash entry record field "${field}" must be a ${kind}`)
    }
    if (kind === 'number' && !Number.isFinite(val)) {
      throw new TypeError(`session trash entry record field "${field}" must be a finite number`)
    }
  }
  if ('parentEntryId' in obj && obj.parentEntryId !== undefined && typeof obj.parentEntryId !== 'string') {
    throw new TypeError('session trash entry record field "parentEntryId" must be a string when present')
  }
  return raw as unknown as TrashEntry
}

/** 记录校验器同时认两种形状（ADR-0087）：chunk 文档 `{ entries }` 与单条行。
 *  `compatibleVersions: [1]` 让旧装机的单条文档照常读出来；两种形状**没有迁移步骤**，读时按形状折进清单。 */
const trashEntrySchema = {
  parse(raw: unknown): ManifestRecord {
    if (
      typeof raw === 'object' &&
      raw !== null &&
      !Array.isArray(raw) &&
      Array.isArray((raw as { entries?: unknown }).entries)
    ) {
      const entries = (raw as { entries: unknown[] }).entries.map(parseTrashEntry)
      return { entries }
    }
    return parseTrashEntry(raw)
  },
}

/**
 * 回收站清单的域声明。`layout: 'per-record'` + `invalidRecords: 'backup-and-skip'`：一条坏记录被域层移开并跳过（清单是可丢数据，不该让一份坏文档把整个域开不起来；
 * `single` 布局下没有 `backupRecord`）。同款选择：官方 `session_projcache` 域也是这一对（其 spec 的 JSDoc 明写理由）。
 */
const trashDomainSpec = defineDomain({
  name: TRASH_DOMAIN_NAME,
  // v2 = 两种形状（chunk + 单条行）；v1 的单条行仍被上面的 `parse` 接受，读时直接折进清单。
  version: 2,
  compatibleVersions: [1],
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: { entries: domainTable(trashEntrySchema) },
})

/** 域句柄的最小面（asar `dsh-storage-domain/lib/index.js` 的 `DomainImpl` / `KvTableImpl`）：`domain.table(name)` → 同步内存读 + put/delete，`domain.close()`。打开语义：
 *  **一个 domain 名在一个 facility 里只能开一次**，句柄归调用方所有、由调用方 `close()`。 */
interface DomainTableLike {
  entries(): IterableIterator<[string, ManifestRecord]>
  put(key: string, value: ManifestRecord): Promise<void>
  delete(key: string): Promise<boolean>
  /** 0.2.2 起宿主才有这一面（一次写槽的批量删）；更早的宿主只有逐条 `delete`。 */
  deleteMany?(keys: readonly string[]): Promise<unknown>
}
interface DomainLike {
  table(name: string): DomainTableLike
  close(): Promise<void>
}
interface StorageDomainCtxLike {
  storageDomain: { open(spec: unknown): Promise<DomainLike> }
  effect(execute: () => () => unknown, label?: string): unknown
}

/**
 * 清单的真实绑定：官方 storage domain → `ManifestPort`。域**懒开**且成功句柄只开一次（`apply` 是同步的，而 `open()` 是异步的），
 * 并挂一条 `ctx.effect` 清理：卸载时关掉句柄（句柄归调用方所有；不能 `void` 走掉——没关严会让下一份同名域撞 `already-open`）。
 * **失败不缓存**：`open()` 被拒是瞬态（域被别的持有者占着、装载竞态），缓存 rejected promise 等于"这个会话永远删不掉"——
 * 下一次读重新走 `open()`，成功才落下活句柄。
 */
export function createHostStorageManifest(ctx: Context): ManifestPort {
  const host = ctx as unknown as StorageDomainCtxLike
  let domain: DomainLike | undefined
  let opening: Promise<DomainLike> | undefined
  let disposed = false
  const isDisposed = (): boolean => disposed
  ctx.effect(
    () => async () => {
      disposed = true
      const pending = opening
      opening = undefined
      const active = domain
      domain = undefined
      // 开失败过就没有句柄要关：那条拒绝在这里就地咽掉，不让它从卸载路径上冒出来。
      const handle = (pending !== undefined ? await pending.catch(() => undefined) : undefined) ?? active
      await handle?.close()
    },
    'session-delete.manifest',
  )
  const table = async (): Promise<DomainTableLike> => {
    if (isDisposed()) throw new Error('session trash storage domain has been disposed')
    if (domain === undefined) {
      opening ??= host.storageDomain.open(trashDomainSpec)
      let opened: DomainLike
      try {
        opened = await opening
      } finally {
        opening = undefined
      }
      if (isDisposed()) {
        await opened.close().catch(() => undefined)
        throw new Error('session trash storage domain has been disposed')
      }
      domain = opened
    }
    return domain.table('entries')
  }
  const adapter: StorageDomainLike = {
    // 键要留出来：chunk 记录（`chunk-*`）与单条行（键=条目 id）靠键归属。
    readAll: async () => [...(await table()).entries()].map(([key, value]) => ({ key, value })),
    put: async (key, value) => {
      await (await table()).put(key, value)
    },
    // 0.2.2+ 走宿主的一次写槽批量删（一次 fsync）；更早的宿主没有 `deleteMany`，逐条 `delete`
    // 保住撤销 / 恢复 / 永久删除——单次摘除的删量很小，正确性优先于那几条 fsync。
    deleteMany: async (keys) => {
      if (keys.length === 0) return
      const handle = await table()
      if (typeof handle.deleteMany === 'function') {
        await handle.deleteMany(keys)
        return
      }
      for (const key of keys) await handle.delete(key)
    },
  }
  return createStorageManifest(adapter)
}
