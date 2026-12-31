/** 彻底删除只附上可选预览。只有另行确认的请求能执行清理，两次操作均在分发器写队列中。 */
import type { SegmentNoteCleanupWire, SegmentNotesWire } from '../../../shared/wire.js'
import { hasNotesDirectory, integrationStamp, verifySegmentNote } from '../../adapters/integrations/index.js'
import type { CoreDeps, RemovalDeps } from '../../deps.js'
import { bareSessionId, sessionIdShapes } from '../domain/closure.js'
import type { TrashEntry } from '../trash/entry.js'
import { externalPresenceMonitor } from '../trash/external-sessions.js'
import { integrationSnapshot } from '../trash/integrations.js'
import { integrationChanged } from '../trash/integration-changed.js'
import { assertNoLive } from '../trash/live-admission.js'

/** 仅当这批已成功删除的条目同属一段对话，且其他段确实缺席时，在回执里提示一次。
 * 读不到预览不改变会话删除结果。跨对话批量和清空后的残留仍能在「其他」逐组确认。 */
export async function remainingSegmentNotes(deps: CoreDeps, rows: readonly TrashEntry[], ids: readonly string[]) {
  if (!ids.length || !(await hasNotesDirectory(deps.home))) return
  const wanted = new Set(ids)
  const deleted = new Set(rows.filter((row) => wanted.has(row.id)).map((row) => bareSessionId(row.sessionId)))
  if (deleted.size !== wanted.size) return
  const { notePlans } = await integrationSnapshot(deps, await deps.ledger.raw(), { mode: 'notes' })
  for (const plan of notePlans?.values() ?? []) {
    if (plan.members.filter((id) => deleted.has(bareSessionId(id))).length === deleted.size) return plan.preview
  }
  return undefined
}

export async function cleanSegmentNotes(
  deps: RemovalDeps,
  target: Pick<SegmentNotesWire, 'groupId' | 'revision'>,
): Promise<SegmentNoteCleanupWire> {
  const external = await externalPresenceMonitor(deps.home)
  const { notePlans, stamp } = await integrationSnapshot(deps, await deps.ledger.raw(), { mode: 'notes' })
  const plan = notePlans?.get(target.groupId)
  if (!plan || plan.preview.revision !== target.revision) throw integrationChanged()
  const members = new Set(plan.members.map(bareSessionId))
  if ((await external.verify()).some((id) => members.has(bareSessionId(id)))) throw integrationChanged()
  const liveIds = plan.members.flatMap(sessionIdShapes)
  await assertNoLive(deps.host, liveIds)

  // 中途换索引、重装、会话重新出现或文件变化就停。已删文件不能回滚，回执只计实际完成的部分。
  // 已在循环前通过全量外部身份复核，逐份循环只复核外部容器目录结构变化，避免对无关外部日志做 O(N×M) lstat。
  const result = { removed: 0, freedBytes: 0 }
  for (const note of plan.files) {
    try {
      const [current] = await Promise.all([
        integrationStamp(deps.home),
        plan.verifyLocal(),
        external.verifyContainers(),
        result.removed ? assertNoLive(deps.host, liveIds) : Promise.resolve(),
      ])
      // 归属与活动复核可能耗时很长。等它们完成后再核对即将删除的这一份，防止同名替换。
      if (current !== stamp || !(await verifySegmentNote(deps.home, note))) break
      await deps.fs.removeFile(note.path)
      result.removed++
      result.freedBytes += note.size
    } catch {
      break
    }
  }
  return result
}
