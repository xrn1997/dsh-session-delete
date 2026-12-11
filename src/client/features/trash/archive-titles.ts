/**
 * 归档窗口补读的**纯函数**（无 React、无 remote）：按 id 合并补回来的标题 / label，算出下一块要补哪些行。
 *
 * 两条口径：
 * - **不拿空串盖名**：非冷行只填空格；冷行的标题是 predecessor 回退值，非空补丁覆盖它（「回来就地换名」）。
 * - **只补冷行**：`cold` 是服务端派生格（判据住 `isColdRow`）；已补过（`titles` 命中）或已问过（`requested`）的 id 不重复发。
 */
import { isColdRow, type ArchiveRowWire } from '../../../shared/wire.js'

/** 一行补回来的补丁（`title` 可为空串——空会话折出来就是没有标题；`label` 缺席 = 没有）。 */
export interface ArchiveTitlePatch {
  readonly title: string
  readonly label?: string | undefined
}

/** 把补丁合并进行集：冷行的非空补丁覆盖回退标题，其余只填空格；没变化时交回原行对象。 */
export function mergeArchiveTitles(
  rows: readonly ArchiveRowWire[] | null,
  titles: ReadonlyMap<string, ArchiveTitlePatch>,
): readonly ArchiveRowWire[] | null {
  if (rows === null || titles.size === 0) return rows
  return rows.map((row) => {
    const patch = titles.get(row.sessionId)
    if (patch === undefined) return row
    const title = patch.title !== '' && (row.title === '' || isColdRow(row)) ? patch.title : row.title
    const label = row.label === undefined && patch.label !== undefined ? patch.label : row.label
    if (title === row.title && label === row.label) return row
    return { ...row, title, ...(label === undefined ? {} : { label }) }
  })
}

/** 下一块要补的行：只取冷行、未补过、未问过，按行序前 `limit` 个（一块一个请求）。 */
export function nextFillChunk(
  rows: readonly ArchiveRowWire[],
  titles: ReadonlyMap<string, ArchiveTitlePatch>,
  requested: ReadonlySet<string>,
  limit: number,
): readonly string[] {
  const out: string[] = []
  for (const row of rows) {
    if (out.length >= limit) break
    if (!isColdRow(row)) continue
    if (titles.has(row.sessionId) || requested.has(row.sessionId)) continue
    out.push(row.sessionId)
  }
  return out
}
