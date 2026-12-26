/**
 * `/apply` 成功值的**唯一声明**：清册行、聚合回执、数字三族形状各一枚 zod schema。
 * **值形状只声明一次、guard 由 schema 派生**：`wire.ts` 的类型与 `WIRE_VALUE_GUARDS.apply` 都从这里来。
 *
 * 用 zod 而不是自研 DSL：类型与判形同源这件事 zod 天生就有，没必要自己写一遍再维护它。
 */
import { z } from 'zod'
import { BODY_SCHEMAS, type ApplyAction } from './routes.js'

/** 数字：zod v4 的 `z.number()` 本身就拒 `NaN` / `Infinity`（与线上判形同一口径，不必再挂 `.finite()`）。 */
const FINITE = z.number()

/** 清册行的线上形状：`/list`、详情子会话段与 `delete` / `restore` 成功值共用这一份身份格。
 *  线上只发这里列的东西；落地形状另有运行期必填清单（见 `entry.ts`）。 */
export const TRASH_ENTRY_SCHEMA = z.object({
  id: z.string(),
  sessionId: z.string(),
  projectDir: z.string(),
  workspaceId: z.string(),
  wasArchived: z.boolean(),
  deletedAt: FINITE,
  title: z.string(),
  sizeBytes: FINITE,
  /** 跟着父一起进回收站的子会话 ⇒ 父那一行的条目 id；缺席 = 父行或单独删除。 */
  parentEntryId: z.string().optional(),
  /** 子会话显示名；只在详情 `subagents` 行过线，缺席 = 界面回落 `title`。 */
  label: z.string().optional(),
})
export type TrashEntryWire = z.infer<typeof TRASH_ENTRY_SCHEMA>

/** 附件与请求图片缓存清理读数：`skipped` 有值 = 部分或整体没清，`removed` 仍可能 > 0（跳过不是失败）。 */
export const ATTACHMENT_CLEANUP_SCHEMA = z.object({
  removed: FINITE,
  freedBytes: FINITE,
  failed: FINITE,
  skipped: z.string().optional(),
  // 原文仍供旧客户端诊断。每段独立带码，路径里的分隔符无需转义。
  // 码这一格**只判类型、不判在册**：未知码是版本差（老客户端 + 新服务端），不是协议破坏；
  // 拿 `isFailureText` 当值形状会把「下一个版本加了个码」升级成整份回执判形失败、整批读数丢掉。
  // 消费点自己 `isFailureText` 收窄，认不出就退回 `raw` 原文（ADR-0107 决定 5）。
  skipReasons: z.array(z.object({ raw: z.string(), text: z.unknown() })).optional(),
})
/** 一次永久删除顺带或孤儿附件清理的附件与请求图片缓存读数（字段清单住 `ATTACHMENT_CLEANUP_SCHEMA`）。
 *  `skipped` 有值 = 部分或整体没清，`removed` 仍可能 > 0；`failed` 是逐文件真出错的那几件。 */
export type AttachmentCleanupWire = z.infer<typeof ATTACHMENT_CLEANUP_SCHEMA>

/** 清空 / 彻底删除 / 孤儿清理的聚合回执；`attachments` 缺席 = 没有附件清理读数（不拿零冒充）。 */
export const PURGE_STATS_SCHEMA = z.object({
  removed: FINITE,
  freedBytes: FINITE,
  attachments: ATTACHMENT_CLEANUP_SCHEMA.optional(),
})
/** 清空回收站的聚合回执（字段清单住 `PURGE_STATS_SCHEMA`）；`attachments` 缺席 = 这一轮没有读数。 */
export type PurgeStatsWire = z.infer<typeof PURGE_STATS_SCHEMA>

/** DS-Bot 整段只剩交接摘要时的独立清理预览。不会计入已删除会话或附件的读数。 */
export const SEGMENT_NOTES_SCHEMA = BODY_SCHEMAS.cleanSegmentNotes.extend({
  label: z.string(),
  count: z.number().int().positive(),
  bytes: z.number().int().nonnegative(),
})
export type SegmentNotesWire = z.infer<typeof SEGMENT_NOTES_SCHEMA>

/** 清册行或 `null`：`null` = 这一条已被同批前一条带走（幂等 no-op），只有 delete / restore。 */
export const TRASH_ENTRY_OR_NULL_SCHEMA = TRASH_ENTRY_SCHEMA.nullable()

/** 一个数（count / unarchive；两个数的语义各归各的动词）。 */
export const NUMBER_SCHEMA = FINITE

/** 回执的窄读：只校要读的那几格，字段名与种类由 schema 的字段表派生。 */
export const TRASH_ENTRY_ID_SCHEMA = TRASH_ENTRY_SCHEMA.pick({ id: true })
export const TRASH_ENTRY_SESSION_ID_SCHEMA = TRASH_ENTRY_SCHEMA.pick({ sessionId: true })
export const TRASH_ENTRY_ARCHIVED_SCHEMA = TRASH_ENTRY_SCHEMA.pick({ id: true, wasArchived: true })
export const PURGE_STATS_ATTACHMENTS_SCHEMA = PURGE_STATS_SCHEMA.pick({ attachments: true })

/** 六个动作的成功值：delete / restore 是清册行或 null，purge / orphan-clean 是聚合回执，
 *  count / unarchive 是一个数。**动作 → 值形状的唯一一份**（`satisfies` 是编译闸）。 */
export const APPLY_VALUE_SCHEMAS = {
  // 仅随回执交付本次实际搬入的组大小，不写入清册；null 为同批已带走。
  delete: TRASH_ENTRY_SCHEMA.extend({ movedCount: z.number().int().positive().optional() }).nullable(),
  restore: TRASH_ENTRY_OR_NULL_SCHEMA,
  purge: PURGE_STATS_SCHEMA.extend({ segmentNotes: SEGMENT_NOTES_SCHEMA.optional() }),
  count: NUMBER_SCHEMA,
  'orphan-clean': PURGE_STATS_SCHEMA,
  unarchive: NUMBER_SCHEMA,
} satisfies Record<ApplyAction, z.ZodType>
