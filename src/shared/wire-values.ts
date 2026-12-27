/**
 * 线上值形状与类型（回收站 / 归档 / 检索 / 维护卡）的**同源声明**。
 *
 * 每个 zod schema 与它派生的 `*Wire` 类型紧邻声明，`z.infer` 出类型、`safeParse` 出判形——两半只认这一份。
 * 带跨分支排除的联合（`/row-titles`、`/projection-warm`、`/filter-preview`）及其手写判形同住 `wire-guards.ts`。
 */
import { z } from 'zod'
import { SEGMENT_NOTES_SCHEMA, TRASH_ENTRY_SCHEMA } from './apply-values.js'
import { FILTER_MOVE_GUARD, INTEGRATION_READ_KEY, PURGE_REVISION } from './routes.js'
import { FILTER_DELETE_CHUNK_SIZE } from './apply-actions.js'
import { INTEGRATION_DISPLAY, INTEGRATION_PROVIDERS } from './integration-catalog.js'

const FINITE = z.number()

/** 检索词上限（按**码点**）：请求面与检索框共用这一格，粘贴长文在输入框就收住，不把服务端 400 当提示。 */
export const SEARCH_QUERY_MAX = 100

/** 一段 `/row-titles` 最多问多少行：服务端上限，也是客户端一块的大小（超限回 400，不静默截断）。 */
export const ROW_TITLES_MAX_IDS = 200

/** 线上只读值的深层只读包装：类型从 zod 推导，保留既有调用面的 readonly 语义。 */
export type ReadonlyDeep<T> = T extends readonly [infer A, infer B]
  ? readonly [ReadonlyDeep<A>, ReadonlyDeep<B>]
  : T extends readonly (infer U)[]
    ? readonly ReadonlyDeep<U>[]
    : T extends object
      ? { readonly [K in keyof T]: ReadonlyDeep<T[K]> }
      : T

/** 可勾选时按实际闭包给出带走每个后代的命中项。截断时只能全选，先按已选祖先折叠重复后代再分块。 */
export const FILTER_MOVE_SCOPE = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('selection'),
    followers: z.array(
      z.object({
        sessionId: z.string(),
        owned: z.boolean(),
        via: z.array(z.string()).min(1),
      }),
    ),
  }),
  z.object({
    kind: z.literal('all'),
    total: z.number().int().nonnegative(),
    owned: z.number().int().nonnegative(),
    chunks: z
      .array(
        z.object({
          ids: z.array(z.string()).min(1).max(FILTER_DELETE_CHUNK_SIZE),
          guard: FILTER_MOVE_GUARD,
        }),
      )
      .min(1),
  }),
])
export type FilterMoveScopeWire = z.infer<typeof FILTER_MOVE_SCOPE>

/** `/list` 的一行：清册身份（`TRASH_ENTRY_SCHEMA` 那份字段表）+ 现算现给的只读数。
 *  只读数不落清册：它们随盘上状态随时变，「缺席」与「是 0」是两件事。 */
export const TRASH_ROW_VALUE = TRASH_ENTRY_SCHEMA.extend({
  /** null 表示本组目录暂时无法核实，不得授权永久删除。 */
  purgeRevision: PURGE_REVISION.nullable(),
  /** 清册快照组合计（父 + 在册孩子）；**不是**盘上实测，也不是「可释放」。 */
  groupBytes: FINITE,
  subagentCount: FINITE.optional(),
  strandedSubagents: FINITE.optional(),
  workspaceMissing: z.boolean().optional(),
  projectRank: FINITE.optional(),
})
export type TrashRowWire = z.infer<typeof TRASH_ROW_VALUE>

/** 全表版本用于清空。任一组未能核实都不能清空。 */
export const TRASH_LIST_VALUE = z.object({ rows: z.array(TRASH_ROW_VALUE), revision: PURGE_REVISION.nullable() })
export type TrashListWire = z.infer<typeof TRASH_LIST_VALUE>

/** 只返回通过复核的组根。total 是原始组数，0 表示清单码不可用。 */
export const PURGE_SELECTION_VALUE = z.object({
  total: z.int().nonnegative(),
  entries: z.array(TRASH_ENTRY_SCHEMA.pick({ id: true, deletedAt: true })),
})
export type PurgeSelectionWire = z.infer<typeof PURGE_SELECTION_VALUE>

/** 释放量和确认版本来自同一次测量，缺席的组不返回。 */
export const RELEASE_PREVIEW_VALUE = z.object({
  groups: z.array(z.object({ id: z.string(), bytes: FINITE, purgeRevision: PURGE_REVISION })),
})
export type ReleasePreviewWire = z.infer<typeof RELEASE_PREVIEW_VALUE>

/** 归档清单的一行；大小与时间口径和回收站行不是一个数（ADR-0060 决定第 3 条）。 */
export const ARCHIVE_ROW_VALUE = z.object({
  sessionId: z.string(),
  projectDir: z.string(),
  title: z.string(),
  label: z.string().optional(),
  updatedAt: FINITE.optional(),
  updatedAtSource: z.union([z.literal('prompt'), z.literal('created')]).optional(),
  sizeBytes: FINITE.optional(),
  subagent: z.boolean(),
  projectRank: FINITE.optional(),
  cold: z.literal(true).optional(),
})
export type ArchiveRowWire = z.infer<typeof ARCHIVE_ROW_VALUE>

/** 归档清单：语料不可见是显式成功值（不是空列表），`totalBytes` 只加已知大小。 */
export const ARCHIVE_LIST_VALUE = z.union([
  z.object({
    available: z.literal(true),
    rows: z.array(ARCHIVE_ROW_VALUE),
    totalBytes: FINITE,
    missingSizeCount: FINITE,
  }),
  z.object({ available: z.literal(false) }),
])
export type ArchiveListWire = z.infer<typeof ARCHIVE_LIST_VALUE>

/** 归档详情里的只读子会话行（宿主闭包 + 投影）。 */
export const ARCHIVE_CHILD_VALUE = z.object({
  sessionId: z.string(),
  archived: z.boolean(),
  projectDir: z.string(),
  title: z.string(),
  label: z.string().optional(),
  updatedAt: FINITE.optional(),
  updatedAtSource: z.union([z.literal('prompt'), z.literal('created')]).optional(),
  sizeBytes: FINITE.optional(),
})
export type ArchiveSubagentWire = z.infer<typeof ARCHIVE_CHILD_VALUE>

/* ── 详情 / 检索 / 维护卡：其余线上形状的 zod 声明（类型由 z.infer 派生，判形走 isValueOf） ── */

/** 详情块里的附件读数（图片/普通文件共用）。 */
export const TRASH_DETAIL_ATTACHMENT_SCHEMA = z.object({
  attachmentId: z.string(),
  kind: z.union([z.literal('image'), z.literal('file')]),
  name: z.string().optional(),
  mediaType: z.string().optional(),
  bytes: FINITE,
  width: FINITE.optional(),
  height: FINITE.optional(),
})
export type TrashDetailAttachmentWire = z.infer<typeof TRASH_DETAIL_ATTACHMENT_SCHEMA>

const ATTACHMENTS_SCHEMA = z.array(TRASH_DETAIL_ATTACHMENT_SCHEMA)

/** 单块正文：`truncated` 是单块载荷闸，与分页游标 `olderCursor` 是两件事；空块不建也不出线。 */
export const TRASH_DETAIL_TEXT_BLOCK_SCHEMA = z.object({
  kind: z.enum(['user', 'assistant', 'reasoning', 'system', 'compaction']),
  id: z.string(),
  time: FINITE,
  text: z.string(),
  truncated: z.boolean(),
  attachments: ATTACHMENTS_SCHEMA,
})
export type TrashDetailTextBlockWire = z.infer<typeof TRASH_DETAIL_TEXT_BLOCK_SCHEMA>

/** 宿主注入的上下文（`user/message` 里 `source.kind !== 'user'` 的那些）。 */
export const TRASH_DETAIL_INJECTION_BLOCK_SCHEMA = z.object({
  kind: z.literal('injection'),
  id: z.string(),
  time: FINITE,
  sourceKind: z.string(),
  text: z.string(),
  truncated: z.boolean(),
  attachments: ATTACHMENTS_SCHEMA,
})
export type TrashDetailInjectionBlockWire = z.infer<typeof TRASH_DETAIL_INJECTION_BLOCK_SCHEMA>

/** 一次工具调用：`tool/call` 建块、`tool/result` 按 `callId` 回填；`unfinished` 不是失败。 */
export const TRASH_DETAIL_TOOL_BLOCK_SCHEMA = z.object({
  kind: z.literal('tool'),
  id: z.string(),
  time: FINITE,
  callId: z.string(),
  name: z.string(),
  status: z.union([z.literal('ok'), z.literal('error'), z.literal('unfinished')]),
  args: z.string(),
  argsTruncated: z.boolean(),
  result: z.string(),
  resultTruncated: z.boolean(),
  attachments: ATTACHMENTS_SCHEMA,
})
export type TrashDetailToolBlockWire = z.infer<typeof TRASH_DETAIL_TOOL_BLOCK_SCHEMA>

export const TRASH_DETAIL_BLOCK_SCHEMA = z.union([
  TRASH_DETAIL_TEXT_BLOCK_SCHEMA,
  TRASH_DETAIL_INJECTION_BLOCK_SCHEMA,
  TRASH_DETAIL_TOOL_BLOCK_SCHEMA,
])
export type TrashDetailBlockWire = z.infer<typeof TRASH_DETAIL_BLOCK_SCHEMA>

/** 提问目录的一行：`id` 与 `blocks[].id` 同一套；`preview` 有界，不是正文抄本。 */
export const TRASH_DETAIL_PROMPT_SCHEMA = z.object({
  id: z.string(),
  at: FINITE,
  preview: z.string(),
})
export type TrashDetailPromptWire = z.infer<typeof TRASH_DETAIL_PROMPT_SCHEMA>

/** 所有会话详情共用：块按页给，计数按整条日志。 */
export const SESSION_DETAIL_BASE_SCHEMA = z.object({
  /** 日志 header 里的原串（无损）。 */
  cwd: z.string(),
  createdAt: FINITE,
  lastActivity: FINITE,
  /** 日志内 `session/title` 那条记录；清单标题为空串时客户端拿它兜底。 */
  logTitle: z.string(),
  /** 这条会话自己的显示名；缺席 = 主会话或没有可用名字，界面回落清单标题。 */
  label: z.string().optional(),
  models: z.array(z.string()),
  turnCount: FINITE,
  userMessageCount: FINITE,
  assistantMessageCount: FINITE,
  toolCallCount: FINITE,
  injectedCount: FINITE,
  blocks: z.array(TRASH_DETAIL_BLOCK_SCHEMA),
  /** 更早一页的块序号；`null` = 已到顶。把它原样回传给详情段的 `before`。 */
  olderCursor: FINITE.nullable(),
  /** 整条会话的提问索引；只在首次读（不带 `before`）时出线，翻页不重搬。 */
  prompts: z.array(TRASH_DETAIL_PROMPT_SCHEMA).optional(),
})
export type SessionDetailWire = z.infer<typeof SESSION_DETAIL_BASE_SCHEMA>

const INTEGRATION_LOG_SOURCE = z.enum(['session', 'external'])
export const INTEGRATION_DETAIL_SCHEMA = SESSION_DETAIL_BASE_SCHEMA.extend({
  sessionId: z.string(),
  source: INTEGRATION_LOG_SOURCE,
})
export type IntegrationDetailWire = z.infer<typeof INTEGRATION_DETAIL_SCHEMA>

export const TRASH_DETAIL_SCHEMA = SESSION_DETAIL_BASE_SCHEMA.extend({
  entryId: z.string(),
  /** 折进这一行的孩子（按清册原序）；缺席 = 没有孩子，最多过线 `SUBAGENT_SUMMARY_LIMIT` 条。 */
  subagents: z.array(TRASH_ENTRY_SCHEMA).optional(),
  /** 子会话总数；只在 `subagents` 被条数闸截断时出线（缺席 = 上面就是全部）。 */
  subagentsTotal: FINITE.optional(),
  /** 全部折进来孩子的清册 `sizeBytes` 合计；不要拿已列行求和。 */
  subagentsSizeBytes: FINITE.optional(),
})
export type TrashDetailWire = z.infer<typeof TRASH_DETAIL_SCHEMA>

export const ARCHIVE_DETAIL_SCHEMA = SESSION_DETAIL_BASE_SCHEMA.extend({
  sessionId: z.string(),
  /** 主体自己的归档态（这一读的权威判据）。 */
  archived: z.boolean(),
  /** 自己已归档且有孩子时出线；缺席 = 没有孩子或仅凭根放行的孩子读。 */
  subagents: z.array(ARCHIVE_CHILD_VALUE).optional(),
  /** 子会话总数；只在 `subagents` 被条数闸截断时出线。 */
  subagentsTotal: FINITE.optional(),
  /** 全部孩子里已知 `sizeBytes` 的合计；没有任何已知读数时缺席（不拿 0 冒充）。 */
  subagentsSizeBytes: FINITE.optional(),
})
export type ArchiveDetailWire = z.infer<typeof ARCHIVE_DETAIL_SCHEMA>

/** 单条会话 Markdown 导出回包：建议文件名、Markdown 正文与是否命中导出体量上限。 */
export const EXPORT_MARKDOWN_SCHEMA = z.object({
  filename: z.string(),
  markdown: z.string(),
  truncated: z.boolean(),
})
export type ExportMarkdownWire = z.infer<typeof EXPORT_MARKDOWN_SCHEMA>

export const CAPABILITIES_SCHEMA = z.object({
  integrationDisplay: z.enum(INTEGRATION_DISPLAY).optional(),
  integrationSources: z.array(z.enum(INTEGRATION_PROVIDERS)).optional(),
  integrations: z.boolean().optional(),
  warm: z.boolean(),
  purgeSelection: z.boolean().optional(),
})
/** `/capabilities` 回包：只报本插件用到的宿主能力，不报宿主版本（能力按方法面探测，不按版本猜）。 */
export type CapabilitiesWire = z.infer<typeof CAPABILITIES_SCHEMA>

/** 归档位独立于目录位置。一个实体可同时出现在多个分组中，操作资格由服务端汇合所有来源后给出。 */
const INTEGRATION_ROW = z.object({
  sessionId: z.string(),
  role: z.enum(['current', 'shared', 'history', 'binding', 'annotation', 'receipt', 'external']),
  /** 只展示已知模式，不回传第三方原始聊天键。 */
  modes: z
    .array(z.enum(['live', 'debug']))
    .min(1)
    .max(2)
    .optional(),
  order: z.number().int().nonnegative().optional(),
  location: z.enum(['session', 'trash', 'external', 'missing', 'conflict']),
  /** 对应一份已定位的正文，和下方移入资格相互独立。回收站仍凭 entryId 读。 */
  readKey: INTEGRATION_READ_KEY.optional(),
  /** 存在同 ID 副本时，位置可冲突，但预览会明确指向其中一份。 */
  readSource: INTEGRATION_LOG_SOURCE.optional(),
  archived: z.boolean(),
  /** 迁移预览只给宿主项目段，不发送原始路径。 */
  projectDir: z.string().optional(),
  sizeBytes: FINITE.optional(),
  title: z.string().optional(),
  entryId: z.string().optional(),
  reason: z.enum(['protected', 'incomplete', 'dependent', 'unavailable']).optional(),
  /** 仅表示随所在整段对话一起迁移，不能据此单独移入。 */
  movable: z.boolean(),
  /** 已核实该段有独立的摘要文件。只读标记，不随单条会话删除。 */
  hasSegmentNote: z.literal(true).optional(),
})
const INTEGRATION_SOURCE = z.object({
  id: z.string(),
  /** 实例 id 不解析。多渠道、多机器人共用插件键，旧版响应可按来源单列。 */
  provider: z.enum(INTEGRATION_PROVIDERS).optional(),
  label: z.string(),
  status: z.enum(['ok', 'unreadable', 'unsupported']),
  /** 整个 DSH_HOME 的结论，不暴露 profile 名或依赖详情。 */
  installation: z.enum(['installed', 'uninstalled', 'unknown']),
  groups: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      members: z.array(INTEGRATION_ROW),
      /** 在场段已全部入站时提供，只用于定位现有独立条目，不授权恢复或删除。 */
      trashEntryIds: z.array(z.string().min(1)).min(1).optional(),
      segmentNotes: SEGMENT_NOTES_SCHEMA.optional(),
      blocked: z
        .enum([
          'reference',
          'shared',
          'incomplete',
          'dependent',
          'conflict',
          'protected',
          'live',
          'empty',
          'unavailable',
        ])
        .optional(),
    }),
  ),
})
export const INTEGRATIONS_SCHEMA = z.object({
  revision: z.string().regex(/^[a-f0-9]{64}$/u),
  sources: z.array(INTEGRATION_SOURCE),
})
export type IntegrationRowWire = z.infer<typeof INTEGRATION_ROW>
export type IntegrationSourceWire = z.infer<typeof INTEGRATION_SOURCE>
export type IntegrationsWire = z.infer<typeof INTEGRATIONS_SCHEMA>

export const SEGMENT_NOTE_CLEANUP_SCHEMA = z.object({
  removed: z.number().int().nonnegative(),
  freedBytes: z.number().int().nonnegative(),
})
export type SegmentNoteCleanupWire = z.infer<typeof SEGMENT_NOTE_CLEANUP_SCHEMA>

/** 摘录内的高亮区间：坐标是 UTF-16 码元下标（客户端可直接 slice），start 非负且 end 大于 start。 */
export const SEARCH_RANGE_SCHEMA = z.tuple([FINITE.nonnegative(), FINITE]).refine(([start, end]) => end > start)

const SEARCH_RANGES_SCHEMA = z.array(SEARCH_RANGE_SCHEMA)

const SEARCH_HIT_BASE_FIELDS = {
  rowId: z.string(),
  groupId: z.string(),
  snippet: z.string(),
  ranges: SEARCH_RANGES_SCHEMA,
  isChild: z.boolean(),
} as const

/** 标题命中没有 `role/time/messageIndex`（用哨兵值冒充会误导读取方——类型层就不给）。 */
export const SEARCH_TITLE_HIT_SCHEMA = z.object({
  ...SEARCH_HIT_BASE_FIELDS,
  kind: z.literal('title'),
})
export type SearchTitleHitWire = ReadonlyDeep<z.infer<typeof SEARCH_TITLE_HIT_SCHEMA>>

/** 会话 id 命中：与标题命中同为元数据命中（没有消息位置，不读日志），`snippet` 是 id 本身。 */
export const SEARCH_SESSION_ID_HIT_SCHEMA = z.object({
  ...SEARCH_HIT_BASE_FIELDS,
  kind: z.literal('sessionId'),
})
export type SearchSessionIdHitWire = ReadonlyDeep<z.infer<typeof SEARCH_SESSION_ID_HIT_SCHEMA>>

export const SEARCH_BODY_HIT_SCHEMA = z.object({
  ...SEARCH_HIT_BASE_FIELDS,
  kind: z.literal('body'),
  role: z.union([z.literal('user'), z.literal('assistant')]),
  time: FINITE,
  messageIndex: z.int().nonnegative(),
})
export type SearchBodyHitWire = ReadonlyDeep<z.infer<typeof SEARCH_BODY_HIT_SCHEMA>>
/** 判别式联合：标题 / 会话 id 命中没有 `role/time/messageIndex`（用哨兵值冒充会误导读取方——类型层就不给）。 */
export type SearchHitWire = SearchTitleHitWire | SearchSessionIdHitWire | SearchBodyHitWire

/** 被跳过的会话：单位是**会话**（与 `scanned/total` 同单位），读不出或超上限——不算命中、也不算失败。 */
export const SEARCH_SKIPPED_SCHEMA = z.object({
  rowId: z.string(),
  groupId: z.string(),
  reason: z.union([z.literal('unreadable'), z.literal('too-large')]),
})
export type SearchSkippedWire = ReadonlyDeep<z.infer<typeof SEARCH_SKIPPED_SCHEMA>>

/** 检索的一页：标题与会话 id 命中只出首页；正文命中按游标续扫——游标为空即扫完。 */
export const SEARCH_PAGE_SCHEMA = z.object({
  titleHits: z.array(SEARCH_TITLE_HIT_SCHEMA),
  sessionIdHits: z.array(SEARCH_SESSION_ID_HIT_SCHEMA),
  bodyHits: z.array(SEARCH_BODY_HIT_SCHEMA),
  cursor: z.string().nullable(),
  scanned: FINITE,
  total: FINITE,
  skipped: z.array(SEARCH_SKIPPED_SCHEMA),
  /** 游标锚点行在分页期间消失（被恢复 / 删除）：只证明这一场扫描被迫收尾，不是「搜完了」。 */
  incomplete: z.literal(true).optional(),
})
export type SearchPageWire = ReadonlyDeep<z.infer<typeof SEARCH_PAGE_SCHEMA>>

export const SEARCH_PREVIEW_MESSAGE_SCHEMA = z.object({
  messageIndex: z.int().nonnegative(),
  role: z.union([z.literal('user'), z.literal('assistant')]),
  time: FINITE,
  text: z.string(),
  truncated: z.boolean(),
  isHit: z.boolean(),
  ranges: SEARCH_RANGES_SCHEMA,
})
export type SearchPreviewMessageWire = ReadonlyDeep<z.infer<typeof SEARCH_PREVIEW_MESSAGE_SCHEMA>>

const HIT_INDEX_SCHEMA = z.int().nonnegative().nullable()

/** 命中预览的值：至多三条（前邻 / 命中 / 后邻）。`hitIndex/hitCount` 是整条会话内的命中序；
 *  没有上一处 / 下一处时该格是 `null`（不是缺席：缺席与没有是两件事）。 */
export const SEARCH_PREVIEW_SCHEMA = z.object({
  groupId: z.string(),
  rowId: z.string(),
  hitIndex: z.int().nonnegative(),
  hitCount: z.int().nonnegative(),
  previousHitMessageIndex: HIT_INDEX_SCHEMA,
  nextHitMessageIndex: HIT_INDEX_SCHEMA,
  messages: z.array(SEARCH_PREVIEW_MESSAGE_SCHEMA),
})
export type SearchPreviewWire = ReadonlyDeep<z.infer<typeof SEARCH_PREVIEW_SCHEMA>>

export const ATTACHMENT_ORPHAN_ITEM_SCHEMA = z.object({
  attachmentId: z.string(),
  /** 图片与普通文件共用附件库的 id 形状；老服务端不带这一格时按 `image` 读（兼容旧客户端/旧服务端混跑）。 */
  kind: z.union([z.literal('image'), z.literal('file')]).optional(),
  /** 普通文件报告项的首个文件名别名；老服务端不带时不伪造。 */
  name: z.string().optional(),
  bytes: FINITE,
})
export type AttachmentOrphanItemWire = z.infer<typeof ATTACHMENT_ORPHAN_ITEM_SCHEMA>

/** 请求图片派生缓存的实测占用（可整体失效，见 `cache/attachments/request-images`）。 */
export const REQUEST_IMAGE_CACHE_REPORT_SCHEMA = z.object({
  files: FINITE,
  bytes: FINITE,
})

/** 孤儿附件报告：任何一处引用源读不出时不返回这一形状，而是 `io` 失败——不拿 0 冒充「没有孤儿」；`cache` 是请求图片缓存占用，缺席不当 0。 */
export const ATTACHMENT_ORPHAN_REPORT_SCHEMA = z.object({
  count: FINITE,
  totalBytes: FINITE,
  items: z.array(ATTACHMENT_ORPHAN_ITEM_SCHEMA),
  /** 老服务端不带这一格；缺席 = 没读到缓存占用，不冒充 0。 */
  cache: REQUEST_IMAGE_CACHE_REPORT_SCHEMA.optional(),
})
export type AttachmentOrphanReportWire = z.infer<typeof ATTACHMENT_ORPHAN_REPORT_SCHEMA>

export const PROJECTION_CACHE_ORPHAN_REPORT_SCHEMA = z.object({ count: FINITE })
export type ProjectionCacheOrphanReportWire = z.infer<typeof PROJECTION_CACHE_ORPHAN_REPORT_SCHEMA>

export const PROJECTION_CACHE_CLEANUP_SCHEMA = z.object({ removed: FINITE, failed: FINITE })
export type ProjectionCacheCleanupWire = z.infer<typeof PROJECTION_CACHE_CLEANUP_SCHEMA>

export const ORPHAN_PROJECT_GROUP_SCHEMA = z.object({
  projectDir: z.string(),
  sessions: FINITE,
  bytes: FINITE,
})
export type OrphanProjectGroupWire = z.infer<typeof ORPHAN_PROJECT_GROUP_SCHEMA>

/** 一次孤儿扫描的报告；`missingParents` 按去前缀后的形状去重，同一个失踪父只算一个。 */
export const ORPHAN_REPORT_SCHEMA = z
  .object({
    roots: z.array(z.string()),
    purgeRevisions: z.array(PURGE_REVISION),
    totalSessions: FINITE,
    totalBytes: FINITE,
    missingParents: FINITE,
    groups: z.array(ORPHAN_PROJECT_GROUP_SCHEMA),
  })
  .refine(({ roots, purgeRevisions }) => roots.length === purgeRevisions.length)
export type OrphanReportWire = ReadonlyDeep<z.infer<typeof ORPHAN_REPORT_SCHEMA>>

export const ROW_TITLE_SCHEMA = z.object({
  sessionId: z.string(),
  title: z.string(),
  label: z.string().optional(),
})
export type RowTitleWire = z.infer<typeof ROW_TITLE_SCHEMA>

export const FILTER_PREVIEW_GROUP_SCHEMA = z.object({
  projectDir: z.string(),
  count: FINITE,
  bytes: FINITE,
})
export type FilterPreviewGroupWire = z.infer<typeof FILTER_PREVIEW_GROUP_SCHEMA>

export const FILTER_PREVIEW_ITEM_SCHEMA = z.object({
  sessionId: z.string(),
  projectDir: z.string(),
  title: z.string(),
  label: z.string().optional(),
  updatedAt: FINITE.optional(),
  updatedAtSource: z.union([z.literal('prompt'), z.literal('created')]).optional(),
  sizeBytes: FINITE.optional(),
  archived: z.boolean(),
  owned: z.boolean(),
  subagent: z.boolean(),
})
export type FilterPreviewItemWire = z.infer<typeof FILTER_PREVIEW_ITEM_SCHEMA>
