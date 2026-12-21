/**
 * 线上**行形状**的 zod 声明：清单行、归档行、归档列表、归档子会话。
 *
 * 这些形状过去各写两遍（`wire.ts` 的 interface + 手写 guard），字段表一漂就得两处同步。
 * 现在一处声明：`z.infer` 出类型、`safeParse` 出判形——两半只认这一份。
 *
 * **不在这里的**：带跨分支排除的联合（`/row-titles`、`/projection-warm` 的 `available:false` 不许带
 * 计数）仍手写在 `wire.ts`：zod 默认剥掉未知键、判形也只看声明的格，这类「缺席与在场互斥」的判据
 * 用手写 guard 更直白，硬迁会把校验悄悄放宽。
 */
import { z } from 'zod'
import { TRASH_ENTRY_SCHEMA } from './apply-values.js'
import { FILTER_MOVE_GUARD } from './routes.js'
import { FILTER_DELETE_CHUNK_SIZE } from './apply-actions.js'

const FINITE = z.number()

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

/** `/list` 的一行：清册身份（`TRASH_ENTRY_SCHEMA` 那份字段表）+ 现算现给的只读数。
 *  只读数不落清册：它们随盘上状态随时变，「缺席」与「是 0」是两件事。 */
export const TRASH_ROW_VALUE = TRASH_ENTRY_SCHEMA.extend({
  /** 清册快照组合计（父 + 在册孩子）；**不是**盘上实测，也不是「可释放」。 */
  groupBytes: FINITE,
  subagentCount: FINITE.optional(),
  strandedSubagents: FINITE.optional(),
  workspaceMissing: z.boolean().optional(),
  projectRank: FINITE.optional(),
})

/** `GET /list` 的回包：一组 `TRASH_ROW_VALUE`。 */
export const TRASH_ROWS_VALUE = z.array(TRASH_ROW_VALUE)

/** 只返回通过复核的组根。total 是原始组数，0 表示清单码不可用。 */
export const PURGE_SELECTION_VALUE = z.object({
  total: z.int().nonnegative(),
  entries: z.array(TRASH_ENTRY_SCHEMA.pick({ id: true, deletedAt: true })),
})

/** `/release-preview` 的一行：组根 id + 这一组**现测**的将释放字节。缺席的 id 不出现（客户端按「无法测量」落）。 */
export const RELEASE_PREVIEW_VALUE = z.object({
  groups: z.array(z.object({ id: z.string(), bytes: FINITE })),
})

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
