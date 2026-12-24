/**
 * 清册作用域：purge 这条写路径的「拿目标」owner。快照与收缩视图实例留在本模块、不外露。
 * 计划与执行分别在 `removal-plan.ts` / `removal-execute.ts`。
 */
import type { TrashEntry } from '../trash/entry.js'
import { createShrinkingView, type GroupClaim, type IdGroupClaim } from '../trash/groups.js'
import type { ScopedRemovalDeps } from '../../deps.js'
import type { AttachmentCleanupWire } from '../../../shared/wire.js'
import { rollbackReason, withRollbackFailures } from '../../errors.js'
import { beginBatchAttachmentCleanup, type BatchAttachmentSettlement } from '../trash/attachments.js'
import { writeProgress } from './write-progress.js'
import { planTrashRemoval, type RemovalPlan } from './removal-plan.js'
import { executeRemoval, type RemovalExecutor, type RemovalStats } from './removal-execute.js'

/**
 * **清册作用域**：purge 这条写路径的「拿目标」owner。调用方交进一份清册快照（报告与 orphan-clean 入口不经作用域），
 * 快照与**收缩视图实例**从此归本模块、**不外露**（持有机制住 `createShrinkingView`，判据仍住 `groups.ts`）。
 *
 * 批驱动面三件（一次批一扫的批驱动序第一步与执行步）：`claimAll` **输入序预裁决**——fresh 带整组 / carried / absent，
 * 演化循环住 `createShrinkingView` 的 `claimAll`（唯一一份，与 restore 的同批判据同一个家）；`runGroup` **只执行**
 * 一组的计划（计划由批驱动先做：一次批一扫要吃全部组的 `attachmentDirs`），**成功才**收缩视图——失败视图不动、
 * 下一轮还能认领（第二波补跑的前提）；`purgeAll` 全量一组只执行（批尾由 `/empty` 行驱动接）。
 *
 * 彻底删除：这里只做两件事——拿目标、把计划交给执行器；删的能力**不在这个作用域手里**（执行器由调用方按调用点注入，
 * 作用域连 `removeDir` 都够不着）。量目录、筛盘上后代、活体准入与「先退归档集、再摘账本、最后删目录」的顺序都住
 * `removal-plan.ts` / `removal-execute.ts`，别在这里再长出一段手写步骤。
 * **不做回滚**：目录删掉就没有退回去这回事；带部分计数的 `details` 回执只属于 `orphan-clean`。
 * 附件读数不在这一层：那是批级附件句柄（`beginBatchAttachmentCleanup`）的读数，由批驱动合成进逐条回执——carried 幂等回执
 * **不带** `attachments`，那一趟没有读数，缺席与 0 是两件事。
 */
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

/** `/empty` 的聚合回执（不按条回）：清掉的条数与字节 + 批尾附件读数。 */
export interface EmptyBatchResult {
  readonly removed: number
  readonly freedBytes: number
  readonly attachments: AttachmentCleanupWire
}

export async function runEmptyBatch(deps: ScopedRemovalDeps, rows: readonly TrashEntry[]): Promise<EmptyBatchResult> {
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
    const plan = await planTrashRemoval(deps, rows, rows)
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
      throw outcome.ok ? tailError : withRollbackFailures(outcome.error, [rollbackReason('附件尾失败', tailError)])
    }
    if (!outcome.ok) throw outcome.error
    return { removed: outcome.stats.removed, freedBytes: outcome.stats.freedBytes, attachments: settled.total }
  } finally {
    writeProgress.finish()
  }
}
