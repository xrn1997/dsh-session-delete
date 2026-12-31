/**
 * 浏览器半测试与 E2E 共用的**有状态内存 SessionDeleteRemote**（零 vitest 依赖、浏览器安全）：
 * 回收站 / 归档在内存里随写动作变化，默认实现全部走同一条 `RemoteOutcome` 落地面。
 * 详情与回执夹具也从这里出，各测试文件不再各自抄一份字段表。
 */
import type {
  ArchiveDetailLike,
  SearchPageLike,
  SessionDeleteRemote,
  TrashDetailLike,
} from '../../src/client/api/remote.js'
import type { ApplyAction } from '../../src/shared/routes.js'
import type {
  ApplyOutcome,
  ArchiveRowWire,
  AttachmentCleanupWire,
  FilterPreviewWire,
  IntegrationsWire,
  OrphanReportWire,
  ProjectionCacheCleanupWire,
  ProjectionCacheOrphanReportWire,
  ProjectionWarmWire,
  PurgeSelectionWire,
  RemoteFailure,
  RowTitlesWire,
  SegmentNoteCleanupWire,
  TrashEntryWire,
  TrashRowWire,
  WriteProgressWire,
} from '../../src/shared/wire.js'

export function remoteOk<T>(value: T): { ok: true; value: T } {
  return { ok: true, value }
}

export function remoteFail(failure: RemoteFailure): { ok: false; failure: RemoteFailure } {
  return { ok: false, failure }
}

/** 最安静的回收站详情：只服务“面板能读出来”的缺省；用例按字段覆盖。 */
export function trashDetailOf(entryId: string, over: Partial<TrashDetailLike> = {}): TrashDetailLike {
  return {
    entryId,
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
    ...over,
  }
}

/** 最安静的归档详情：基座 + sessionId，没有清册身份格与子会话段。 */
export function archiveDetailOf(sessionId: string, over: Partial<ArchiveDetailLike> = {}): ArchiveDetailLike {
  return {
    sessionId,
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
    ...over,
  }
}

const EMPTY_FILTER_PREVIEW: FilterPreviewWire = {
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

const EMPTY_SEARCH_PAGE: SearchPageLike = {
  titleHits: [],
  sessionIdHits: [],
  bodyHits: [],
  cursor: null,
  scanned: 0,
  total: 0,
  skipped: [],
}

const EMPTY_ORPHANS: OrphanReportWire = {
  roots: [],
  purgeRevisions: [],
  totalSessions: 0,
  totalBytes: 0,
  missingParents: 0,
  groups: [],
}

const ZERO_CLEANUP: AttachmentCleanupWire = { removed: 0, freedBytes: 0, failed: 0 }

/** 一条回收站回执行：`id` 是条目 id，`sessionId` 默认取 `session-<条目 id>`。 */
function entryRow(id: string, over: Partial<TrashEntryWire> = {}): TrashEntryWire {
  return {
    id,
    sessionId: `session-${id}`,
    projectDir: '--p--',
    workspaceId: 'ws',
    wasArchived: false,
    deletedAt: 1,
    title: id,
    sizeBytes: 0,
    ...over,
  }
}

/** 回执的默认成功值：`delete` / `restore` 交回真实行（`null` 只是幂等空值，单条恢复的 `null` 是协议错）。 */
export function outcomeOf(action: ApplyAction, id: string, state?: MemoryRemoteState): ApplyOutcome {
  const row = state?.trash.find((entry) => entry.id === id)
  switch (action) {
    case 'restore':
      return { id, action, ok: true, value: row ?? entryRow(id) }
    case 'delete': {
      const archived = state?.archive.find((entry) => entry.sessionId === id)
      const entry = entryRow('entry-' + id, {
        sessionId: id,
        wasArchived: !!archived,
        ...(archived && { title: archived.title, projectDir: archived.projectDir, sizeBytes: archived.sizeBytes ?? 0 }),
      })
      return { id, action, ok: true, value: { ...entry, undoRevision: revisionOf(entry.id) } }
    }
    case 'purge':
      return { id, action, ok: true, value: { removed: 1, freedBytes: row?.groupBytes ?? 0 } }
    case 'orphan-clean':
      return { id, action, ok: true, value: { removed: 0, freedBytes: 0 } }
    case 'unarchive':
      return { id, action, ok: true, value: 1 }
    case 'count':
      return { id, action, ok: true, value: 0 }
  }
}

function revisionOf(id: string): string {
  return id
    .replace(/[^a-zA-Z0-9_-]/gu, '_')
    .padEnd(43, '_')
    .slice(0, 43)
}

export interface MemoryRemoteState {
  listRevision: string | undefined
  trash: TrashRowWire[]
  archive: ArchiveRowWire[]
  /** 清册之外的条目（如摘要外的子会话行）：`entry` 也按 id 查它。 */
  entries: TrashEntryWire[]
}

export interface MemoryRemoteOptions {
  readonly trash?: readonly TrashRowWire[]
  readonly archive?: readonly ArchiveRowWire[]
  readonly entries?: readonly TrashEntryWire[]
  readonly listRevision?: string
  /** 可暂停写入以验证进度、取消与并发交互。 */
  readonly writeReady?: Promise<void>
  readonly detail?: (entryId: string, before?: number) => TrashDetailLike
  readonly archiveDetail?: (sessionId: string, before?: number) => ArchiveDetailLike
  readonly search?: (input: { scope: 'trash' | 'archive'; query: string }) => SearchPageLike
  /** 自定义单条回执；缺省按动作给真实行 / 中性读数。 */
  readonly outcome?: (action: ApplyAction, id: string, state: MemoryRemoteState, ids: readonly string[]) => ApplyOutcome
  /** 写后广播给其他标签页，清空时没有逐条回执。 */
  readonly onChange?: (state: MemoryRemoteState, results: readonly ApplyOutcome[]) => void
  readonly integrations?: IntegrationsWire
}

export interface MemoryRemote {
  readonly remote: SessionDeleteRemote
  readonly state: MemoryRemoteState
}

/** 一套内存适配器：每个调用方拿到独立状态；E2E 与单测/集成读同一份实现。 */
export function createMemoryRemote(options: MemoryRemoteOptions = {}): MemoryRemote {
  const state: MemoryRemoteState = {
    listRevision: options.listRevision,
    trash: [...(options.trash ?? [])],
    archive: [...(options.archive ?? [])],
    entries: [...(options.entries ?? [])],
  }
  const archivedRows = new Map(state.archive.map((row) => [row.sessionId, row]))
  const detail = options.detail ?? ((entryId) => trashDetailOf(entryId))
  const archiveDetail = options.archiveDetail ?? ((sessionId) => archiveDetailOf(sessionId))
  const search = options.search ?? (() => EMPTY_SEARCH_PAGE)
  const outcome = options.outcome ?? outcomeOf

  function apply(results: ApplyOutcome[]) {
    const removed = new Set<string>()
    const hidden = new Set<string>()
    const added: TrashRowWire[] = []
    const restored: ArchiveRowWire[] = []
    for (const result of results) {
      if (!result.ok) continue
      if (result.action === 'restore' || result.action === 'purge') removed.add(result.id)
      if (result.action === 'restore' && result.value?.wasArchived) {
        const row = archivedRows.get(result.value.sessionId)
        if (row) restored.push(row)
      }
      if (result.action === 'unarchive') hidden.add(result.id)
      if (result.action === 'delete' && result.value) {
        const entry = result.value
        hidden.add(entry.sessionId)
        added.push({ ...entry, groupBytes: entry.sizeBytes, purgeRevision: revisionOf(entry.id) })
      }
    }
    if (!removed.size && !hidden.size && !added.length) return
    state.trash = state.trash.filter((row) => !removed.has(row.id)).concat(added)
    state.archive = state.archive.filter((row) => !hidden.has(row.sessionId)).concat(restored)
    options.onChange?.(state, results)
  }

  const remote: SessionDeleteRemote = {
    ping: async () => remoteOk('pong'),
    capabilities: async () => remoteOk({ warm: true }),
    integrations: async () => remoteOk(options.integrations ?? { revision: '0'.repeat(64), sources: [] }),
    cleanSegmentNotes: async (): Promise<{ ok: true; value: SegmentNoteCleanupWire }> =>
      remoteOk({ removed: 0, freedBytes: 0 }),
    integrationDetail: async (sessionId) => remoteOk({ ...archiveDetailOf(sessionId), source: 'session' as const }),
    list: async () =>
      remoteOk({
        rows: state.trash,
        revision: state.listRevision ?? (state.trash.some((row) => row.purgeRevision === null) ? null : 'l'.repeat(43)),
      }),
    purgeSelection: async (): Promise<{ ok: true; value: PurgeSelectionWire }> => remoteOk({ total: 0, entries: [] }),
    releasePreview: async (): Promise<{ ok: false; failure: RemoteFailure }> =>
      remoteFail({ code: 'sessiondelete/io', message: '无法测量' }),
    scanOrphans: async () => remoteOk(EMPTY_ORPHANS),
    scanAttachmentOrphans: async () => remoteOk({ count: 0, totalBytes: 0, items: [] }),
    cleanAttachmentOrphans: async () => remoteOk(ZERO_CLEANUP),
    scanProjectionCacheOrphans: async (): Promise<{ ok: true; value: ProjectionCacheOrphanReportWire }> =>
      remoteOk({ count: 0 }),
    cleanProjectionCacheOrphans: async (): Promise<{ ok: true; value: ProjectionCacheCleanupWire }> =>
      remoteOk({ removed: 0, failed: 0 }),
    entry: async (entryId) => {
      const row = [...state.trash, ...state.entries].find((item) => item.id === entryId)
      return row === undefined
        ? remoteFail({ code: 'sessiondelete/trash-empty', message: '回收站里没有这一条' })
        : remoteOk(row)
    },
    detail: async (entryId, before) => remoteOk(detail(entryId, before)),
    exportTrash: async (entryId, mode = 'dialogue') =>
      remoteOk({
        filename: `${entryId}.md`,
        markdown: `# ${entryId}\n\n- **Export Mode**: ${mode}\n`,
        truncated: false,
      }),
    archiveList: async () =>
      remoteOk({
        available: true,
        rows: state.archive,
        totalBytes: state.archive.reduce((sum, row) => sum + (row.sizeBytes ?? 0), 0),
        missingSizeCount: 0,
      }),
    archiveDetail: async (sessionId, before) => remoteOk(archiveDetail(sessionId, before)),
    exportArchive: async (sessionId, mode = 'dialogue') =>
      remoteOk({
        filename: `${sessionId}.md`,
        markdown: `# ${sessionId}\n\n- **Export Mode**: ${mode}\n`,
        truncated: false,
      }),
    filterPreview: async () => remoteOk(EMPTY_FILTER_PREVIEW),
    rowTitles: async (): Promise<{ ok: true; value: RowTitlesWire }> => remoteOk({ available: false }),
    warmProjectionCache: async (): Promise<{ ok: true; value: ProjectionWarmWire }> =>
      remoteOk({ available: true, filled: 0, failed: 0 }),
    applyOutcomes: async (action, ids) => {
      if (options.writeReady) await options.writeReady
      const results = ids.map((id) => outcome(action, id, state, ids))
      apply(results)
      return remoteOk(results)
    },
    search: async (input) => remoteOk(search(input)),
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
    emptyTrash: async (): Promise<{
      ok: true
      value: { removed: number; freedBytes: number; attachments: AttachmentCleanupWire }
    }> => {
      if (options.writeReady) await options.writeReady
      const removed = state.trash.length
      state.trash = []
      const value = { removed, freedBytes: removed * 2048, attachments: ZERO_CLEANUP }
      options.onChange?.(state, [])
      return remoteOk(value)
    },
    progress: async (): Promise<{ ok: true; value: WriteProgressWire }> => remoteOk({ status: 'idle' }),
  }
  return { remote, state }
}
