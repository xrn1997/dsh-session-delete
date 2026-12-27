import { applyActions } from '../../src/server/services/verbs/batch.js'
import { loadOrphanGroups, reportOrphans } from '../../src/server/services/verbs/orphan-subagents.js'
import { bareSessionId } from '../../src/server/services/domain/closure.js'
import { pick } from './fixture.js'
import type { CoreDeps, DeleteDeps } from '../../src/server/deps.js'
import { groupOf, indexGroups } from '../../src/server/services/trash/groups.js'
import { planGroups } from '../../src/server/services/verbs/permanent-removal.js'

/** 用与列表相同的读数确认范围。批驱动的重试场景也可以单独提交子条目。 */
export async function confirmedRevisions(deps: CoreDeps, ids: readonly string[]) {
  const rows = await deps.ledger.raw()
  const index = indexGroups(rows)
  const groups = [...new Set(ids)].flatMap((id) => {
    const [root, ...kids] = groupOf(index, id)
    return root ? [{ root, kids }] : []
  })
  const plans = await planGroups(deps, rows, groups)
  return new Map(
    plans.map(({ root, purgeRevision }) => {
      if (purgeRevision === null) throw new Error(`无法核实 ${root.id}`)
      return [root.id, purgeRevision]
    }),
  )
}

/** 支持同一根的带前缀和无前缀两种写法。 */
export async function cleanOrphans(deps: DeleteDeps, ids: readonly string[]) {
  const report = reportOrphans(await loadOrphanGroups(deps, await deps.ledger.raw()))
  const roots = report.roots.map(bareSessionId)
  const purgeRevisions = new Map(ids.map((id) => [id, pick(report.purgeRevisions, roots.indexOf(bareSessionId(id)))]))
  return applyActions(deps, 'orphan-clean', ids, { purgeRevisions })
}
