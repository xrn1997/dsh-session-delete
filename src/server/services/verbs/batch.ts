/**
 * 「这一批」的对外入口：`POST /apply` 的落点与动作分派。
 * 批驱动按动作分在 `delete-session.ts` / `restore-session.ts` / `batch-purge.ts`，共享件在 `batch-shared.ts`；本文件只保留
 * 进度生命周期、纯读的 `count` 与幂等的 `unarchive`，并把其余公开面原样再导出。
 */
import { writeProgress } from './write-progress.js'
import type { AttachmentScopeOption, CoreDeps, DeleteDeps } from '../../deps.js'
import type { ApplyAction, FilterMoveGuard } from '../../../shared/routes.js'
import type { ApplyOutcome } from '../../../shared/wire.js'
import { forEachId, success, unique } from './batch-shared.js'
import { applyDelete } from './delete-session.js'
import { applyRestore } from './restore-session.js'
import { checkBindings } from './integration-admission.js'
import { applyOrphanClean, applyPurge } from './batch-purge.js'
import type { VerifiedDeleteScope } from './delete-groups.js'

export { createSessionCarried, preAdjudicateSession } from './batch-shared.js'
export type { SessionBatchCarried, SessionClaim, SessionPreClaim, StatsOutcome } from './batch-shared.js'
export { runOrphanBatch, runPurgeBatch } from './batch-purge.js'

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
}

/** `POST /apply` 的落点：进度记录的 begin/finish 包在最外层；`count` 是纯读、不 begin。 */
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
        return await applyDelete(deps, wanted, {
          ...(options.filterGuard === undefined ? {} : { filterGuard: options.filterGuard }),
          ...(options.verifiedDelete === undefined ? {} : { verifiedScope: options.verifiedDelete }),
        })
      case 'restore':
        return await applyRestore(deps, wanted)
      case 'purge':
        return await applyPurge(deps, wanted)
      case 'orphan-clean':
        return await applyOrphanClean(deps, wanted)
      case 'unarchive':
        return await applyUnarchive(deps, wanted)
    }
  } finally {
    writeProgress.finish()
  }
}
