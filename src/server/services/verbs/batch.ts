/** 批量动作分派与进度管理。各写路径维护自己的分组和执行策略。 */
import { writeProgress } from './write-progress.js'
import type { AttachmentScopeOption, CoreDeps, DeleteDeps } from '../../deps.js'
import { isIntegrationMoveGuard, type ApplyAction, type FilterMoveGuard } from '../../../shared/routes.js'
import type { TrashEntry } from '../trash/entry.js'
import type { ApplyOutcome } from '../../../shared/wire.js'
import { forEachId, success, unique } from './batch-shared.js'
import { applyDelete } from './delete-session.js'
import { applyIntegrationMigration } from './integration-migration.js'
import { applyRestore } from './restore-session.js'
import { checkBindings } from './integration-admission.js'
import { applyOrphanClean, applyPurge } from './batch-purge.js'
import type { VerifiedDeleteScope } from './delete-groups.js'

export { createSessionCarried, preAdjudicateSession } from './batch-shared.js'
export type { SessionBatchCarried, SessionClaim, SessionPreClaim, StatsOutcome } from './batch-shared.js'
export { runPurgeBatch } from './batch-purge.js'

/** 批量已选清单的子会话计数：一次问完整批（`subagentMembersOf` 本来就是批量口）。
 *  宿主口缺席按 0；真读失败则整次调用失败，浏览器半按"读不到"把整句不说。 */
async function applyCount(deps: CoreDeps, ids: readonly string[]): Promise<ApplyOutcome[]> {
  const wanted = unique(ids)
  const read = await deps.host.subagentMembersOf(wanted)
  return wanted.map((id) => success(id, 'count', read.available ? (read.value[id]?.length ?? 0) : 0))
}

/** 解除归档：逐 id 调宿主 `unarchiveSession`（未归档是幂等 no-op）；成功值固定 `1`。 */
async function applyUnarchive(deps: CoreDeps, ids: readonly string[]): Promise<ApplyOutcome[]> {
  return forEachId('unarchive', ids, async (sessionId) => {
    await checkBindings(deps, [sessionId])
    await deps.host.unarchive(sessionId)
    return 1
  })
}

export interface ApplyOptions {
  readonly filterGuard?: FilterMoveGuard
  readonly verifiedDelete?: VerifiedDeleteScope
  readonly purgeRevisions?: ReadonlyMap<string, string>
  readonly undoRevisions?: ReadonlyMap<string, string>
  /** Agent 或清单码在写队列内复核的清册快照，恢复与彻底删除直接沿用。 */
  readonly rows?: readonly TrashEntry[]
}

/** 仅写动作上报进度，整批结束后回到空闲状态。 */
export async function applyActions(
  deps: DeleteDeps & AttachmentScopeOption,
  action: ApplyAction,
  ids: readonly string[],
  options: ApplyOptions = {},
): Promise<ApplyOutcome[]> {
  const wanted = unique(ids)
  if (action === 'count') return await applyCount(deps, wanted)
  writeProgress.begin(action, wanted, wanted.length)
  try {
    switch (action) {
      case 'delete':
        if (options.filterGuard && isIntegrationMoveGuard(options.filterGuard))
          return await applyIntegrationMigration(deps, wanted, options.filterGuard)
        return await applyDelete(deps, wanted, {
          ...(options.filterGuard === undefined ? {} : { filterGuard: options.filterGuard }),
          ...(options.verifiedDelete === undefined ? {} : { verifiedScope: options.verifiedDelete }),
        })
      case 'restore':
        return await applyRestore(deps, wanted, options.undoRevisions, options.rows)
      case 'purge':
        return await applyPurge(deps, wanted, options.purgeRevisions, options.rows)
      case 'orphan-clean':
        return await applyOrphanClean(deps, wanted, options.purgeRevisions)
      case 'unarchive':
        return await applyUnarchive(deps, wanted)
    }
  } finally {
    writeProgress.finish()
  }
}
