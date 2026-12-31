/**
 * Playwright 浏览器台架的内存假远端，供会话菜单、撤销提示和回收站面板共用。
 * 与 `tests/client/support/fake-remote.ts` 同一套落地面（成功 / 失败都是数据），但不依赖 vitest。
 */
import type { ArchiveDetailLike, SessionDeleteRemote, TrashDetailLike } from '../../src/client/api/remote.js'
import {
  createMemoryRemote,
  outcomeOf,
  remoteOk as ok,
  trashDetailOf,
  archiveDetailOf,
} from '../../tests/support/memory-remote.js'
import type { ArchiveRowWire, TrashEntryWire, TrashRowWire } from '../../src/shared/wire.js'

const PROJECT_DIR = 'D-demo-workspace'

const entryOf = (entryId: string, title: string): TrashEntryWire => ({
  id: entryId,
  sessionId: `session-${entryId}`,
  projectDir: PROJECT_DIR,
  workspaceId: 'ws-playwright',
  wasArchived: false,
  // 不同标签页中的初始条目必须属于同一代，只有新移入才改变范围。
  deletedAt: 1_730_000_000_000,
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
  purgeRevision: entryId.padEnd(43, '_'),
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
  return trashDetailOf(entryId, {
    ...(entryId === 'entry-a' ? { subagents, subagentsSizeBytes } : {}),
    cwd: '/work/project',
    createdAt,
    lastActivity: createdAt + 3_600_000,
    models: ['deepseek-v4'],
    turnCount: 1,
    userMessageCount: 1,
    assistantMessageCount: 1,
    toolCallCount: 1,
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
  })
}

const archiveDetail = (sessionId: string): ArchiveDetailLike =>
  archiveDetailOf(sessionId, {
    cwd: '/work/project',
    createdAt: Date.now() - 86_400_000,
    lastActivity: Date.now() - 3_600_000,
    turnCount: 1,
    userMessageCount: 1,
    assistantMessageCount: 1,
    blocks: [
      {
        kind: 'user',
        id: 'delivery',
        time: Date.now() - 3_610_000,
        text: '发布前还要检查哪些内容？',
        truncated: false,
        attachments: [],
      },
      {
        kind: 'assistant',
        id: 'checklist',
        time: Date.now() - 3_600_000,
        text: '先检查安装包能否加载，再验证移入回收站、恢复和撤销。最后核对移动端的会话列表与详情。',
        truncated: false,
        attachments: [],
      },
    ],
  })

const active = { ...rowOf('entry-active', '本周工作'), sessionId: 'active' }
let listed = true

/** 模拟宿主会话清单。彻底删除和恢复都会移走回收站行，只有恢复会让原行回来。 */
export function currentSession() {
  return listed ? active : null
}

// 两个已打开的标签页共享台架写入。收到通知的页面先更新假远端，面板依然要自己重读。
const changes = new BroadcastChannel('dsh-session-delete.e2e.trash')

const notePreview = { groupId: 'assistant', label: '开发助手', revision: 'b'.repeat(64), count: 1, bytes: 26 }
let notesOnly = false
let notePresent = true

const memory = createMemoryRemote({
  trash: [rowOf('entry-a', '会话甲'), rowOf('entry-b', '会话乙')],
  archive: [archiveRowOf('archive-a', '归档甲')],
  entries: subagents,
  listRevision: 'l'.repeat(43),
  detail: detailOf,
  archiveDetail,
  outcome: (action, id, state, ids) => {
    if (action === 'delete' && id === active.sessionId)
      return { id, action, ok: true, value: { ...active, undoRevision: id.padEnd(43, '_') } }
    const result = outcomeOf(action, id, state)
    if (
      result.ok &&
      result.action === 'purge' &&
      id === ids[0] &&
      ids.includes(active.id) &&
      ids.includes('entry-archive-a')
    )
      return { ...result, value: { ...result.value, segmentNotes: notePreview } }
    return result
  },
  onChange: (state, results) => {
    for (const result of results) {
      if (!result.ok) continue
      if (result.action === 'delete' && result.id === active.sessionId) listed = false
      if (result.action === 'restore' && result.id === active.id) listed = true
      if (result.action === 'purge' && result.value.segmentNotes) notesOnly = true
    }
    changes.postMessage({ trash: state.trash, archive: state.archive, listed })
  },
})

export function watchExternalTrash(reload: () => void): void {
  changes.onmessage = ({
    data,
  }: MessageEvent<{ trash: TrashRowWire[]; archive: ArchiveRowWire[]; listed: boolean }>) => {
    memory.state.trash = data.trash
    memory.state.archive = data.archive
    listed = data.listed
    reload()
  }
}

const base = memory.remote

export const fakeRemote: SessionDeleteRemote = {
  ...base,
  integrations: async () => {
    const trash = memory.state.trash
    const archive = memory.state.archive
    return ok({
      revision: '0'.repeat(64),
      sources: [
        {
          id: 'ds-bot',
          provider: 'ds-bot' as const,
          label: 'DS-Bot',
          installation: 'uninstalled' as const,
          status: 'ok' as const,
          groups: [
            {
              id: 'assistant',
              label: '开发助手',
              ...(notesOnly
                ? { blocked: 'empty' as const, ...(notePresent ? { segmentNotes: notePreview } : {}) }
                : {}),
              ...(trash.some((row) => row.id === 'entry-active') && trash.some((row) => row.id === 'entry-archive-a')
                ? { blocked: 'empty' as const, trashEntryIds: ['entry-active', 'entry-archive-a'] }
                : {}),
              members: [
                {
                  sessionId: 'active',
                  readKey: 'a'.repeat(64),
                  title: '本周工作',
                  role: 'current' as const,
                  ...(trash.some((row) => row.id === 'entry-active')
                    ? { location: 'trash' as const, entryId: 'entry-active', movable: false }
                    : notesOnly
                      ? { location: 'missing' as const, movable: false }
                      : { location: 'session' as const, movable: true }),
                  archived: false,
                },
                ...archive.map((row) => ({
                  sessionId: row.sessionId,
                  readKey: 'c'.repeat(64),
                  title: row.title,
                  role: 'history' as const,
                  location: 'session' as const,
                  archived: true,
                  movable: true,
                })),
                ...trash
                  .filter((row) => row.id === 'entry-archive-a')
                  .map((row) => ({
                    sessionId: row.sessionId,
                    entryId: row.id,
                    title: row.title,
                    role: 'history' as const,
                    location: 'trash' as const,
                    archived: true,
                    movable: false,
                  })),
                {
                  sessionId: 'first',
                  title: '早期需求记录',
                  ...(notePresent ? { hasSegmentNote: true as const } : {}),
                  role: 'history' as const,
                  location: 'missing' as const,
                  archived: false,
                  movable: false,
                },
              ],
            },
          ],
        },
        {
          id: 'im-qq-1',
          provider: 'dsh-im' as const,
          label: 'dsh-im · QQ #1',
          installation: 'installed' as const,
          status: 'ok' as const,
          groups: [
            {
              id: 'group',
              label: '项目群',
              blocked: 'reference' as const,
              members: [
                {
                  sessionId: 'qq-weekly',
                  readKey: 'b'.repeat(64),
                  title: '项目周报',
                  role: 'binding' as const,
                  location: 'session' as const,
                  archived: false,
                  movable: false,
                  reason: 'protected' as const,
                },
              ],
            },
          ],
        },
        {
          id: 'dsh-qingzhou',
          provider: 'dsh-qingzhou' as const,
          label: '轻舟',
          installation: 'unknown' as const,
          status: 'ok' as const,
          groups: [
            {
              id: 'archive',
              label: '团队归档',
              blocked: 'protected' as const,
              members: [
                {
                  sessionId: 'external-report',
                  readKey: 'd'.repeat(64),
                  title: '外部项目复盘',
                  role: 'external' as const,
                  location: 'external' as const,
                  archived: false,
                  movable: false,
                  reason: 'unavailable' as const,
                },
              ],
            },
          ],
        },
      ],
    })
  },
  integrationDetail: async (sessionId) => {
    const detail = archiveDetail(sessionId)
    const external = sessionId === 'external-report'
    const reply = external
      ? '历史版本已保存在项目归档中，后续可按周对照。'
      : sessionId === 'active'
        ? '先汇总本周的工作，再整理下周计划。'
        : undefined
    return ok({
      ...detail,
      source: external ? ('external' as const) : ('session' as const),
      blocks: detail.blocks.map((block) => (reply && block.kind === 'assistant' ? { ...block, text: reply } : block)),
    })
  },
  purgeSelection: async (code) =>
    code === 'K7M9-X2PF'
      ? ok({ total: 1, entries: memory.state.trash.filter((row) => row.id === 'entry-b') })
      : ok({ total: 0, entries: [] }),
  releasePreview: async (ids) =>
    ok({
      groups: memory.state.trash
        .filter((row) => ids.includes(row.id))
        .flatMap(({ id, groupBytes, purgeRevision }) =>
          purgeRevision === null ? [] : [{ id, bytes: groupBytes, purgeRevision }],
        ),
    }),
  cleanSegmentNotes: async (groupId, revision) => {
    if (!notesOnly || !notePresent || groupId !== notePreview.groupId || revision !== notePreview.revision)
      return ok({ removed: 0, freedBytes: 0 })
    notePresent = false
    return ok({ removed: 1, freedBytes: notePreview.bytes })
  },
  search: async ({ scope, query }) => {
    const source =
      scope === 'archive'
        ? memory.state.archive.map((row) => ({ rowId: row.sessionId, groupId: row.sessionId, title: row.title }))
        : memory.state.trash.map((row) => ({ rowId: row.id, groupId: row.id, title: row.title }))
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
}
