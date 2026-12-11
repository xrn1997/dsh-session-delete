/**
 * 高亮切片：把一段文字与它的命中区间切成 React 片段，命中段包 `<mark>`。
 *
 * 坐标口径：`ranges` 是**这段文字自己的 UTF-16 码元下标**（Node 半在切好的摘录上重算后过线，见
 * `src/server/services/trash/search-text.ts` 的开窗口径），所以这里直接按 `.slice` 切，不做任何偏移换算。
 *
 * 尽调上只做一件事：把区间按序、去重叠、夹进边界。上游已经保证有序不重叠，这一层仍然兜住——
 * 一份坏数据不该让渲染切出互相吞并的片段（那会静默丢字）。
 */
import type { ReactNode } from 'react'

/** 一处命中区间：`[start, end)`。 */
export type HighlightRange = readonly [number, number]

export function highlight(text: string, ranges: readonly HighlightRange[]): ReactNode[] {
  if (ranges.length === 0) return [text]
  const pieces: ReactNode[] = []
  let cursor = 0
  let key = 0
  for (const [rawStart, rawEnd] of ranges) {
    const start = Math.max(cursor, Math.min(rawStart, text.length))
    const end = Math.max(start, Math.min(rawEnd, text.length))
    if (end <= start) continue
    if (start > cursor) pieces.push(text.slice(cursor, start))
    pieces.push(
      <mark key={`hit-${String(key)}`} data-dsh-session-delete="search-hit">
        {text.slice(start, end)}
      </mark>,
    )
    key += 1
    cursor = end
  }
  if (cursor < text.length) pieces.push(text.slice(cursor))
  return pieces
}
