/** Agent 写授权只限定本批的可操作范围，组语义与实际写入仍由原有动词负责。 */
import type { CoreDeps, DeleteDeps } from '../../deps.js'
import type { SubagentMember } from '../../adapters/ports/host-port.js'
import { bareSessionId } from '../domain/closure.js'
import { groupOf, indexGroups, visibleRoot } from '../trash/groups.js'
import type { TrashEntry } from '../trash/entry.js'
import { listTrashDirSessionIds } from '../trash/ledger.js'
import type { VerifiedDeleteScope } from './delete-groups.js'
import { groupRevisions, manifestSessionIds, strandedMembersFrom, unsharedDescendants } from './permanent-removal.js'

/** 只承载可交给模型的拒绝原因，不拼接宿主异常。 */
export class AgentScopeError extends Error {}
/** 单组命中调用者保护：查码预览可跳过该组，执行与审批路径仍按 AgentScopeError 整体拒绝。 */
class GroupScopeError extends AgentScopeError {}

type Operation = 'preview' | 'trash' | 'restore' | 'purge'
interface Target extends SubagentMember {
  readonly title: string
  readonly entryId?: string
  readonly generation?: string
  readonly deletedAt?: number
  readonly groupId?: string
  /** 清册行的目录字节（根与在册子会话有；盘上残留后代没有）——确认卡只读透传，不再量盘。 */
  readonly sizeBytes?: number
}
export interface AgentCall {
  readonly action: Operation
  readonly caller: string
  readonly ids: readonly string[]
  readonly signal: AbortSignal
}

function protectCaller(call: AgentCall, id: string): void {
  if (call.action !== 'preview' && bareSessionId(id.toLowerCase()) === bareSessionId(call.caller.toLowerCase())) {
    throw new GroupScopeError('不能操作当前会话或包含它的组，请在界面中手动处理')
  }
}

/** 审批前只读索引。入队后对账，移入按核准的成员执行，彻底删除按组版本校验。 */
export async function agentScope(deps: DeleteDeps, call: AgentCall, executing: boolean) {
  call.signal.throwIfAborted()
  const fromTrash = call.action === 'restore' || call.action === 'purge'
  const rows = fromTrash ? await (executing ? deps.ledger.list('write') : deps.ledger.raw()) : []
  return scopeFromRows(deps, call, rows)
}

/** 调用方给的会话 ID 里哪些已在回收站；清册行与回收站目录都算，两边按 bareSessionId 归一（两代宿主写法通用）。 */
export async function trashedSessionIdsOf(deps: CoreDeps, ids: readonly string[]): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return new Set()
  const [rows, dirIds] = await Promise.all([deps.ledger.raw(), listTrashDirSessionIds(deps.fs, deps.home)])
  const trashed = new Set(manifestSessionIds(rows))
  for (const sessionId of dirIds) trashed.add(bareSessionId(sessionId))
  return new Set(ids.filter((id) => trashed.has(bareSessionId(id))))
}

/** 查码只持有 core 读面；带清单的手动操作复核同一批成员，并把限定过的依赖交还给原写路径。 */
export async function scopeFromRows<D extends CoreDeps>(
  deps: D,
  call: AgentCall,
  rows: readonly TrashEntry[],
  options?: { readonly skipInvalidGroups?: boolean },
) {
  const { action, ids, signal } = call
  signal.throwIfAborted()
  const fromTrash = action === 'restore' || action === 'purge'
  const index = indexGroups(rows)
  const groups = ids.map((id) => {
    const group = groupOf(index, id)
    if (group.length && !index.byId.has(id)) {
      throw new AgentScopeError('父条目已不存在，请重新查询清单并选择现有条目')
    }
    return group
  })
  const parents = fromTrash ? groups.flat().map((row) => row.sessionId) : ids
  if (!fromTrash) for (const id of ids) protectCaller(call, id)
  const read =
    action === 'restore' || parents.length === 0
      ? ({ available: true, value: {} } as const)
      : await deps.host.subagentMembersOf(parents)
  if (!read.available || (action !== 'restore' && parents.some((id) => !Object.hasOwn(read.value, id)))) {
    throw new AgentScopeError('无法核对关联子会话，已停止操作')
  }
  const children: Record<string, readonly SubagentMember[]> =
    action === 'purge' ? await unsharedDescendants(deps, read.value, undefined, signal) : read.value
  const known = manifestSessionIds(rows)
  const projects = new Map<string, string | undefined>()
  const titles = new Map<string, string>()
  const targets: { id: string; members: Target[] }[] = []
  const purges: { id: string; entries: readonly TrashEntry[]; members: readonly SubagentMember[] }[] = []
  for (const [i, id] of ids.entries()) {
    signal.throwIfAborted()
    const group = groups[i] ?? []
    const members: Target[] = []
    try {
      if (fromTrash) {
        for (const row of group) {
          protectCaller(call, row.sessionId)
          members.push(entryTarget(row, visibleRoot(index, row).id))
        }
      } else {
        const projectDir = await deps.host.projectDirOf(id)
        projects.set(id, projectDir)
        if (projectDir !== undefined) {
          const title = await deps.host.titleOf(id)
          titles.set(id, title)
          members.push({ sessionId: id, projectDir, title })
        } else {
          // 缺失的组根（preview / trash）不能用残留子会话补位，也不把这些子会话的标题带入审批。
          targets.push({ id, members })
          continue
        }
      }
      const kids = fromTrash
        ? strandedMembersFrom(
            children,
            known,
            group.map((row) => row.sessionId),
          )
        : (children[id] ?? [])
      for (const kid of kids) {
        protectCaller(call, kid.sessionId)
        const title = await deps.host.titleOf(kid.sessionId)
        titles.set(kid.sessionId, title)
        members.push({
          sessionId: kid.sessionId,
          projectDir: kid.projectDir,
          title,
        })
      }
      if (action === 'purge') purges.push({ id, entries: group, members: kids })
    } catch (error) {
      if (options?.skipInvalidGroups && error instanceof GroupScopeError) continue
      throw error
    }
    targets.push({ id, members })
  }
  const purgeRevisions = action === 'purge' ? await groupRevisions(deps, purges) : undefined
  signal.throwIfAborted()
  const verifiedDelete: VerifiedDeleteScope | undefined =
    action === 'trash' ? { members: children, projects, titles } : undefined
  return {
    targets: purgeRevisions
      ? targets.map((target) => {
          const purgeRevision = purgeRevisions.get(target.id)
          if (!purgeRevision) throw new AgentScopeError('无法核实彻底删除范围')
          return { ...target, purgeRevision }
        })
      : targets,
    verified: {
      ...(purgeRevisions === undefined ? {} : { purgeRevisions }),
      ...(verifiedDelete === undefined ? {} : { verifiedDelete }),
    },
    // 写链内沿用已对账的清册。宿主语料可能在附件扫描期间改变，执行器须能读到最新关系。
    scoped: fromTrash
      ? ({
          ...deps,
          ledger: { ...deps.ledger, list: () => Promise.resolve([...rows]) },
        } satisfies CoreDeps)
      : deps,
  }
}

function entryTarget(row: TrashEntry, groupId: string): Target {
  const { sessionId, id, projectDir, title, deletedAt, sizeBytes } = row
  return {
    sessionId,
    entryId: id,
    groupId,
    projectDir,
    title,
    deletedAt,
    sizeBytes,
    ...(row.generation === undefined ? {} : { generation: row.generation }),
  }
}
