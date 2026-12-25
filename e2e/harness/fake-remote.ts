/**
 * Playwright 浏览器台架的内存假远端：只实现 `TrashPanel` 用到的那一窄面。
 * 与 `tests/client/support/fake-remote.ts` 同一套落地面（成功 / 失败都是数据），但不依赖 vitest。
 */
import type { ArchiveDetailLike, SessionDeleteRemote, TrashDetailLike } from '../../src/client/api/remote.js'
import type { ApplyAction } from '../../src/shared/routes.js'
import type {
  ApplyOutcome,
  ArchiveRowWire,
  AttachmentCleanupWire,
  TrashEntryWire,
  TrashRowWire,
} from '../../src/shared/wire.js'

const PROJECT_DIR = 'D-demo-workspace'

const entryOf = (entryId: string, title: string): TrashEntryWire => ({
  id: entryId,
  sessionId: `session-${entryId}`,
  projectDir: PROJECT_DIR,
  workspaceId: 'ws-playwright',
  wasArchived: false,
  deletedAt: Date.now() - 60_000,
  title,
  sizeBytes: 2048,
})

const subagents = [
  { ...entryOf('child-a', '检查标题回退规则'), parentEntryId: 'entry-a' },
  { ...entryOf('child-b', '核对列表和详情的数据来源'), parentEntryId: 'entry-a' },
]
const subagentsSizeBytes = subagents.reduce((sum, row) => sum + row.sizeBytes, 0)

const rowOf = (entryId: string, title: string): TrashRowWire => ({
  ...entryOf(entryId, title),
  ...(entryId === 'entry-a'
    ? { subagentCount: subagents.length, groupBytes: 2048 + subagentsSizeBytes }
    : { groupBytes: 2048 }),
})

const archiveRowOf = (sessionId: string, title: string): ArchiveRowWire => ({
  sessionId,
  projectDir: PROJECT_DIR,
  title,
  updatedAt: Date.now() - 120_000,
  updatedAtSource: 'prompt',
  sizeBytes: 4096,
  subagent: false,
})

const detailOf = (entryId: string, before?: number): TrashDetailLike => {
  const createdAt = Date.now() - 86_400_000
  return {
    entryId,
    ...(entryId === 'entry-a' ? { subagents, subagentsSizeBytes } : {}),
    cwd: '/work/project',
    createdAt,
    lastActivity: createdAt + 3_600_000,
    logTitle: '',
    models: ['deepseek-v4'],
    turnCount: 1,
    userMessageCount: 1,
    assistantMessageCount: 1,
    toolCallCount: 1,
    injectedCount: 0,
    // 翻页台架：`before=0` 取更早一页（只有 `prompt-2` 那句），首读那一页带提问索引与更早游标。
    ...(before === 0
      ? {
          blocks: [
            {
              kind: 'user' as const,
              id: 'prompt-2',
              time: createdAt + 500,
              text: '详情页和列表用的是同一份投影吗',
              truncated: false,
              attachments: [],
            },
          ],
          olderCursor: null,
        }
      : {
          prompts: [
            { id: 'block-user', at: createdAt + 1_000, preview: '帮我看一下这个会话，为什么清单里一直没有标题？' },
            { id: 'prompt-2', at: createdAt + 2_000, preview: '详情页和列表用的是同一份投影吗' },
            { id: 'prompt-3', at: createdAt + 3_000, preview: '这个会话是从别的机器搬过来的，附件还能不能打开' },
          ],
          olderCursor: 0,
          blocks: [
            {
              kind: 'user',
              id: 'block-user',
              time: createdAt + 1_000,
              text: '帮我看一下这个会话，为什么清单里一直没有标题？',
              truncated: false,
              attachments: [],
            },
            {
              kind: 'reasoning',
              id: 'step-reasoning',
              time: createdAt + 1_200,
              text: '先对照会话列表和详情页的标题来源。',
              truncated: false,
              attachments: [],
            },
            {
              kind: 'tool',
              id: 'step-lookup',
              callId: 'lookup',
              name: 'read_projection',
              time: createdAt + 1_500,
              status: 'ok',
              args: JSON.stringify({ sessionId: 'session-entry-a' }),
              result: '当前代次没有缓存记录。',
              argsTruncated: false,
              resultTruncated: false,
              attachments: [],
            },
            {
              kind: 'assistant',
              id: 'block-assistant',
              time: createdAt + 2_000,
              text: '这是一条冷会话：宿主投影缓存里还没有当前代的记录。到「维护 → 投影缓存」手动补暖后，标题就会回填。\n\n```ts\nconst answer = 42\n```',
              truncated: false,
              attachments: [],
            },
          ],
        }),
  }
}

const archiveDetailOf = (sessionId: string): ArchiveDetailLike => ({
  sessionId,
  archived: true,
  cwd: '/work/project',
  createdAt: Date.now() - 86_400_000,
  lastActivity: Date.now() - 3_600_000,
  logTitle: '',
  models: [],
  turnCount: 0,
  userMessageCount: 0,
  assistantMessageCount: 0,
  toolCallCount: 0,
  injectedCount: 0,
  blocks: [],
  olderCursor: null,
})

const zeroCleanup: AttachmentCleanupWire = { removed: 0, freedBytes: 0, failed: 0 }

let trash: TrashRowWire[] = [rowOf('entry-a', '会话甲'), rowOf('entry-b', '会话乙')]
let archive: ArchiveRowWire[] = [archiveRowOf('archive-a', '归档甲')]

const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value })

function applyOutcome(action: ApplyAction, id: string): ApplyOutcome {
  if (action === 'restore') return { id, action, ok: true, value: entryOf(id, `会话 ${id}`) }
  if (action === 'purge') return { id, action, ok: true, value: { removed: 1, freedBytes: 2048 } }
  if (action === 'unarchive') return { id, action, ok: true, value: 1 }
  if (action === 'delete') return { id, action, ok: true, value: entryOf(`entry-${id}`, `会话 ${id}`) }
  if (action === 'orphan-clean') return { id, action, ok: true, value: { removed: 0, freedBytes: 0 } }
  return { id, action, ok: true, value: 0 }
}

export const fakeRemote: SessionDeleteRemote = {
  ping: async () => ok('pong'),
  capabilities: async () => ok({ warm: true }),
  list: async () => ok(trash),
  purgeSelection: async (code) =>
    code === 'K7M9-X2PF'
      ? ok({ total: 1, entries: trash.filter((row) => row.id === 'entry-b') })
      : ok({ total: 0, entries: [] }),
  releasePreview: async (ids) =>
    ok({ groups: ids.map((id) => ({ id, bytes: trash.find((row) => row.id === id)?.groupBytes ?? 2048 })) }),
  scanOrphans: async () => ok({ roots: [], totalSessions: 0, totalBytes: 0, missingParents: 0, groups: [] }),
  scanAttachmentOrphans: async () => ok({ count: 0, totalBytes: 0, items: [] }),
  cleanAttachmentOrphans: async () => ok(zeroCleanup),
  scanProjectionCacheOrphans: async () => ok({ count: 0 }),
  cleanProjectionCacheOrphans: async () => ok({ removed: 0, failed: 0 }),
  entry: async (entryId) => {
    const row = [...trash, ...subagents].find((item) => item.id === entryId)
    return row === undefined
      ? { ok: false, failure: { code: 'sessiondelete/trash-empty', message: '回收站里没有这一条' } }
      : ok(row)
  },
  detail: async (entryId, before) => ok(detailOf(entryId, before)),
  exportTrash: async (entryId, mode = 'dialogue') =>
    ok({ filename: `${entryId}.md`, markdown: `# ${entryId}\n\n- **Export Mode**: ${mode}\n`, truncated: false }),
  archiveList: async () =>
    ok({
      available: true,
      rows: archive,
      totalBytes: archive.reduce((sum, row) => sum + (row.sizeBytes ?? 0), 0),
      missingSizeCount: 0,
    }),
  archiveDetail: async (sessionId) => ok(archiveDetailOf(sessionId)),
  exportArchive: async (sessionId, mode = 'dialogue') =>
    ok({ filename: `${sessionId}.md`, markdown: `# ${sessionId}\n\n- **Export Mode**: ${mode}\n`, truncated: false }),
  filterPreview: async () =>
    ok({
      available: true,
      sessionIds: [],
      totalSessions: 0,
      totalBytes: 0,
      missingSizeCount: 0,
      archivedCount: 0,
      unownedCount: 0,
      moveScope: { kind: 'selection', followers: [] },
      subagentCount: 0,
      groups: [],
      preview: [],
    }),
  rowTitles: async () => ok({ available: false }),
  warmProjectionCache: async () => ok({ available: true, filled: 0, failed: 0 }),
  search: async ({ scope, query }) => {
    const source =
      scope === 'archive'
        ? archive.map((row) => ({ rowId: row.sessionId, groupId: row.sessionId, title: row.title }))
        : trash.map((row) => ({ rowId: row.id, groupId: row.id, title: row.title }))
    const titleHits = source.flatMap(({ rowId, groupId, title }) => {
      const at = title.indexOf(query)
      if (query === '' || at < 0) return []
      return [
        {
          rowId,
          groupId,
          kind: 'title' as const,
          snippet: title,
          ranges: [[at, at + query.length]] as const,
          isChild: false,
        },
      ]
    })
    return ok({
      titleHits,
      sessionIdHits: [],
      bodyHits: [],
      cursor: null,
      scanned: source.length,
      total: source.length,
      skipped: [],
    })
  },
  searchPreview: async () => ({
    ok: false,
    failure: { code: 'sessiondelete/io', message: '台架不提供检索预览' },
  }),
  applyOutcomes: async (action, ids) => {
    if (action === 'restore' || action === 'purge') {
      trash = trash.filter((row) => !ids.includes(row.id))
    }
    if (action === 'unarchive') {
      archive = archive.filter((row) => !ids.includes(row.sessionId))
    }
    return ok(ids.map((id) => applyOutcome(action, id)))
  },
  emptyTrash: async () => {
    const removed = trash.length
    trash = []
    return ok({ removed, freedBytes: removed * 2048, attachments: zeroCleanup })
  },
  progress: async () => ok({ status: 'idle' }),
}
