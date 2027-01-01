import type { CoreDeps } from '../../deps.js'
import { bareSessionId } from '../domain/closure.js'
import { mapLimit } from '../domain/map-limit.js'
import { trashHeader } from '../trash/ledger.js'
import { DIRECTORY_CONCURRENCY, type PlannedTrashRow } from './removal-plan.js'

/** 清册将多代后代都记在组根下。日志头只能给已确认的同组成员排序，不能扩大范围。
 * 老日志或损坏日志缺少直接父关系或出现环时，仍保证所有在册孩子先于组根。 */
export async function trashRemovalOrder(deps: CoreDeps, rows: readonly PlannedTrashRow[]) {
  const roots: PlannedTrashRow[] = []
  const kids: PlannedTrashRow[] = []
  const groups = new Map<string, Map<string, PlannedTrashRow>>()
  for (const row of rows) {
    const group = row.entry.parentEntryId
    if (group === undefined) {
      roots.push(row)
      continue
    }
    const members = groups.get(group) ?? new Map<string, PlannedTrashRow>()
    members.set(bareSessionId(row.entry.sessionId), row)
    groups.set(group, members)
    kids.push(row)
  }
  const parentOf = new Map<PlannedTrashRow, PlannedTrashRow>()
  const children = new Map<PlannedTrashRow, number>()
  await mapLimit(kids, DIRECTORY_CONCURRENCY, async (row) => {
    const members = groups.get(row.entry.parentEntryId ?? '')
    if (!members || members.size < 2 || row.identity === undefined) return
    const head = await trashHeader(deps.fs, row.dir)
    if (head?.id !== row.entry.sessionId || typeof head.parentSession !== 'string') return
    const parent = members.get(bareSessionId(head.parentSession))
    if (!parent || parent === row) return
    parentOf.set(row, parent)
    children.set(parent, (children.get(parent) ?? 0) + 1)
  })
  const ordered = [...kids].reverse().filter((row) => !children.has(row))
  for (const row of ordered) {
    const parent = parentOf.get(row)
    if (!parent) continue
    const n = (children.get(parent) ?? 0) - 1
    children.set(parent, n)
    if (!n) ordered.push(parent)
  }
  if (ordered.length !== kids.length) {
    const seen = new Set(ordered)
    for (const row of [...kids].reverse()) if (!seen.has(row)) ordered.push(row)
  }
  return [...ordered, ...roots]
}
