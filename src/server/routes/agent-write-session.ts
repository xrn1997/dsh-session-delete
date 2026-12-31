/**
 * 从展开清册前一直监听到签发清单码或队列内核验完毕。提问不占写队列，
 * 调用方只负责展示范围并返回是否需要手动处理，不能替换写入时核对的快照。
 */
import { isDeepStrictEqual } from 'node:util'
import type { PurgeManualReason } from '../../shared/wire.js'
import type { DeleteDeps } from '../deps.js'
import { AgentScopeError, agentScope, type AgentCall } from '../services/verbs/agent-scope.js'
import type { ToolAccess } from './agent-contracts.js'
import type { AgentDispatcher } from './dispatch.js'

export type AgentWriteCall = Omit<AgentCall, 'action'> & { readonly action: 'trash' | 'restore' | 'purge' }
type Targets = Awaited<ReturnType<typeof agentScope>>['targets']

interface WriteRuntime {
  readonly dispatch: Pick<AgentDispatcher, 'watchEntries' | 'issueSelection' | 'applyVerified'>
  readonly deps: DeleteDeps
  readonly access: ToolAccess
  readonly lifetime: AbortSignal
  readonly check: () => void
}

function validateTargets(action: AgentWriteCall['action'], targets: Targets) {
  if (action === 'trash') return
  for (const target of targets) {
    const root = target.members[0]
    if (!root) throw new AgentScopeError('回收站里没有这一条，请重新查询清单并选择现有条目')
    if (action === 'purge' && (root.entryId !== target.id || root.groupId !== target.id))
      throw new AgentScopeError('仅支持彻底删除回收站中的组根条目，请重新查询清单并选择组根')
  }
}

function scopeChanged(): AgentScopeError {
  return new AgentScopeError('操作范围已变化，请重新请求批准')
}

export async function runAgentWriteSession(
  { dispatch, deps, access, lifetime, check }: WriteRuntime,
  call: AgentWriteCall,
  review: (targets: Targets) => Promise<PurgeManualReason | undefined>,
) {
  const { action, ids, signal } = call
  const requiresReview = action === 'purge' || access === 'ask'
  const watcher = requiresReview && action !== 'trash' ? dispatch.watchEntries(ids) : undefined
  const verifyAccess = (): void => {
    check()
    if (watcher?.departed()) throw scopeChanged()
  }
  let reviewed: Targets | undefined
  const verifyScope = (current: Targets): void => {
    verifyAccess()
    if (reviewed && !isDeepStrictEqual(current, reviewed)) throw scopeChanged()
  }
  try {
    if (requiresReview) {
      const { targets } = await agentScope(deps, call, false)
      validateTargets(action, targets)
      watcher?.addTargets(targets)
      verifyAccess()
      reviewed = targets
      const reason = await review(structuredClone(targets))
      verifyAccess()
      if (reason !== undefined) {
        if (action !== 'purge') throw scopeChanged()
        // 同名目录替换和新增盘上后代不会触发清册离场。只读复核后同步签发，发码不触发对账。
        const current = await agentScope(deps, call, false)
        verifyScope(current.targets)
        return { selection: { ...dispatch.issueSelection(call, current.targets, lifetime), reason } }
      }
    } else verifyAccess()

    const outcomes = await dispatch.applyVerified(
      action === 'trash' ? 'delete' : action,
      ids,
      async (execDeps) => {
        const { targets, verified } = await agentScope(execDeps, call, true)
        verifyScope(targets)
        return verified
      },
      signal,
    )
    return { outcomes }
  } finally {
    watcher?.dispose()
  }
}
