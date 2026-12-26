/**
 * 回收站清单的**宿主 storage domain 绑定**（从 `manifest.ts` 拆出）：官方 storage domain → `ManifestPort` 的薄适配
 * 与域声明 / 记录校验；纯分块存储状态机住 `manifest.ts`，本文件只做宿主侧接线。
 */
import type { Context } from '@deepseek-ai/cordis'
import { REQUIRED_ENTRY_FIELDS, type TrashEntry } from './entry.js'
import { createStorageManifest, type ManifestPort, type ManifestRecord, type StorageDomainLike } from './manifest.js'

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
 * 线上值改用 zod 后，存储域仍只实现 `parse`，避免再维护一份清册字段表（ADR-0042、ADR-0101）。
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
  deleteMany(keys: readonly string[]): Promise<unknown>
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
      const pending = (opening ??= host.storageDomain.open(trashDomainSpec))
      let opened: DomainLike
      try {
        opened = await pending
      } finally {
        if (opening === pending) opening = undefined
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
    deleteMany: async (keys) => {
      if (keys.length > 0) await (await table()).deleteMany(keys)
    },
  }
  return createStorageManifest(adapter)
}
