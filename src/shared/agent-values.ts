/**
 * Agent 工具回执的跨半值形状：Node 半与浏览器半共用 `PURGE_MANUAL_REASONS` / `PurgeManualReason`；
 * `manual-required` 与逐条删除回执的 zod 判形供浏览器工具视图使用（Node 的工具 JSON Schema 在 `agent-contracts.ts`）。
 * 只描述工具输出 JSON 的形状；HTTP 通道、信封与路由不在这里。
 */
import { z } from 'zod'

/** `manual-required` 的分流原因；toolview 与模型提示据此解释为何未直接弹窗或未删除。
 *  0.23.0 的 `policy-never` 只在读取旧工具回执时兼容，不属于当前工具的原因枚举。 */
export const PURGE_MANUAL_REASONS = [
  'manual-policy',
  'scope-too-large',
  'confirm-unavailable',
  'confirm-timeout',
  'confirm-dismissed',
] as const
const PURGE_MANUAL_REASON_SCHEMA = z.enum(PURGE_MANUAL_REASONS)
export type PurgeManualReason = z.infer<typeof PURGE_MANUAL_REASON_SCHEMA>
/** 0.23.0 在宿主审批 `never` 时写入旧回执的原因；只读兼容，当前工具不再生成它。 */
const LEGACY_PURGE_MANUAL_REASON = 'policy-never' as const

/** 仅生成清单码的回执；后加的 `reason` 缺席时按旧回执兼容处理。 */
export const PURGE_MANUAL_RESULT_SCHEMA = z.object({
  status: z.literal('manual-required'),
  selectionCode: z.string(),
  groupCount: z.int().nonnegative(),
  expiresIn: z.int().nonnegative(),
  deleted: z.literal(false),
  reason: z.union([PURGE_MANUAL_REASON_SCHEMA, z.literal(LEGACY_PURGE_MANUAL_REASON)]).optional(),
})
export type PurgeManualResult = z.infer<typeof PURGE_MANUAL_RESULT_SCHEMA>

/** 逐组彻底删除回执里的独占附件读数摘要（`skipped` 是布尔汇总，不是原文）。 */
const PURGE_TOOL_ATTACHMENTS_SCHEMA = z.object({
  removed: z.number(),
  failed: z.number(),
  freedBytes: z.number(),
  skipped: z.boolean(),
})

/** 逐组彻底删除回执的一行；`action` 必须是 `purge`，其余动作形状交给未知回执回退。 */
const PURGE_TOOL_ROW_SCHEMA = z.discriminatedUnion('ok', [
  z.object({
    id: z.string(),
    action: z.literal('purge'),
    ok: z.literal(true),
    value: z.object({
      removed: z.number(),
      freedBytes: z.number(),
      attachments: PURGE_TOOL_ATTACHMENTS_SCHEMA.optional(),
    }),
  }),
  z.object({
    id: z.string(),
    action: z.literal('purge'),
    ok: z.literal(false),
    error: z.object({ code: z.string(), reason: z.string() }),
  }),
])
export type PurgeToolRow = z.infer<typeof PURGE_TOOL_ROW_SCHEMA>
export const PURGE_TOOL_ROWS_SCHEMA = z.array(PURGE_TOOL_ROW_SCHEMA)
export type PurgeToolRows = z.infer<typeof PURGE_TOOL_ROWS_SCHEMA>
