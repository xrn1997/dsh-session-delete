/**
 * 浏览器半的**第二个 adapter**：一份实现 `SessionDeleteRemote` 的内存假件。
 *
 * 生产 adapter 是 `src/client/api/remote.ts` 的同源 fetch；这里补齐测试那一个。用例与假件说**同一种语言**：
 * 每个方法直接交 `RemoteOutcome`（成功 {@link remoteOk} / 失败 {@link remoteFail}），与生产通道同一条
 * 契约——没有「裸值 + 抛出」的第二套口径，也没有假件自己的抬升 / 归一层（通道不抛，失败是数据）。
 * 用例只翻自己关心的那一格，不再各自拿对象字面量凑依赖、也不再用 `as never` 跨过 interface——
 * 打洞意味着这个 interface 没被验证。
 */
import { EMPTY_ORPHANS } from './fixtures.js'
import { vi } from 'vitest'
import {
  type ArchiveDetailLike,
  type FilterPreviewInput,
  type OneShotDeps,
  type RemoteOutcome,
  type SearchPageLike,
  type SessionDeleteRemote,
  type TrashDetailLike,
  type TrashEntryLike,
} from '../../../src/client/api/remote.js'
import type { ApplyOutcome, FilterPreviewWire, RemoteFailure, WriteProgressWire } from '../../../src/shared/wire.js'
import type { ApplyAction, ExportMode } from '../../../src/shared/routes.js'
import { outcomes } from './outcomes.js'
import type { Mocked } from '../../support/mocked.js'

/** 成功支：操作本来该给的值 → 通道的落地面。 */
export function listOk(rows: TrashEntryLike[], revision = 'l'.repeat(43)) {
  return remoteOk({ rows, revision: rows.some((row) => row.purgeRevision === null) ? null : revision })
}

export function remoteOk<T>(value: T): RemoteOutcome<T> {
  return { ok: true, value }
}

/** 失败支：一条生产 `RemoteFailure` → 通道的落地面。通道不抛，失败是数据——假件既不把它
 *  改写成异常，也不替调用方归一 `code` / `message`（那是 Node 半 `toRemoteFailure` 的活）。 */
export function remoteFail(failure: RemoteFailure): RemoteOutcome<never> {
  return { ok: false, failure }
}

/** 唯一的假件类型：每个方法一枚可断言的 `vi.fn`，交回 `Promise<RemoteOutcome<T>>`（与生产同形）。 */
export type FakeRemote = Mocked<SessionDeleteRemote>

/** 最安静的一份详情：只服务"面板能读出来"的缺省，具体用例自己覆盖字段。 */
const DETAIL_FIXTURE: TrashDetailLike = {
  entryId: 'fake',
  cwd: '',
  createdAt: 0,
  lastActivity: 0,
  logTitle: '',
  models: [],
  turnCount: 0,
  userMessageCount: 0,
  assistantMessageCount: 0,
  toolCallCount: 0,
  injectedCount: 0,
  blocks: [],
  olderCursor: null,
}

/** 归档详情的同款缺省（基座 + sessionId，没有清册身份格与子会话段）。 */
const ARCHIVE_DETAIL_FIXTURE: ArchiveDetailLike = {
  sessionId: 'fake',
  archived: true,
  cwd: '',
  createdAt: 0,
  lastActivity: 0,
  logTitle: '',
  models: [],
  turnCount: 0,
  userMessageCount: 0,
  assistantMessageCount: 0,
  toolCallCount: 0,
  injectedCount: 0,
  blocks: [],
  olderCursor: null,
}

/** 检索缺省：空元数据命中区、空正文页、已扫完（用例自己覆盖命中）。 */
const SEARCH_PAGE_FIXTURE: SearchPageLike = {
  titleHits: [],
  sessionIdHits: [],
  bodyHits: [],
  cursor: null,
  scanned: 0,
  total: 0,
  skipped: [],
}

/** 筛选预览缺省：零命中空列表。 */
const FILTER_PREVIEW_FIXTURE: FilterPreviewWire = {
  moveScope: { kind: 'selection', followers: [] },
  available: true,
  sessionIds: [],
  totalSessions: 0,
  totalBytes: 0,
  missingSizeCount: 0,
  archivedCount: 0,
  unownedCount: 0,
  subagentCount: 0,
  groups: [],
  preview: [],
}

/** 缺省实现：安静成功，每个方法都交通道的落地面；`applyOutcomes` 的逐条回执仍由 `outcomes.ts`
 *  组装（那一层是批量接口的判据，住回执自己的家），假件只把它包进成功信封。 */
const DEFAULTS: SessionDeleteRemote = {
  ping: async () => remoteOk('pong'),
  // 缺省「有能力」：既有用例都在补暖区里点按钮；要测隐藏就覆盖成 `{ warm: false }`。
  capabilities: async () => remoteOk({ warm: true }),
  integrations: async () => remoteOk({ revision: '0'.repeat(64), sources: [] }),
  cleanSegmentNotes: async () => remoteOk({ removed: 0, freedBytes: 0 }),
  integrationDetail: async (sessionId) =>
    remoteOk({ ...ARCHIVE_DETAIL_FIXTURE, sessionId, source: 'session' as const }),
  list: async () => listOk([]),
  purgeSelection: async () => remoteOk({ total: 0, entries: [] }),
  // 缺省测不到：确认框落「无法测量」；用例自己覆盖成具体字节。
  releasePreview: async () => remoteFail({ code: 'sessiondelete/io', message: '无法测量' }),
  scanOrphans: async () => remoteOk(EMPTY_ORPHANS),
  scanAttachmentOrphans: async () => remoteOk({ count: 0, totalBytes: 0, items: [] }),
  cleanAttachmentOrphans: async () => remoteOk({ removed: 0, freedBytes: 0, failed: 0 }),
  scanProjectionCacheOrphans: async () => remoteOk({ count: 0 }),
  cleanProjectionCacheOrphans: async () => remoteOk({ removed: 0, failed: 0 }),
  // 缺省按「条目不在清册」：用例要打开摘要外的孩子时自己覆盖成具体行。
  entry: async () => remoteFail({ code: 'sessiondelete/trash-empty', message: '回收站里没有这一条' }),
  detail: async () => remoteOk(DETAIL_FIXTURE),
  exportTrash: async (entryId) => remoteOk({ filename: `${entryId}.md`, markdown: '# Fake\n', truncated: false }),
  archiveList: async () => remoteOk({ available: true, rows: [], totalBytes: 0, missingSizeCount: 0 }),
  archiveDetail: async () => remoteOk(ARCHIVE_DETAIL_FIXTURE),
  exportArchive: async (sessionId) => remoteOk({ filename: `${sessionId}.md`, markdown: '# Fake\n', truncated: false }),
  filterPreview: async () => remoteOk(FILTER_PREVIEW_FIXTURE),
  // 缺省按旧宿主：没有补暖面 / 窗口补读不生效；用例自己覆盖成 available:true。
  rowTitles: async () => remoteOk({ available: false }),
  warmProjectionCache: async () => remoteOk({ available: false, reason: 'unsupported' }),
  applyOutcomes: async (action, ids) => remoteOk(outcomes(action, ids)),
  search: async () => remoteOk(SEARCH_PAGE_FIXTURE),
  searchPreview: async (input) =>
    remoteOk({
      groupId: input.rowId,
      rowId: input.rowId,
      hitIndex: 0,
      hitCount: 1,
      previousHitMessageIndex: null,
      nextHitMessageIndex: null,
      messages: [],
    }),
  emptyTrash: async () => remoteOk({ removed: 0, freedBytes: 0 }),
  progress: async () => remoteOk<WriteProgressWire>({ status: 'idle' }),
}

/** 只注入写入结果，进度默认空闲。 */
export function applyDeps(
  applyOutcomes: (action: ApplyAction, ids: readonly string[]) => Promise<RemoteOutcome<ApplyOutcome[]>>,
): OneShotDeps {
  return { applyOutcomes, progress: async () => remoteOk<WriteProgressWire>({ status: 'idle' }) }
}

/** 覆盖表与旧假件同形：每个方法一枚 `vi.fn`（参数与落地面类型与生产 interface 保持不变，用例不必
 *  改写法）。用例直接操纵它的 mock（`mockResolvedValueOnce` 等），再把结果交给组件——两边问的是
 *  同一份现场。 */
export function createFakeRemote(over: Partial<FakeRemote> = {}): FakeRemote {
  const defaults: FakeRemote = {
    ping: vi.fn(async () => DEFAULTS.ping()),
    capabilities: vi.fn(async () => DEFAULTS.capabilities()),
    integrations: vi.fn(async () => DEFAULTS.integrations()),
    cleanSegmentNotes: vi.fn(async (groupId: string, revision: string) =>
      DEFAULTS.cleanSegmentNotes(groupId, revision),
    ),
    integrationDetail: vi.fn(async (sessionId: string, readKey: string, before?: number, signal?: AbortSignal) =>
      DEFAULTS.integrationDetail(sessionId, readKey, before, signal),
    ),
    list: vi.fn(async () => DEFAULTS.list()),
    purgeSelection: vi.fn(async (code: string, signal?: AbortSignal) => DEFAULTS.purgeSelection(code, signal)),
    releasePreview: vi.fn(async (ids: readonly string[], signal?: AbortSignal) => DEFAULTS.releasePreview(ids, signal)),
    scanOrphans: vi.fn(async () => DEFAULTS.scanOrphans()),
    scanAttachmentOrphans: vi.fn(async () => DEFAULTS.scanAttachmentOrphans()),
    cleanAttachmentOrphans: vi.fn(async () => DEFAULTS.cleanAttachmentOrphans()),
    scanProjectionCacheOrphans: vi.fn(async () => DEFAULTS.scanProjectionCacheOrphans()),
    cleanProjectionCacheOrphans: vi.fn(async () => DEFAULTS.cleanProjectionCacheOrphans()),
    entry: vi.fn(async (entryId: string, signal?: AbortSignal) => DEFAULTS.entry(entryId, signal)),
    detail: vi.fn(async (entryId: string, before?: number) => DEFAULTS.detail(entryId, before)),
    exportTrash: vi.fn(async (entryId: string, mode?: ExportMode, signal?: AbortSignal) =>
      DEFAULTS.exportTrash(entryId, mode, signal),
    ),
    archiveList: vi.fn(async () => DEFAULTS.archiveList()),
    archiveDetail: vi.fn(async (sessionId: string, before?: number, rootSessionId?: string) =>
      DEFAULTS.archiveDetail(sessionId, before, rootSessionId),
    ),
    exportArchive: vi.fn(async (sessionId: string, mode?: ExportMode, rootSessionId?: string, signal?: AbortSignal) =>
      DEFAULTS.exportArchive(sessionId, mode, rootSessionId, signal),
    ),
    filterPreview: vi.fn(async (input: FilterPreviewInput) => DEFAULTS.filterPreview(input)),
    rowTitles: vi.fn(async (ids: readonly string[]) => DEFAULTS.rowTitles(ids)),
    warmProjectionCache: vi.fn(async (cursor?: string) => DEFAULTS.warmProjectionCache(cursor)),
    applyOutcomes: vi.fn(async (action: ApplyAction, ids: readonly string[]) => DEFAULTS.applyOutcomes(action, ids)),
    search: vi.fn(async (input: Parameters<SessionDeleteRemote['search']>[0]) => DEFAULTS.search(input)),
    searchPreview: vi.fn(async (input: Parameters<SessionDeleteRemote['searchPreview']>[0]) =>
      DEFAULTS.searchPreview(input),
    ),
    emptyTrash: vi.fn(async (revision: string) => DEFAULTS.emptyTrash(revision)),
    progress: vi.fn(async () => DEFAULTS.progress()),
  }
  return { ...defaults, ...over }
}
