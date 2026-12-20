/**
 * 线上行与详情的形状：回收站 / 归档 / 检索 / 维护卡。
 * 信封与失败码在 `wire-envelope.ts`；运行期判形在 `wire-guards.ts`。
 */
import { z } from 'zod'
import { ATTACHMENT_CLEANUP_SCHEMA, PURGE_STATS_SCHEMA, TRASH_ENTRY_SCHEMA } from './apply-values.js'
import {
  ARCHIVE_CHILD_VALUE,
  ARCHIVE_LIST_VALUE,
  ARCHIVE_ROW_VALUE,
  FILTER_MOVE_SCOPE,
  PURGE_SELECTION_VALUE,
  RELEASE_PREVIEW_VALUE,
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
export interface TrashDetailAttachmentWire {
  attachmentId: string
  kind: 'image' | 'file'
  name?: string
  mediaType?: string
  bytes: number
  width?: number
  height?: number
}

/** 单条详情里的一块正文（判据住 `src/server/services/trash/detail-fold.ts`）。
 *
 *  `kind` 决定这块怎么画；`attachments` 每种块都必填（空数组 = 没有）。`truncated` 是单块载荷闸，
 *  与分页游标 `olderCursor` 是两件事；空块不建也不出线。
 */
export interface TrashDetailTextBlockWire {
  kind: 'user' | 'assistant' | 'reasoning' | 'system' | 'compaction'
  /** 块在整条日志里的稳定序号（分页游标也用它）；跨页不重复。 */
  id: string
  time: number
  text: string
  truncated: boolean
  attachments: TrashDetailAttachmentWire[]
}

/** 宿主注入的上下文（`user/message` 里 `source.kind !== 'user'` 的那些）。 */
export interface TrashDetailInjectionBlockWire {
  kind: 'injection'
  id: string
  time: number
  /** 日志里的 `source.kind` 原串（`runtime-context` / `agent-instructions` / …；日志里没写就是空串）；界面自己映射标签。 */
  sourceKind: string
  text: string
  truncated: boolean
  attachments: TrashDetailAttachmentWire[]
}

/** 一次工具调用：`tool/call` 建块、`tool/result` 按 `callId` 回填；`unfinished` 不是失败。 */
export interface TrashDetailToolBlockWire {
  kind: 'tool'
  id: string
  time: number
  callId: string
  name: string
  status: 'ok' | 'error' | 'unfinished'
  args: string
  argsTruncated: boolean
  result: string
  resultTruncated: boolean
  attachments: TrashDetailAttachmentWire[]
}

export type TrashDetailBlockWire = TrashDetailTextBlockWire | TrashDetailInjectionBlockWire | TrashDetailToolBlockWire

/** 详情右缘「提问目录」的一行：整条会话里的一句用户提问，与当前分页窗口无关。
 *
 *  `id` 与 `blocks[].id` 同一套，跳转按 `olderCursor` 回补；`preview` 有界，不是正文抄本。 */
export interface TrashDetailPromptWire {
  id: string
  at: number
  preview: string
}

/** 会话详情公共基座（回收站与归档两档共用）：块按页给，计数按整条日志。 */
export interface SessionDetailWire {
  /** 日志 header 里的原串（**无损**，比从 `projectKey` 反推那一路强；组头怎么念项目名见 `src/client/ui/trash-view.ts` 的 `projectLabel`，那是另一回事）。 */
  cwd: string
  createdAt: number
  lastActivity: number
  /** 日志内 `session/title` 那条记录；清单标题为空串时客户端拿它兜底。 */
  logTitle: string
  /** 这条会话自己的显示名，只在详情读时折出：子会话取 descriptor 的 `label`，fork 子会话取自身标题。
   *  缺席 = 主会话或没有可用名字，界面回落清单标题。 */
  label?: string
  models: string[]
  turnCount: number
  userMessageCount: number
  /** 日志里**每一条** assistant/message 记录（含只带 reasoning / tool-call 的那些）。 */
  assistantMessageCount: number
  toolCallCount: number
  /** 宿主注入的上下文块数（空文本且无附件的注入不建块，也不计）。 */
  injectedCount: number
  blocks: TrashDetailBlockWire[]
  /** 更早一页的块序号；`null` = 已经到顶。把它原样回传给详情段的 `before`。 */
  olderCursor: number | null
  /** 整条会话的提问索引；只在首次读（不带 `before`）时出线，翻页不重搬。 */
  prompts?: TrashDetailPromptWire[]
}

/** 回收站单条详情的线上形状（`POST /detail`）：基座 + 清册身份 + 子会话段（ADR-0029）。 */
export interface TrashDetailWire extends SessionDetailWire {
  entryId: string
  /** 折进这一行的孩子（清册里 `parentEntryId` 指向它，判据复用 `visibleGroups`），按清册原序。
   *  缺席 = 没有孩子；最多过线 `SUBAGENT_SUMMARY_LIMIT` 条，超出时 `subagentsTotal` 给总数。 */
  subagents?: TrashEntryWire[]
  /** 子会话总数；**只在 `subagents` 被条数闸截断时出线**（缺席 = 上面就是全部）。 */
  subagentsTotal?: number
  /** 全部折进来孩子的清册 `sizeBytes` 合计；不要拿已列行求和，那只是前 N 条。 */
  subagentsSizeBytes?: number
}

/** 归档清单的一行：字段表住 `ARCHIVE_ROW_VALUE`（大小与时间口径和回收站行不是一个数，ADR-0060 决定第 3 条）。 */
export type ArchiveRowWire = z.infer<typeof ARCHIVE_ROW_VALUE>

/** 归档清单：语料不可见是显式成功值（字段表住 `ARCHIVE_LIST_VALUE`）。 */
export type ArchiveListWire = z.infer<typeof ARCHIVE_LIST_VALUE>

/** 窗口补读（`POST /row-titles`）的一行：只要标题与 label 两格；空标题不落行。 */
export interface RowTitleWire {
  sessionId: string
  title: string
  /** 子会话的宿主 `subagent` label；缺席 = 没有（显示名回落 title）。 */
  label?: string
}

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
export interface CapabilitiesWire {
  /** 宿主有没有冷日志回写面（`coldSnapshot`）：0.3.x 起恒 false，补暖入口随之隐藏。 */
  readonly warm: boolean
  /** 服务端是否已注册 `dsd_purge`（含 `tools` 就绪、`agent.enabled` 且 `purge` 非 `deny`）。旧服务端缺席按关闭处理。 */
  readonly purgeSelection?: boolean
}

/** 归档详情里的一个只读子会话（宿主闭包 + 投影）：字段表住 `ARCHIVE_CHILD_VALUE`。 */
export type ArchiveSubagentWire = z.infer<typeof ARCHIVE_CHILD_VALUE>

/** 归档单条详情：基座 + 会话 id + 只读子会话段。目标自己已归档，或是 `rootSessionId` 的闭包成员
 *  ⇒ 可读；仅凭根放行（主体自己未归档）时不装配子会话段。 */
export interface ArchiveDetailWire extends SessionDetailWire {
  sessionId: string
  /** 主体自己的归档态（这一读的权威判据）；状态行认这一格，不认客户端快照。 */
  archived: boolean
  /** 自己已归档且有孩子时出线；缺席 = 没有孩子或仅凭根放行的孩子读。 */
  subagents?: ArchiveSubagentWire[]
  /** 子会话总数；**只在 `subagents` 被条数闸截断时出线**。 */
  subagentsTotal?: number
  /** **全部**孩子里已知 `sizeBytes` 的合计；没有任何已知读数时缺席（不拿 0 冒充）。 */
  subagentsSizeBytes?: number
}

/* ── 检索（`/search` / `/archive-search` 与两个 preview 段）：两档形状同一份，语料由段名决定 ── */

/** 检索范围名单住无 zod 依赖的叶子模块（worker 只取这一格）；这里继续作为公开面 re-export。 */
export { SEARCH_SCOPES, type SearchScopeWire } from './search-scope.js'

/** 检索词上限（按**码点**）：请求面与检索框共用这一格，粘贴长文在输入框就收住，不把服务端 400 当提示。 */
export const SEARCH_QUERY_MAX = 100

/** 一段 `/row-titles` 最多问多少行：服务端上限，也是客户端一块的大小（超限回 400，不静默截断）。 */
export const ROW_TITLES_MAX_IDS = 200

/** 一处命中 = 一条**命中消息**（同一消息里出现多次算一处）。标题命中**没有消息位置**，不产生预览。 */
interface SearchHitBaseWire {
  /** 实际命中的行：回收站条目 id / 归档 sessionId。 */
  readonly rowId: string
  /** 结果行归属：回收站 = 组根条目 id（子会话命中并到父行）；归档 = sessionId。 */
  readonly groupId: string
  /** 已含省略号的摘录，长度有界。 */
  readonly snippet: string
  /** 摘录内的高亮区间，坐标是 **`snippet` 的 UTF-16 码元下标**（客户端可直接 slice）。 */
  readonly ranges: readonly (readonly [number, number])[]
  /** 命中来自组根的孩子（回收站档才有意义）。 */
  readonly isChild: boolean
}

/** 判别式联合：标题命中没有 `role/time/messageIndex`（用哨兵值冒充会误导读取方——类型层就不给）。 */
export type SearchHitWire = SearchHitBaseWire &
  (
    | { readonly kind: 'title' }
    | {
        readonly kind: 'body'
        readonly role: 'user' | 'assistant'
        readonly time: number
        readonly messageIndex: number
      }
  )

/** 命中的两个分支名字（消费者用这两个别名收窄，不在调用点各写一遍 `Extract<...>`）。 */
export type SearchTitleHitWire = Extract<SearchHitWire, { readonly kind: 'title' }>
export type SearchBodyHitWire = Extract<SearchHitWire, { readonly kind: 'body' }>

/** 被跳过的会话：单位是**会话**（与 `scanned/total` 同单位），读不出或超上限——不算命中、也不算失败。 */
export interface SearchSkippedWire {
  /** 实际没参与检索的那条会话（回收站 = 条目 id，含孩子自己的条目 id；归档 = sessionId）。 */
  readonly rowId: string
  /** 结果行归属（回收站 = 组根条目 id；归档 = sessionId）：界面按它说「哪个结果行没被搜全」。 */
  readonly groupId: string
  readonly reason: 'unreadable' | 'too-large'
}

/** 检索的一页：标题命中只出首页；正文命中按游标续扫——游标为空即扫完。
 *  两个区各自带**判别式收窄后的数组类型**：标题区不可能出现正文命中，消费者不必在调用点再筛一遍。 */
export interface SearchPageWire {
  readonly titleHits: readonly SearchTitleHitWire[]
  readonly bodyHits: readonly SearchBodyHitWire[]
  readonly cursor: string | null
  readonly scanned: number
  readonly total: number
  readonly skipped: readonly SearchSkippedWire[]
  /** 游标锚点行在分页期间消失（被恢复 / 删除）：只证明这一场扫描被迫收尾，不是「搜完了」。
   *  客户端保留已得结果并给出重新检索入口，不把尾部会话静默当作没有（ADR-0074 决定 4）。 */
  readonly incomplete?: true
}

/** 预览里的一条消息：命中消息是开窗文本，邻句是截断文本。 */
export interface SearchPreviewMessageWire {
  readonly messageIndex: number
  readonly role: 'user' | 'assistant'
  readonly time: number
  readonly text: string
  readonly truncated: boolean
  readonly isHit: boolean
  /** 只有命中消息非空，坐标是 `text` 的 UTF-16 码元下标。 */
  readonly ranges: readonly (readonly [number, number])[]
}

/** 命中预览的值：至多三条（前邻 / 命中 / 后邻），命中为首尾时少一格。
 *
 *  `hitIndex/hitCount` 是**整条会话**内的命中序（不是搜索结果页已加载的那几条）；相邻命中用
 *  `previous/nextHitMessageIndex` 指路——导航是会话域事实，客户端不必把「搜索结果页加载了几条」掺进来。
 *  没有上一处 / 下一处时该格是 `null`（不是缺席：缺席与没有是两件事）。 */
export interface SearchPreviewWire {
  readonly groupId: string
  readonly rowId: string
  readonly hitIndex: number
  readonly hitCount: number
  readonly previousHitMessageIndex: number | null
  readonly nextHitMessageIndex: number | null
  readonly messages: readonly SearchPreviewMessageWire[]
}

/** 一次永久删除顺带或孤儿附件清理的附件读数（字段清单住 `ATTACHMENT_CLEANUP_SCHEMA`）。
 *  `skipped` 有值 = 部分或整体没清，`removed` 仍可能 > 0；`failed` 是逐文件真出错的那几件。 */
export type AttachmentCleanupWire = z.infer<typeof ATTACHMENT_CLEANUP_SCHEMA>

/** 孤儿附件报告里的一条：内容哈希 + 实测字节。没有原始文件名（附件库只存内容）。 */
export interface AttachmentOrphanItemWire {
  attachmentId: string
  bytes: number
}

/** 孤儿附件报告：数量、总字节与对象清单（供「维护」档预览，条数由 `orphanPreviewLimit` 限）。
 *  任何一处引用源读不出时不返回这一形状，而是 `io` 失败——不拿 0 冒充「没有孤儿」。 */
export interface AttachmentOrphanReportWire {
  count: number
  totalBytes: number
  items: AttachmentOrphanItemWire[]
}

/** 清空回收站的聚合回执（字段清单住 `PURGE_STATS_SCHEMA`）；`attachments` 缺席 = 这一轮没有读数。 */
export type PurgeStatsWire = z.infer<typeof PURGE_STATS_SCHEMA>

/** 孤儿投影缓存报告：只念条数（ADR-0099）；读面读不出时 `io` 失败，不拿 0 冒充。 */
export interface ProjectionCacheOrphanReportWire {
  count: number
}

/** 孤儿投影缓存清理回执：删掉与没删掉的条数；清完重查会再报真实剩余量。 */
export interface ProjectionCacheCleanupWire {
  removed: number
  failed: number
}

/** 无主子会话扫描里**一个项目目录**的汇总（界面上那条"哪一家还剩多少"的读数）。 */
export interface OrphanProjectGroupWire {
  projectDir: string
  sessions: number
  bytes: number
}

/** 一次孤儿扫描的报告；`missingParents` 按去前缀后的形状去重，同一个失踪父只算一个。 */
export interface OrphanReportWire {
  roots: readonly string[]
  totalSessions: number
  totalBytes: number
  missingParents: number
  groups: readonly OrphanProjectGroupWire[]
}

/** 清理一组无主子会话的回执（与 {@link PurgeStatsWire} 同形，计的是删掉的会话目录）。 */
/** 按条件筛选预览里的一个项目汇总。 */
export interface FilterPreviewGroupWire {
  readonly projectDir: string
  readonly count: number
  readonly bytes: number
}

/** 按条件筛选预览的一条会话样本。 */
export interface FilterPreviewItemWire {
  readonly sessionId: string
  readonly projectDir: string
  readonly title: string
  readonly label?: string
  readonly updatedAt?: number
  readonly updatedAtSource?: 'prompt' | 'created'
  readonly sizeBytes?: number
  readonly archived: boolean
  readonly owned: boolean
  readonly subagent: boolean
}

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
