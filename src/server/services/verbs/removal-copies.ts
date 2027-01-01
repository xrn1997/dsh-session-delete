import type { RemovalDeps } from '../../deps.js'
import { failureText, verbErrorText } from '../../errors.js'
import { bareSessionId, sessionIdShapes } from '../domain/closure.js'
import { sessionIdCandidatesOfTrashDirName, trashRootOf } from '../trash/entry.js'
import { listSessionDirs, purgeChanged, type RemovalPlan } from './removal-plan.js'

/** 同一 ID 可在其它项目或另一代条目中出现。核对清册和两层目录名，不打开历史日志。 */
export async function removalCopies(deps: RemovalDeps) {
  const trash = new Map<string, Set<string>>()
  const root = trashRootOf(deps.home)
  if (await deps.ledger.rootPresent()) {
    // 手工搬入的目录段可能与日志头不同。只合并实存目录，避免摘行失败时幽灵行遮蔽离场。
    const rows = new Map((await deps.ledger.raw()).map((entry) => [entry.id, entry.sessionId]))
    for (const name of await deps.fs.listDirs(root)) {
      const ids = sessionIdCandidatesOfTrashDirName(name)
      const recorded = rows.get(name)
      if (recorded) ids.push(recorded)
      for (const id of ids) {
        const key = bareSessionId(id)
        const paths = trash.get(key) ?? new Set<string>()
        paths.add(name)
        trash.set(key, paths)
      }
    }
  }
  const sessions = await listSessionDirs(deps)
  const live = (id: string) => sessionIdShapes(id).some((shape) => deps.host.hasLiveCopy(shape))
  return {
    /** 仍有活动原件或另一份回收站条目时保留宿主状态与缓存；后代归属冲突由计划阶段与 `strandedGuard` 按父精确拦截。 */
    retained(plan: RemovalPlan) {
      const retained = new Set<string>()
      const targets = new Set(plan.trash.map((row) => row.entry.id))
      for (const { entry } of plan.trash) {
        const key = bareSessionId(entry.sessionId)
        if (sessions.has(key) || live(key)) retained.add(key)
        for (const id of trash.get(key) ?? []) if (!targets.has(id)) retained.add(key)
      }
      for (const member of plan.members) {
        const key = bareSessionId(member.sessionId)
        if (live(key)) {
          throw verbErrorText(
            'live',
            failureText('session-running', { id: member.sessionId }),
            `会话仍在内存中，请先关闭后重试：${member.sessionId}`,
          )
        }
        const conflict = () =>
          plan.kind === 'orphan'
            ? verbErrorText(
                'not-found',
                failureText('session-missing', { id: member.sessionId }),
                `无主子会话范围已变化，请重新检查：${member.sessionId}`,
              )
            : purgeChanged()
        if (trash.has(key)) throw conflict()
        for (const path of sessions.get(key) ?? []) if (path !== member.dir) throw conflict()
      }
      return retained
    },
    present(id: string) {
      const key = bareSessionId(id)
      return sessions.has(key) || trash.has(key) || live(id)
    },
  }
}
export type ReadRemovalCopies = () => ReturnType<typeof removalCopies>
