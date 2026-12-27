/** 列表、预览、Agent 审批与实际删除共用的组版本。只在未测量时读目录身份，不遍历目录内容。 */
import { createHash } from 'node:crypto'
import type { CoreDeps } from '../../deps.js'
import type { SubagentMember } from '../../adapters/ports/host-port.js'
import { failureText, verbErrorText } from '../../errors.js'
import { mapLimit } from '../domain/map-limit.js'
import { entryWire, sessionDirForId, trashDirOf, type TrashEntry } from '../trash/entry.js'
import type { RemovalPlan } from './removal-plan.js'

export const DIRECTORY_CONCURRENCY = 8

/** 浏览器只持有不透明的组版本。条目换代、成员变化和同路径换目录都要重新确认。 */
function purgeRevision(rows: readonly TrashEntry[], dirs: ReadonlyMap<string, string | undefined>): string {
  const entries = rows.map((row) => JSON.stringify([row.generation, entryWire(row)])).sort()
  const identities = Array.from(dirs, (pair) => JSON.stringify(pair)).sort()
  return createHash('sha256')
    .update(JSON.stringify([entries, identities]))
    .digest('base64url')
}

/** 将同一份清单的组版本按集合核对。客户端只需原样交回一个版本，不随站内条目数增长。 */
export function listRevision(revisions: (string | null)[]): string | null {
  if (revisions.includes(null)) return null
  return createHash('sha256').update(JSON.stringify(revisions.sort())).digest('base64url')
}

export function purgeChanged() {
  return verbErrorText('not-found', failureText('purge-changed'), '回收站内容或关联子会话已变化，请重新核对')
}

export function plannedDirectories(plan: RemovalPlan) {
  return new Map([...plan.trash, ...plan.members].map((row) => [row.dir, row.identity]))
}

export function checkPurgeRevision(plan: RemovalPlan, expected: string | undefined): void {
  if (
    plan.trash.some((row) => row.identity === undefined) ||
    purgeRevision(
      plan.trash.map((row) => row.entry),
      plannedDirectories(plan),
    ) !== expected
  )
    throw purgeChanged()
}

export function groupPaths(home: string, entries: readonly TrashEntry[], members: readonly SubagentMember[]) {
  return {
    entries,
    trash: entries.map((entry) => trashDirOf(entry.id, home)),
    members: members.map((member) => sessionDirForId(member.projectDir, member.sessionId, home)),
  }
}

type GroupPaths = ReturnType<typeof groupPaths>

export async function directoryIdentities(deps: CoreDeps, groups: readonly GroupPaths[], unreadable?: Set<string>) {
  const dirs = new Set(groups.flatMap((group) => [...group.trash, ...group.members]))
  return new Map(
    await mapLimit([...dirs], DIRECTORY_CONCURRENCY, async (dir) => {
      try {
        return [dir, await deps.fs.dirIdentity(dir)] as const
      } catch (error) {
        if (!unreadable) throw error
        unreadable.add(dir)
        return [dir, undefined] as const
      }
    }),
  )
}

export function versionOf(group: GroupPaths, identities: ReadonlyMap<string, string | undefined>) {
  const members = group.members.filter((dir) => identities.get(dir) !== undefined)
  const dirs = new Map([...group.trash, ...members].map((dir) => [dir, identities.get(dir)]))
  return { purgeRevision: purgeRevision(group.entries, dirs), strandedCount: members.length }
}

/** Agent 复用已经过调用者保护的同一批成员，审批前和入队后均使用与列表相同的判据。 */
export async function groupRevisions(
  deps: CoreDeps,
  targets: readonly { id: string; entries: readonly TrashEntry[]; members: readonly SubagentMember[] }[],
) {
  const groups = targets.map(({ id, entries, members }) => ({ id, ...groupPaths(deps.home, entries, members) }))
  const identities = await directoryIdentities(deps, groups)
  return new Map(groups.map((group) => [group.id, versionOf(group, identities).purgeRevision]))
}
