/** Agent 写授权只限定本批的可操作范围，组语义与实际写入仍由原有动词负责。 */
import type { CoreDeps, DeleteDeps } from '../../deps.js'
import type { HostIdentityPort, SubagentMember } from '../../adapters/ports/host-port.js'
import { bareSessionId } from '../domain/closure.js'
import { groupOf, indexGroups, visibleRoot } from '../trash/groups.js'
import type { TrashEntry } from '../trash/entry.js'
import { manifestSessionIds, strandedMembersFrom } from './permanent-removal.js'

/** 只承载可交给模型的拒绝原因，不拼接宿主异常。 */
export class AgentScopeError extends Error {}
/** 单组越界或命中调用者保护：查码预览可跳过该组，执行与审批路径仍按 AgentScopeError 整体拒绝。 */
class GroupScopeError extends AgentScopeError {}

type Operation = 'preview' | 'trash' | 'restore' | 'purge'
interface Target extends SubagentMember {
  readonly title: string
  readonly entryId?: string
  readonly deletedAt?: number
  readonly workspaceId?: string
  readonly groupId?: string
}
export interface AgentCall {
  readonly action: Operation
  readonly caller: string
  readonly workspace: string
  readonly ids: readonly string[]
  readonly signal: AbortSignal
}

function protectCaller(call: AgentCall, id: string): void {
  if (call.action !== 'preview' && bareSessionId(id.toLowerCase()) === bareSessionId(call.caller.toLowerCase())) {
    throw new GroupScopeError('不能操作当前会话或包含它的组，请在界面中手动处理')
  }
}

const outside = () => new AgentScopeError('目标不属于调用会话的工作区，请在界面中手动处理')
const groupOutside = () => new GroupScopeError('目标不属于调用会话的工作区，请在界面中手动处理')

/** 解析 Agent 授权用的工作区：优先直查账本，未归账时仅沿 `origin === 'subagent'` 的 `parentSession`
 *  链回溯到已归账祖先（防环）。普通未归账会话、缺失祖先或环一律回 `undefined`（fail-closed）。 */
export async function resolveAgentWorkspace(
  host: Pick<HostIdentityPort, 'workspaceOf' | 'subagentParentOf'>,
  sessionId: string,
): Promise<string | undefined> {
  const seen = new Set<string>()
  let current = sessionId
  while (current.length > 0) {
    const bare = bareSessionId(current)
    if (seen.has(bare)) return undefined
    seen.add(bare)
    const direct = await host.workspaceOf(current)
    if (direct !== undefined) return direct
    const parent = await host.subagentParentOf(current)
    if (parent === undefined) return undefined
    current = parent
  }
  return undefined
}

/** 审批前只读索引。进入写队列后先对账，复核用的清册与后代闭包直接交给写动词，不让二次查询扩大范围。 */
export async function agentScope(deps: DeleteDeps, call: AgentCall, executing: boolean) {
  call.signal.throwIfAborted()
  const fromTrash = call.action === 'restore' || call.action === 'purge'
  const rows = fromTrash ? await (executing ? deps.ledger.list() : deps.ledger.raw()) : []
  return scopeFromRows(deps, call, rows)
}

/** 查码只持有 core 读面；带清单的手动操作复核同一批成员，并把限定过的依赖交还给原写路径。 */
export async function scopeFromRows<D extends CoreDeps>(
  deps: D,
  call: AgentCall,
  rows: readonly TrashEntry[],
  manualIds: readonly string[] = [],
  options?: { readonly skipInvalidGroups?: boolean },
) {
  const { action, caller, ids, workspace, signal } = call
  signal.throwIfAborted()
  const fromTrash = action === 'restore' || action === 'purge'
  const index = indexGroups(rows)
  // 用户另行手选的行只参与本批子会话快照，目标复核和工具返回仍仅遍历 ids。
  const groups = [...ids, ...manualIds].map((id) => {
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
  const children: Record<string, readonly SubagentMember[]> = read.value
  const known = manifestSessionIds(rows)
  const projects = new Map<string, string | undefined>()
  const targets: { id: string; members: Target[] }[] = []
  for (const [i, id] of ids.entries()) {
    signal.throwIfAborted()
    const group = groups[i] ?? []
    const members: Target[] = []
    const root = index.byId.get(id)
    try {
      if (fromTrash) {
        if (group.length && root?.workspaceId !== workspace) throw groupOutside()
        for (const row of group) {
          protectCaller(call, row.sessionId)
          if (row.workspaceId ? row.workspaceId !== workspace : row.projectDir !== root?.projectDir)
            throw groupOutside()
          members.push(entryTarget(row, visibleRoot(index, row).id))
        }
      } else {
        const projectDir = await deps.host.projectDirOf(id)
        projects.set(id, projectDir)
        if (projectDir !== undefined) {
          if ((await resolveAgentWorkspace(deps.host, id)) !== workspace) throw groupOutside()
          members.push({ sessionId: id, projectDir, title: await deps.host.titleOf(id) })
        } else if (action === 'preview') {
          // 缺失的组根不能用残留子会话补位，也不把这些子会话的标题带入审批。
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
        const owner = await resolveAgentWorkspace(deps.host, kid.sessionId)
        if (owner ? owner !== workspace : kid.projectDir !== members[0]?.projectDir) throw groupOutside()
        members.push({
          sessionId: kid.sessionId,
          projectDir: kid.projectDir,
          title: await deps.host.titleOf(kid.sessionId),
        })
      }
    } catch (error) {
      if (options?.skipInvalidGroups && error instanceof GroupScopeError) continue
      throw error
    }
    targets.push({ id, members })
  }
  if ((await resolveAgentWorkspace(deps.host, caller)) !== workspace) throw outside()
  signal.throwIfAborted()
  return {
    targets,
    scoped: {
      ...deps,
      ledger: fromTrash ? { ...deps.ledger, list: () => Promise.resolve([...rows]) } : deps.ledger,
      host: {
        ...deps.host,
        // 禁用会重取语料的批级快照优化，批驱动仍用同一份子会话闭包做并发分组。
        batchSessionSnapshot: () => Promise.resolve({ status: 'cache-missing' } as const),
        subagentMembersOf: () => Promise.resolve({ available: true, value: children } as const),
        projectDirOf: (id: string) =>
          projects.has(id) ? Promise.resolve(projects.get(id)) : deps.host.projectDirOf(id),
      },
    } satisfies CoreDeps,
  }
}

function entryTarget(row: TrashEntry, groupId: string): Target {
  const { sessionId, id, projectDir, title, deletedAt, workspaceId } = row
  return { sessionId, entryId: id, groupId, projectDir, title, deletedAt, workspaceId }
}
