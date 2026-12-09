/**
 * 线上**行形状**的 schema 声明：清单行、归档行、归档列表、归档子会话。
 *
 * 这些形状过去各写两遍（`wire.ts` 的 interface + 手写 guard），字段表一漂就得两处同步。这里让
 * `value-schema.ts` 的 DSL 一次声明，`Infer` 出类型、`check` 出判形——两半只认这一份。
 *
 * **不在这里的**：带跨分支排除的联合（`/row-titles`、`/projection-warm` 的 `available:false` 不许带
 * 计数）仍手写在 `wire.ts`：DSL 不拒未知键（线上向前兼容要有意保留），这类「缺席与在场互斥」的判据
 * 表达不出来，硬迁会把校验悄悄放宽。
 */
import { TRASH_ENTRY_SCHEMA } from './apply-values.js'
import { arrayOf, boolean, finiteNumber, literal, object, optional, string, union } from './value-schema.js'

/** `/list` 的一行：清册身份（`TRASH_ENTRY_SCHEMA` 那份字段表）+ 现算现给的只读数。
 *  只读数不落清册：它们随盘上状态随时变，「缺席」与「是 0」是两件事。 */
export const TRASH_ROW_VALUE = object({
  ...TRASH_ENTRY_SCHEMA.shape,
  releaseBytes: finiteNumber(),
  subagentCount: optional(finiteNumber()),
  subagentBytes: optional(finiteNumber()),
  strandedSubagents: optional(finiteNumber()),
  strandedBytes: optional(finiteNumber()),
  workspaceMissing: optional(boolean()),
  projectRank: optional(finiteNumber()),
})

/** `GET /list` 的回包：一组 `TRASH_ROW_VALUE`。 */
export const TRASH_ROWS_VALUE = arrayOf(TRASH_ROW_VALUE)

/** 归档清单的一行；大小与时间口径和回收站行不是一个数（ADR-0060 决定第 3 条）。 */
export const ARCHIVE_ROW_VALUE = object({
  sessionId: string(),
  projectDir: string(),
  title: string(),
  label: optional(string()),
  updatedAt: optional(finiteNumber()),
  updatedAtSource: optional(literal('prompt', 'created')),
  sizeBytes: optional(finiteNumber()),
  subagent: boolean(),
  projectRank: optional(finiteNumber()),
  cold: optional(literal(true)),
})

/** 归档清单：语料不可见是显式成功值（不是空列表），`totalBytes` 只加已知大小。 */
export const ARCHIVE_LIST_VALUE = union(
  object({
    available: literal(true),
    rows: arrayOf(ARCHIVE_ROW_VALUE),
    totalBytes: finiteNumber(),
    missingSizeCount: finiteNumber(),
  }),
  object({ available: literal(false) }),
)

/** 归档详情里的只读子会话行（宿主闭包 + 投影）。 */
export const ARCHIVE_CHILD_VALUE = object({
  sessionId: string(),
  archived: boolean(),
  projectDir: string(),
  title: string(),
  label: optional(string()),
  updatedAt: optional(finiteNumber()),
  updatedAtSource: optional(literal('prompt', 'created')),
  sizeBytes: optional(finiteNumber()),
})
