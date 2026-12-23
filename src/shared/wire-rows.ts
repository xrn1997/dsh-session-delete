/**
 * 线上行与详情的形状：回收站 / 归档 / 检索 / 维护卡。字段表住 `wire-values.ts`（类型由 `z.infer` 派生），
 * 信封与失败码在 `wire-envelope.ts`；运行期判形在 `wire-guards.ts`。
 */
import { z } from 'zod'
import { ATTACHMENT_CLEANUP_SCHEMA, PURGE_STATS_SCHEMA, TRASH_ENTRY_SCHEMA } from './apply-values.js'
import {
  ARCHIVE_CHILD_VALUE,
  ARCHIVE_DETAIL_SCHEMA,
  ARCHIVE_LIST_VALUE,
  ARCHIVE_ROW_VALUE,
  ATTACHMENT_ORPHAN_ITEM_SCHEMA,
  ATTACHMENT_ORPHAN_REPORT_SCHEMA,
  CAPABILITIES_SCHEMA,
  FILTER_MOVE_SCOPE,
  FILTER_PREVIEW_GROUP_SCHEMA,
  FILTER_PREVIEW_ITEM_SCHEMA,
  ORPHAN_PROJECT_GROUP_SCHEMA,
  ORPHAN_REPORT_SCHEMA,
  PROJECTION_CACHE_CLEANUP_SCHEMA,
  PROJECTION_CACHE_ORPHAN_REPORT_SCHEMA,
  PURGE_SELECTION_VALUE,
  RELEASE_PREVIEW_VALUE,
  ROW_TITLE_SCHEMA,
  SEARCH_BODY_HIT_SCHEMA,
  SEARCH_PAGE_SCHEMA,
  SEARCH_PREVIEW_MESSAGE_SCHEMA,
  SEARCH_PREVIEW_SCHEMA,
  SEARCH_SESSION_ID_HIT_SCHEMA,
  SEARCH_SKIPPED_SCHEMA,
  SEARCH_TITLE_HIT_SCHEMA,
  SESSION_DETAIL_BASE_SCHEMA,
  TRASH_DETAIL_ATTACHMENT_SCHEMA,
  TRASH_DETAIL_BLOCK_SCHEMA,
  TRASH_DETAIL_INJECTION_BLOCK_SCHEMA,
  TRASH_DETAIL_PROMPT_SCHEMA,
  TRASH_DETAIL_SCHEMA,
  TRASH_DETAIL_TEXT_BLOCK_SCHEMA,
  TRASH_DETAIL_TOOL_BLOCK_SCHEMA,
  TRASH_ROW_VALUE,
} from './wire-values.js'

export type TrashEntryWire = z.infer<typeof TRASH_ENTRY_SCHEMA>

/** `GET /list` 真正发出去的那一行：清册身份 + 现算现给的只读数（字段表住 `TRASH_ROW_VALUE`，
 *  判形与类型同源；只读数不落清册，「缺席」与「是 0」是两件事）。 */
export type TrashRowWire = z.infer<typeof TRASH_ROW_VALUE>
export type PurgeSelectionWire = z.infer<typeof PURGE_SELECTION_VALUE>

/** `POST /release-preview` 的回包：只含**测量成功**的组；缺席的 id 由客户端落「无法测量」。 */
export type ReleasePreviewWire = z.infer<typeof RELEASE_PREVIEW_VALUE>

/** 单条详情里的一条附件读数；`attachmentId` 是附件库 sha256 键，也是附件段的寻址依据。 */
export type TrashDetailAttachmentWire = z.infer<typeof TRASH_DETAIL_ATTACHMENT_SCHEMA>

/** 单条详情里的一块正文（判据住 `src/server/services/trash/detail-fold.ts`）。
 *
 *  `kind` 决定这块怎么画；`attachments` 每种块都必填（空数组 = 没有）。`truncated` 是单块载荷闸，
 *  与分页游标 `olderCursor` 是两件事；空块不建也不出线。
 */
export type TrashDetailTextBlockWire = z.infer<typeof TRASH_DETAIL_TEXT_BLOCK_SCHEMA>

/** 宿主注入的上下文（`user/message` 里 `source.kind !== 'user'` 的那些）。 */
export type TrashDetailInjectionBlockWire = z.infer<typeof TRASH_DETAIL_INJECTION_BLOCK_SCHEMA>

/** 一次工具调用：`tool/call` 建块、`tool/result` 按 `callId` 回填；`unfinished` 不是失败。 */
export type TrashDetailToolBlockWire = z.infer<typeof TRASH_DETAIL_TOOL_BLOCK_SCHEMA>

export type TrashDetailBlockWire = z.infer<typeof TRASH_DETAIL_BLOCK_SCHEMA>

/** 详情右缘「提问目录」的一行：整条会话里的一句用户提问，与当前分页窗口无关。
 *
 *  `id` 与 `blocks[].id` 同一套，跳转按 `olderCursor` 回补；`preview` 有界，不是正文抄本。 */
export type TrashDetailPromptWire = z.infer<typeof TRASH_DETAIL_PROMPT_SCHEMA>

/** 会话详情公共基座（回收站与归档两档共用）：块按页给，计数按整条日志。 */
export type SessionDetailWire = z.infer<typeof SESSION_DETAIL_BASE_SCHEMA>

/** 回收站单条详情的线上形状（`POST /detail`）：基座 + 清册身份 + 子会话段（ADR-0029）。 */
export type TrashDetailWire = z.infer<typeof TRASH_DETAIL_SCHEMA>

/** 归档清单的一行：字段表住 `ARCHIVE_ROW_VALUE`（大小与时间口径和回收站行不是一个数，ADR-0060 决定第 3 条）。 */
export type ArchiveRowWire = z.infer<typeof ARCHIVE_ROW_VALUE>

/** 归档清单：语料不可见是显式成功值（字段表住 `ARCHIVE_LIST_VALUE`）。 */
export type ArchiveListWire = z.infer<typeof ARCHIVE_LIST_VALUE>

/** 窗口补读（`POST /row-titles`）的一行：只要标题与 label 两格；空标题不落行。 */
export type RowTitleWire = z.infer<typeof ROW_TITLE_SCHEMA>

/** 窗口补读的回包：宿主没有 `coldSnapshot` 这一面时 `{available:false}`（旧宿主降级），不是空表。 */
export type RowTitlesWire = { available: true; rows: RowTitleWire[] } | { available: false }

/** 补暖不可用的两种原因，**不并成一个布尔**：`unsupported` = 宿主没有补暖面（没有投影缓存服务或没有
 *  `coldSnapshot`，升级才有）；`unreadable` = 语料读面当前不可用（重试才有）。两者给用户的动作不同。 */
export type ProjectionWarmUnavailableReason = 'unsupported' | 'unreadable'

/** 维护卡补暖一趟的结果：`filled` = 折出并把写回交给宿主（fail-soft，不保证已落盘）；
 *  `failed` = 这一趟打不开或折不出的条数；`nextCursor` 缺席 = 扫完了。`available:false` 必带 `reason`。 */
export type ProjectionWarmWire =
  | { available: false; reason: ProjectionWarmUnavailableReason }
  | { available: true; filled: number; failed: number; nextCursor?: string }

/** `/capabilities` 回包：只报本插件用到的宿主能力，不报宿主版本（能力按方法面探测，不按版本猜）。
 *  旧服务端没有这一段（404），客户端按「未知」处理、保持既有 UI。 */
export type CapabilitiesWire = z.infer<typeof CAPABILITIES_SCHEMA>

/** 归档详情里的一个只读子会话（宿主闭包 + 投影）：字段表住 `ARCHIVE_CHILD_VALUE`。 */
export type ArchiveSubagentWire = z.infer<typeof ARCHIVE_CHILD_VALUE>

/** 归档单条详情：基座 + 会话 id + 只读子会话段。目标自己已归档，或是 `rootSessionId` 的闭包成员
 *  ⇒ 可读；仅凭根放行（主体自己未归档）时不装配子会话段。 */
export type ArchiveDetailWire = z.infer<typeof ARCHIVE_DETAIL_SCHEMA>

/* ── 检索（`/search` / `/archive-search` 与两个 preview 段）：两档形状同一份，语料由段名决定 ── */

/** 检索范围名单住无 zod 依赖的叶子模块（worker 只取这一格）；这里继续作为公开面 re-export。 */
export { SEARCH_SCOPES, type SearchScopeWire } from './search-scope.js'

/** 检索词上限（按**码点**）：请求面与检索框共用这一格，粘贴长文在输入框就收住，不把服务端 400 当提示。 */
export const SEARCH_QUERY_MAX = 100

/** 一段 `/row-titles` 最多问多少行：服务端上限，也是客户端一块的大小（超限回 400，不静默截断）。 */
export const ROW_TITLES_MAX_IDS = 200

/** 线上只读值的深层只读包装：类型从 zod 推导，保留既有调用面的 readonly 语义。 */
type ReadonlyDeep<T> = T extends readonly [infer A, infer B]
  ? readonly [ReadonlyDeep<A>, ReadonlyDeep<B>]
  : T extends readonly (infer U)[]
    ? readonly ReadonlyDeep<U>[]
    : T extends object
      ? { readonly [K in keyof T]: ReadonlyDeep<T[K]> }
      : T

/** 一处命中 = 一条**命中消息**（同一消息里出现多次算一处）。标题 / 会话 id 命中**没有消息位置**，不产生预览。 */
export type SearchTitleHitWire = ReadonlyDeep<z.infer<typeof SEARCH_TITLE_HIT_SCHEMA>>
export type SearchSessionIdHitWire = ReadonlyDeep<z.infer<typeof SEARCH_SESSION_ID_HIT_SCHEMA>>
export type SearchBodyHitWire = ReadonlyDeep<z.infer<typeof SEARCH_BODY_HIT_SCHEMA>>
/** 判别式联合：标题 / 会话 id 命中没有 `role/time/messageIndex`（用哨兵值冒充会误导读取方——类型层就不给）。 */
export type SearchHitWire = SearchTitleHitWire | SearchSessionIdHitWire | SearchBodyHitWire

/** 被跳过的会话：单位是**会话**（与 `scanned/total` 同单位），读不出或超上限——不算命中、也不算失败。 */
export type SearchSkippedWire = ReadonlyDeep<z.infer<typeof SEARCH_SKIPPED_SCHEMA>>

/** 检索的一页：标题与会话 id 命中只出首页；正文命中按游标续扫——游标为空即扫完。 */
export type SearchPageWire = ReadonlyDeep<z.infer<typeof SEARCH_PAGE_SCHEMA>>

/** 预览里的一条消息：命中消息是开窗文本，邻句是截断文本。 */
export type SearchPreviewMessageWire = ReadonlyDeep<z.infer<typeof SEARCH_PREVIEW_MESSAGE_SCHEMA>>

/** 命中预览的值：至多三条（前邻 / 命中 / 后邻），命中为首尾时少一格。 */
export type SearchPreviewWire = ReadonlyDeep<z.infer<typeof SEARCH_PREVIEW_SCHEMA>>

/** 一次永久删除顺带或孤儿附件清理的附件与请求图片缓存读数（字段清单住 `ATTACHMENT_CLEANUP_SCHEMA`）。
 *  `skipped` 有值 = 部分或整体没清，`removed` 仍可能 > 0；`failed` 是逐文件真出错的那几件。 */
export type AttachmentCleanupWire = z.infer<typeof ATTACHMENT_CLEANUP_SCHEMA>

/** 孤儿附件报告里的一条：内容哈希 + kind + 实测字节；普通文件附带首个文件名别名供预览 / 下载。 */
export type AttachmentOrphanItemWire = z.infer<typeof ATTACHMENT_ORPHAN_ITEM_SCHEMA>

/** 孤儿附件报告：数量、总字节与对象清单（供「维护」档预览，条数由 `orphanPreviewLimit` 限），另附请求图片缓存占用。
 *  任何一处引用源或缓存读不出时不返回这一形状，而是 `io` 失败——不拿 0 冒充「没有孤儿」。 */
export type AttachmentOrphanReportWire = z.infer<typeof ATTACHMENT_ORPHAN_REPORT_SCHEMA>

/** 清空回收站的聚合回执（字段清单住 `PURGE_STATS_SCHEMA`）；`attachments` 缺席 = 这一轮没有读数。 */
export type PurgeStatsWire = z.infer<typeof PURGE_STATS_SCHEMA>

/** 孤儿投影缓存报告：只念条数（ADR-0099）；读面读不出时 `io` 失败，不拿 0 冒充。 */
export type ProjectionCacheOrphanReportWire = z.infer<typeof PROJECTION_CACHE_ORPHAN_REPORT_SCHEMA>

/** 孤儿投影缓存清理回执：删掉与没删掉的条数；清完重查会再报真实剩余量。 */
export type ProjectionCacheCleanupWire = z.infer<typeof PROJECTION_CACHE_CLEANUP_SCHEMA>

/** 无主子会话扫描里**一个项目目录**的汇总（界面上那条"哪一家还剩多少"的读数）。 */
export type OrphanProjectGroupWire = z.infer<typeof ORPHAN_PROJECT_GROUP_SCHEMA>

/** 一次孤儿扫描的报告；`missingParents` 按去前缀后的形状去重，同一个失踪父只算一个。 */
export type OrphanReportWire = ReadonlyDeep<z.infer<typeof ORPHAN_REPORT_SCHEMA>>

/** 清理一组无主子会话的回执（与 {@link PurgeStatsWire} 同形，计的是删掉的会话目录）。 */
/** 按条件筛选预览里的一个项目汇总。 */
export type FilterPreviewGroupWire = z.infer<typeof FILTER_PREVIEW_GROUP_SCHEMA>

/** 按条件筛选预览的一条会话样本。 */
export type FilterPreviewItemWire = z.infer<typeof FILTER_PREVIEW_ITEM_SCHEMA>

export type FilterMoveScopeWire = z.infer<typeof FILTER_MOVE_SCOPE>

/** 按条件筛选预览的返回值：命中项与随组移入的影响范围分别表达。 */
export type FilterPreviewWire =
  | {
      readonly available: true
      readonly sessionIds: readonly string[]
      readonly totalSessions: number
      readonly totalBytes: number
      readonly missingSizeCount: number
      readonly archivedCount: number
      readonly unownedCount: number
      readonly subagentCount: number
      readonly groups: readonly FilterPreviewGroupWire[]
      readonly moveScope: FilterMoveScopeWire
      readonly preview: readonly FilterPreviewItemWire[]
    }
  | { readonly available: false }
