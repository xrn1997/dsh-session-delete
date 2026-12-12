/**
 * 子会话摘要：条数闸、总数出线与合计。
 */
import { SUBAGENT_SUMMARY_LIMIT } from './detail-blocks.js'
export function displayedSubagentCount(count: number, limit?: number): number {
  const gate = limit ?? SUBAGENT_SUMMARY_LIMIT
  return Math.max(0, Math.min(count, gate))
}

/** 全量孩子的大小合计与缺席计数：合计**覆盖全部孩子**，不是已列前 N 条的和。 */
export interface SubagentSizes {
  /** 已知大小之和。 */
  readonly sum: number
  /** 缺大小的孩子条数（大小读面缺席 / 单条没有可信读数）。 */
  readonly missing: number
}

export interface SubagentSummaryInput {
  /** 孩子的**总数**（不是显示条数）。 */
  readonly count: number
  /** 条数闸；缺省取 {@link SUBAGENT_SUMMARY_LIMIT}。 */
  readonly limit?: number | undefined
  readonly sizes: SubagentSizes
}

export interface SubagentSummary {
  /** 这次要装配 / 显示的孩子条数；调用方用它切片。 */
  readonly displayed: number
  /** 超闸时的孩子总数；**没超闸不落键**（`0` 与「没有这一格」是两件事）。 */
  readonly total?: number
  /** 全部孩子的已知大小合计（不是显示行的和）。 */
  readonly sizeBytes: number
  /** 合计这一格出不出线：全部孩子都缺大小时不出（0 条孩子也照此不出）。回收站档的清册大小每条都有，这一格在那条路上只是契约兜底。 */
  readonly sizeBytesIncluded: boolean
}

/** 摘要的三条判据一次算完。纯函数：同样的输入永远同样的输出，调用方只交数据源。 */
export function summarizeSubagents(input: SubagentSummaryInput): SubagentSummary {
  const gate = input.limit ?? SUBAGENT_SUMMARY_LIMIT
  return {
    displayed: displayedSubagentCount(input.count, gate),
    ...(input.count > gate ? { total: input.count } : {}),
    sizeBytes: input.sizes.sum,
    // 全部孩子都缺大小 ⇒ 合计是"0 个已知"而不是"0 字节"，不出线；部分缺时出线并只加已知的那几条。
    sizeBytesIncluded: input.sizes.missing < input.count,
  }
}
