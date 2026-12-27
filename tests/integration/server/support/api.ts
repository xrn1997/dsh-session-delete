/**
 * 集成用例的世界：真盘 fs 端口 + 最小宿主替身 + 内存 storage 域，请求从 exact Fetch 适配器进。
 *
 * 装配与 `src/server/index.ts` 的 `apply` 同序（配置 → 清单 → 端口 → 在场 → 动词依赖 → 分发器 →
 * 注册路由），差别只有两处：`$DSH_HOME` 是 `fs.mkdtemp` 出来的真目录，宿主端口是
 * `tests/support/fake-deps.ts` 的第二个 adapter（宿主是外部世界，只能替身）。`storageDomain`
 * 是宿主服务，用一份最小的内存域接上——清单的 chunk / 批写 / 对账逻辑因此仍是生产实现。
 */
import { expect } from 'vitest'
import { createFsPort, type FsPort } from '../../../../src/server/adapters/ports/fs-port.js'
import { DEFAULT_CONFIG, type SessionDeleteConfig } from '../../../../src/server/config.js'
import type { DeleteDeps } from '../../../../src/server/deps.js'
import { registerConnectionRoutes } from '../../../../src/server/routes/connection-route.js'
import { createDispatcher, type AgentDispatcher } from '../../../../src/server/routes/dispatch.js'
import { makeConnectionService } from '../../../support/connection.js'
import { createTrashLedger, type TrashLedger } from '../../../../src/server/services/trash/ledger.js'
import { completeInterruptedRestore } from '../../../../src/server/services/verbs/restore-session.js'
import {
  createStorageManifest,
  type ManifestPort,
  type ManifestRecord,
  type StorageDomainLike,
} from '../../../../src/server/services/trash/manifest.js'
import type { EmptyBatchResult } from '../../../../src/server/services/verbs/permanent-removal.js'
import type { TrashEntry } from '../../../../src/server/services/trash/entry.js'
import { createMemberPresence } from '../../../../src/server/services/verbs/member-move.js'
import {
  ATTACHMENT_SCOPE_HEADER,
  OFFICIAL_SESSION_DELETE_API_PREFIX,
  ROUTES,
  type ApplyAction,
} from '../../../../src/shared/routes.js'
import type {
  ApplyOutcome,
  AttachmentCleanupWire,
  TrashRowWire,
  TrashListWire,
  OrphanReportWire,
} from '../../../../src/shared/wire.js'
import {
  createFakeHost,
  unavailableAttachments,
  unavailableSearchScan,
  type FakeHost,
  type FakeHostOptions,
} from '../../../support/fake-deps.js'
import { makeHome, removeHome } from './world.js'

/** 请求入口：exact Fetch 适配器只认相对段名 + 已读好的 JSON 体。 */
export interface CallInit {
  readonly method?: 'GET' | 'POST' | undefined
  readonly body?: unknown
  readonly headers?: Record<string, string> | undefined
}

/** 线上信封（`src/shared/wire.ts`）：成功 `{ok:true,value}`，失败 `{ok:false,error}`。 */
export type ApiEnvelope =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

export interface ApiResponse {
  readonly status: number
  readonly body: ApiEnvelope
}

export interface IntegrationWorld {
  readonly home: string
  readonly fs: FsPort
  readonly host: FakeHost
  readonly domain: StorageDomainLike
  readonly manifest: ManifestPort
  readonly ledger: TrashLedger
  readonly deps: DeleteDeps
  readonly dispatch: AgentDispatcher
  /** 删除时刻的时钟：条目 id 由它算出；跨两次删除的用例显式 `advance`。 */
  readonly clock: { value: number; advance(ms: number): void }
  request(path: string, init?: CallInit): Promise<ApiResponse>
  listing(): Promise<TrashListWire>
  list(): Promise<TrashRowWire[]>
  orphans(): Promise<OrphanReportWire>
  cleanOrphans(report: OrphanReportWire): Promise<ApplyOutcome[]>
  apply(action: Exclude<ApplyAction, 'orphan-clean'>, ids: readonly string[]): Promise<ApplyOutcome[]>
  empty(): Promise<EmptyBatchResult>
  cleanup(): Promise<void>
}

export function purgeBody(rows: readonly TrashRowWire[], ids: readonly string[]) {
  const revisions = new Map(rows.map((row) => [row.id, row.purgeRevision]))
  return {
    action: 'purge',
    ids,
    purgeRevisions: ids.map((id) => {
      const revision = revisions.get(id)
      if (!revision) throw new Error(`缺少回收站条目的确认版本 ${id}`)
      return revision
    }),
  }
}

export interface WorldOptions {
  readonly fs?: FsPort
  readonly host?: FakeHostOptions | undefined
  readonly now?: number | undefined
  readonly config?: SessionDeleteConfig | undefined
  /** `/capabilities` 的真实工具注册状态回调；缺省按 config 兜底。 */
  readonly purgeSelectionAvailable?: (() => boolean) | undefined
}

/** 固定的删除时刻（条目 id 要可预期，测试不能拿 `Date.now()`）。 */
const FIXED_NOW = Date.UTC(2026, 0, 2, 3, 4, 5)

/** 最小内存 storage 域：宿主服务在这里只承担"按键存记录"这一件外部事实。 */
function createMemoryDomain(): StorageDomainLike {
  const records = new Map<string, ManifestRecord>()
  return {
    readAll: async () => [...records].map(([key, value]) => ({ key, value })),
    put: async (key, value) => {
      records.set(key, value)
    },
    deleteMany: async (keys) => {
      for (const key of keys) records.delete(key)
    },
  }
}

/** 起一个真盘世界；用完必须 `cleanup()`（临时目录与路由都收掉）。 */
export async function createWorld(over: WorldOptions = {}): Promise<IntegrationWorld> {
  const home = await makeHome()
  const fs = over.fs ?? createFsPort()
  const domain = createMemoryDomain()
  const manifest = createStorageManifest(domain)
  const host = createFakeHost(over.host ?? {})
  const presence = createMemberPresence(host)
  const ledger = createTrashLedger(manifest, fs, home, {
    recover: (entry) => completeInterruptedRestore(host, presence, entry),
    announce: (sessionIds) => presence.announceRestored(sessionIds),
  })
  const clock = {
    value: over.now ?? FIXED_NOW,
    advance(ms: number): void {
      clock.value += ms
    },
  }
  const deps: DeleteDeps = {
    fs,
    host,
    ledger,
    home,
    presence,
    config: over.config ?? DEFAULT_CONFIG,
    attachments: unavailableAttachments,
    now: () => clock.value,
    searchScan: unavailableSearchScan,
  }

  const { routes, service: connection } = makeConnectionService()
  const dispatch = createDispatcher(
    deps,
    over.purgeSelectionAvailable === undefined ? undefined : { purgeSelectionAvailable: over.purgeSelectionAvailable },
  )
  const dispose = registerConnectionRoutes(connection, dispatch)

  const request = async (path: string, init: CallInit = {}): Promise<ApiResponse> => {
    const fullPath = `${OFFICIAL_SESSION_DELETE_API_PREFIX}${path}`
    const route = routes.get(fullPath)
    if (route === undefined) throw new Error(`集成世界没有注册段：${fullPath}`)
    const payload = init.body === undefined ? undefined : JSON.stringify(init.body)
    const headers = init.headers ?? {
      [ATTACHMENT_SCOPE_HEADER]: 'images-files-cache',
      ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
    }
    const response = await route.fetch(
      new Request(`http://127.0.0.1${fullPath}`, {
        method: init.method ?? 'GET',
        headers,
        ...(payload === undefined ? {} : { body: payload }),
      }),
    )
    return { status: response.status, body: (await response.json()) as ApiEnvelope }
  }

  const listing = async () => okValue(await request(ROUTES.list.path)) as TrashListWire
  const list = async () => (await listing()).rows
  return {
    home,
    fs,
    domain,
    host,
    manifest,
    ledger,
    deps,
    dispatch,
    clock,
    request,
    listing,
    list,
    async orphans() {
      return okValue(await request(ROUTES.orphans.path)) as OrphanReportWire
    },
    async cleanOrphans({ roots, purgeRevisions }) {
      const body = { action: 'orphan-clean', ids: roots, purgeRevisions }
      return okValue(await request(ROUTES.apply.path, { method: 'POST', body })) as ApplyOutcome[]
    },
    async apply(action, ids) {
      const body = action === 'purge' ? purgeBody(await list(), ids) : { action, ids }
      return okValue(await request(ROUTES.apply.path, { method: 'POST', body })) as ApplyOutcome[]
    },
    async empty() {
      const { revision } = await listing()
      return okValue(await request(ROUTES.empty.path, { method: 'POST', body: { revision } })) as EmptyBatchResult
    },
    async cleanup() {
      await dispose()
      await removeHome(home)
    },
  }
}

/** 成功信封的值（`unknown`）：状态码不是 200 或信封是失败支都直接判红；类型由调用方按线上形状收窄。 */
export function okValue(response: ApiResponse): unknown {
  expect(response.status).toBe(200)
  if (!response.body.ok) {
    throw new Error(`期望成功信封，实际失败：${response.body.error.code} ${response.body.error.message}`)
  }
  return response.body.value
}

/** 失败信封：交回状态码、码与原文（断言留在用例里）。 */
export function failureOf(response: ApiResponse): { status: number; code: string; message: string } {
  expect(response.body.ok).toBe(false)
  if (response.body.ok) throw new Error('期望失败信封，实际成功')
  return { status: response.status, code: response.body.error.code, message: response.body.error.message }
}

/** `apply` 逐条回执里的清册行（`delete` / `restore` 的成功值）。 */
export function entryOutcomeOf(outcome: ApplyOutcome | undefined): TrashEntry {
  if (outcome === undefined || !outcome.ok) throw new Error('期望移入回收站 / 恢复的成功回执')
  const value = outcome.value
  if (value === null || typeof value !== 'object' || !('id' in value)) throw new Error('回执值不是清册行')
  return value as TrashEntry
}

/** `apply` 逐条回执里的彻底删除聚合读数（含逐组的附件读数）。 */
export function purgeOutcomeOf(outcome: ApplyOutcome | undefined): {
  removed: number
  freedBytes: number
  attachments?: AttachmentCleanupWire
} {
  if (outcome === undefined || !outcome.ok || typeof outcome.value !== 'object' || outcome.value === null) {
    throw new Error('期望彻底删除的成功聚合回执')
  }
  const value = outcome.value as { removed: number; freedBytes: number; attachments?: AttachmentCleanupWire }
  return {
    removed: value.removed,
    freedBytes: value.freedBytes,
    ...(value.attachments === undefined ? {} : { attachments: value.attachments }),
  }
}
