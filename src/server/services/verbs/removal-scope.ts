/** 清册作用域按组认领目标，成功后收缩视图。失败组仍可在第二轮认领，物理删除与补偿归执行器。 */
import type { TrashEntry } from '../trash/entry.js'
import { createShrinkingView, type GroupClaim, type IdGroupClaim } from '../trash/groups.js'
import type { ScopedRemovalDeps } from '../../deps.js'
import type { AttachmentCleanupWire } from '../../../shared/wire.js'
import { rollbackReason, withRollbackFailures } from '../../errors.js'
import { beginBatchAttachmentCleanup, type BatchAttachmentSettlement } from '../trash/attachments.js'
import { writeProgress } from './write-progress.js'
import { planEmpty, type RemovalPlan } from './removal-plan.js'
import { executeRemoval, removalFailure, type RemovalExecutor, type RemovalStats } from './removal-execute.js'

export interface TrashScope {
  /** 一批 id 的输入序预裁决：`fresh` 带整组；carried / absent 没有组可交（判别联合不给误用的机会）。 */
  claimAll(ids: readonly string[]): readonly IdGroupClaim[]
  /** 单条按当前视图裁决（第二波补跑用：实况为准，不拿预裁决结果当答案）。 */
  claim(id: string): GroupClaim
  /** 整批开始时这条 id 所属的组（挂起条目的附件扫描用，不随执行期收缩）。 */
  originalGroup(id: string): readonly TrashEntry[]
  /** 把这一组的计划递交给执行器；**成功才**收缩视图（收缩面 = 计划里真删的行，不二次扩组）。 */
  runGroup(plan: RemovalPlan): Promise<RemovalStats>
  /** 清空：全部行当一组递进执行器；成功收缩到底（同一作用域再 claimAll 走 carried 幂等）。 */
  purgeAll(plan: RemovalPlan): Promise<RemovalStats>
}

export function createTrashScope(rows: readonly TrashEntry[], execute: RemovalExecutor): TrashScope {
  // 收缩视图的**实例**留在这份作用域里、不外露：唯一观察面是后续 `claimAll` 看见的当前视图。
  const view = createShrinkingView(rows)

  return {
    // 演化循环不在这里再抄一份：同批判据的唯一家住 `createShrinkingView` 的 `claimAll`（id 同条交回，不按下标配对）。
    claimAll: (ids) => view.claimAll(ids),
    claim: (id) => view.claim(id),
    originalGroup: (id) => view.originalGroup(id),
    runGroup: async (plan) => {
      const stats = await execute(plan)
      // 只摘掉本次计划实际删除的条目行：先子后父且子失败时，parent 自己的计划不含 kid，不能二次整组收缩误抹未删子。
      view.takeRows(plan.trash.map((row) => row.entry.id))
      return stats
    },
    purgeAll: async (plan) => {
      const stats = await execute(plan)
      view.takeAll()
      return stats
    },
  }
}

/** 清空返回整站读数和批尾附件合计。 */
export interface EmptyBatchResult {
  readonly removed: number
  readonly freedBytes: number
  readonly attachments: AttachmentCleanupWire
}

export async function runEmptyBatch(
  deps: ScopedRemovalDeps,
  rows: readonly TrashEntry[],
  revision: string,
): Promise<EmptyBatchResult> {
  // 清空一趟也报进度：身份就是当时那些行的 id、总数 = 当时行数，落定必回 idle。
  writeProgress.begin(
    'empty',
    rows.map((row) => row.id),
    rows.length,
  )
  try {
    const scope = createTrashScope(rows, (plan) =>
      executeRemoval(deps, plan, { onRowDone: () => writeProgress.advance() }),
    )
    const plan = await planEmpty(deps, rows, revision)
    const attachments = await beginBatchAttachmentCleanup(deps, [{ id: 'empty', dirs: plan.attachmentDirs }], {
      onStart: () => writeProgress.step('attachments'),
    })
    const outcome = await scope.purgeAll(plan).then(
      (stats) => ({ ok: true as const, stats }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    let settled: BatchAttachmentSettlement
    try {
      settled = await attachments.settle([{ id: 'empty', verdict: outcome.ok ? 'ok' : 'failed' }])
    } catch (tailError) {
      if (outcome.ok) throw removalFailure(tailError, outcome.stats)
      throw withRollbackFailures(outcome.error, [rollbackReason('附件尾失败', tailError)])
    }
    if (!outcome.ok) throw outcome.error
    return { removed: outcome.stats.removed, freedBytes: outcome.stats.freedBytes, attachments: settled.total }
  } finally {
    writeProgress.finish()
  }
}
