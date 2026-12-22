/** DSH tools / approval 的编排与注册（契约投影在 `agent-contracts.ts`，审批与确认卡在 `agent-approval.ts`）。 */
import { FAILURE_TEXT_DETAILS_KEY, isFailureText } from '../../shared/failure-text.js'
import type { z } from 'zod'
import { ROUTES } from '../../shared/routes.js'
import {
  AGENT_TOOL_NAMES,
  SESSION_DELETE_CODES,
  isAgentActionEnabled,
  isRemoteResult,
  WIRE_VALUE_GUARDS,
  type AgentAction,
  type PurgeManualReason,
} from '../../shared/wire.js'
import type { DeleteDeps } from '../deps.js'
import type { SessionIdentity } from '../adapters/ports/host-port.js'
import { AgentScopeError, agentScope, type AgentCall } from '../services/verbs/agent-scope.js'
import type { AgentDispatcher, Dispatch } from './dispatch.js'
import {
  approvalLines,
  approvalPolicy,
  confirmPurge,
  requireApproval,
  type ApprovalService,
  type UserQuestionsService,
} from './agent-approval.js'
import {
  listArgs,
  parameters,
  parseArgs,
  safeToolCode,
  safeToolError,
  toolContract,
  tools,
  withIds,
  type Execution,
  type ToolAccess,
  type ToolRegistry,
} from './agent-contracts.js'

export type { AgentTool, Caller, Execution, ToolRegistry } from './agent-contracts.js'
export type {
  ApprovalRequest,
  ApprovalService,
  UserQuestion,
  UserQuestionOption,
  UserQuestionsService,
} from './agent-approval.js'

async function listTrash(dispatch: Dispatch, signal: AbortSignal, { cursor, limit }: z.infer<typeof listArgs>) {
  const result = await dispatch({
    method: ROUTES.list.method,
    rest: ROUTES.list.path,
    search: new URLSearchParams(),
    body: null,
    signal,
  })
  signal.throwIfAborted()
  if (
    result.kind !== 'json' ||
    !isRemoteResult(result.body) ||
    !result.body.ok ||
    !WIRE_VALUE_GUARDS.list(result.body.value)
  )
    throw new AgentScopeError('回收站清单无效，请在回收站界面核对结果')
  const rows = result.body.value
  const start = cursor === undefined ? 0 : rows.findIndex((row) => row.id === cursor) + 1
  if (cursor !== undefined && start === 0) throw new AgentScopeError('清单游标已失效，请从第一页重新查询')
  const items = rows
    .slice(start, start + limit)
    .map(({ id, sessionId, projectDir, workspaceId, title, deletedAt, sizeBytes, groupBytes }) => ({
      id,
      sessionId,
      projectDir,
      workspaceId,
      title,
      deletedAt,
      sizeBytes,
      groupBytes,
    }))
  return { items, nextCursor: start + limit < rows.length ? (items.at(-1)?.id ?? null) : null }
}

interface PreviewTargetMeta {
  readonly projectDir?: string
  readonly workspaceId?: string
  readonly createdAt?: number
  readonly lastPromptAt?: number
  readonly sizeBytes?: number
  readonly isSeeded?: boolean
  readonly parentSessionId?: string
}

/** 预览回执的辨识元数据：优先单趟缓存投影读；旧宿主没有缓存时退回身份表与提问/大小读数。全程尽力，缺席就省略。 */
async function previewMetaOf(deps: DeleteDeps, ids: readonly string[]): Promise<Map<string, PreviewTargetMeta>> {
  const out = new Map<string, PreviewTargetMeta>()
  if (ids.length === 0) return out
  const wanted = new Set(ids)
  const [cached, workspaceEntries] = await Promise.all([
    deps.host.cachedSessionRows(ids, { sizeFailure: 'absent' }).catch(() => undefined),
    Promise.all(
      ids.map(async (id): Promise<readonly [string, string] | null> => {
        try {
          const workspaceId = await deps.host.workspaceOf(id)
          return typeof workspaceId === 'string' && workspaceId !== '' ? [id, workspaceId] : null
        } catch {
          return null
        }
      }),
    ),
  ])
  const workspaces = new Map(workspaceEntries.filter((entry): entry is readonly [string, string] => entry !== null))
  if (cached?.status === 'ready') {
    for (const row of cached.rows) {
      if (!wanted.has(row.sessionId)) continue
      const workspaceId = workspaces.get(row.sessionId)
      out.set(row.sessionId, {
        projectDir: row.projectDir,
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(row.createdAt === undefined ? {} : { createdAt: row.createdAt }),
        ...(row.lastPromptAt === undefined ? {} : { lastPromptAt: row.lastPromptAt }),
        ...(row.sizeBytes === undefined ? {} : { sizeBytes: row.sizeBytes }),
        ...(row.isSeeded === undefined ? {} : { isSeeded: row.isSeeded }),
        ...(row.parentSessionId === undefined ? {} : { parentSessionId: row.parentSessionId }),
      })
    }
    return out
  }
  const [corpus, sizes, activity] = await Promise.all([
    deps.host.listSessions().catch(() => ({ available: false as const })),
    deps.host.persistedSizes().catch(() => ({ available: false as const })),
    deps.host.sessionActivity().catch(() => ({ available: false as const })),
  ])
  const identities = new Map<string, SessionIdentity>()
  if (corpus.available) {
    for (const identity of corpus.value) identities.set(identity.sessionId, identity)
  }
  for (const id of ids) {
    const identity = identities.get(id)
    const workspaceId = workspaces.get(id)
    const createdAt = identity?.createdAt
    // sessionActivity 给的是 updatedAt = max(createdAt, lastPromptAt)：只有严格大于 createdAt 才等于提问时间，
    // 相等时可能是从未提问或 fork 继承的旧提问，省略 lastPromptAt 而不拿创建时间冒充。
    const rawPromptAt = activity.available ? activity.value.get(id) : undefined
    const promptAt =
      createdAt !== undefined &&
      typeof rawPromptAt === 'number' &&
      Number.isFinite(rawPromptAt) &&
      rawPromptAt > createdAt
        ? rawPromptAt
        : undefined
    const rawSize = sizes.available ? sizes.value.get(id) : undefined
    const sizeBytes = typeof rawSize === 'number' && Number.isFinite(rawSize) ? rawSize : undefined
    out.set(id, {
      ...(identity?.projectDir === undefined ? {} : { projectDir: identity.projectDir }),
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(createdAt === undefined ? {} : { createdAt }),
      ...(promptAt === undefined ? {} : { lastPromptAt: promptAt }),
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
      ...(identity?.isSeeded === undefined ? {} : { isSeeded: identity.isSeeded }),
      ...(identity?.parentSessionId === undefined ? {} : { parentSessionId: identity.parentSessionId }),
    })
  }
  return out
}

async function write(dispatch: Dispatch, call: AgentCall, approved: string | undefined, check: () => void) {
  const result = await dispatch({
    method: ROUTES.apply.method,
    rest: ROUTES.apply.path,
    search: new URLSearchParams(),
    body: { action: call.action === 'trash' ? 'delete' : call.action, ids: call.ids },
    signal: call.signal,
    async prepareApply(deps) {
      const { targets, scoped, deleteScope } = await agentScope(deps, call, true)
      if (approved !== undefined && JSON.stringify(targets) !== approved)
        throw new AgentScopeError('操作范围已变化，请重新请求批准')
      check()
      return { deps: scoped, ...(deleteScope === undefined ? {} : { deleteScope }) }
    },
  })
  if (
    result.kind !== 'json' ||
    !isRemoteResult(result.body) ||
    !result.body.ok ||
    !WIRE_VALUE_GUARDS.apply(result.body.value)
  )
    throw new AgentScopeError('操作回执无效，请在回收站界面核对结果')
  // 不把清册的路径、内部异常详情或诊断堆栈送给模型。
  return result.body.value.map((row) => {
    const { id, action, ok } = row
    if (!row.ok) {
      const code = safeToolCode(row.error.code)
      const reason = row.error.details?.[FAILURE_TEXT_DETAILS_KEY]
      return { id, action, ok, error: { code, reason: isFailureText(reason) ? reason.code : code } }
    }
    if (row.action === 'purge') {
      const { removed, freedBytes, attachments } = row.value
      if (!attachments) return { id, action, ok, value: { removed, freedBytes } }
      const stats = {
        removed: attachments.removed,
        failed: attachments.failed,
        freedBytes: attachments.freedBytes,
        skipped: attachments.skipped !== undefined,
      }
      return { id, action, ok, value: { removed, freedBytes, attachments: stats } }
    }
    if (row.value === null) return row
    if (row.action !== 'delete' && row.action !== 'restore')
      throw new AgentScopeError('操作回执不匹配，请在回收站界面核对结果')
    return { id, action, ok, value: { id: row.value.id, sessionId: row.value.sessionId } }
  })
}

interface ToolContext {
  action: AgentAction
  name: string
  description: string
  label: string
  access: ToolAccess
  lifetime: AbortSignal
  approval: () => ApprovalService | undefined
  questions: () => UserQuestionsService | undefined
  deps: DeleteDeps
  dispatch: AgentDispatcher
}

async function executeTool(
  { action, name, description, label, access, lifetime, approval, questions, deps, dispatch }: ToolContext,
  args: unknown,
  exec: Execution,
) {
  const signal = AbortSignal.any([lifetime, exec.signal])
  signal.throwIfAborted()
  const check = () => {
    signal.throwIfAborted()
    const current = deps.config.agent
    if (!current?.enabled || current[action] !== access) throw new AgentScopeError('工具权限已变化，请重新发起操作')
  }
  check()
  const agent = exec.agent
  if (typeof agent?.id !== 'string' || !agent.id) throw new AgentScopeError('缺少调用会话身份')
  const ask = async (scope = '', display = scope) => {
    check()
    const reason = description + scope
    const service = approval()
    if (!service) throw new AgentScopeError('宿主没有审批服务，无法取得批准，请在回收站界面手动处理')
    const policy = approvalPolicy(service, agent)
    const answer = await service.request({
      agent,
      signal,
      callId: exec.callId,
      toolName: name,
      reason,
      displayReason: { en: description + display, zh: label + display },
    })
    check()
    // 唯一能转交人工选择的结果。策略不明、途中切换及人工拒绝都不能发码。
    if (action === 'purge') {
      const current = approvalPolicy(service, agent)
      if (policy === 'never' && current === 'never' && answer === 'rejected') return 'manual-required'
      if (answer === 'allowed-once' && (policy === 'never' || current === 'never'))
        throw new AgentScopeError('审批结果与当前策略不一致，未执行彻底删除')
    }
    requireApproval(answer, policy)
    return 'approved'
  }
  if (action === 'list') {
    const page = parseArgs(listArgs, args)
    if (access === 'ask') await ask()
    check()
    const result = await listTrash(dispatch, signal, page)
    check()
    return result
  }
  const ids = [...new Set(parseArgs(withIds, args).ids)]
  const call = { action, ids, caller: agent.id, signal }
  if (action === 'preview') {
    const { targets } = await agentScope(deps, call, false)
    if (access === 'ask') {
      const approved = JSON.stringify(targets)
      await ask(approvalLines(targets, false), approvalLines(targets, true))
      // 预览不经过写队列。交付标题前在此复核调用者及整组范围。
      const current = await agentScope(deps, call, false)
      if (JSON.stringify(current.targets) !== approved) throw new AgentScopeError('操作范围已变化，请重新请求批准')
    }
    check()
    const meta = await previewMetaOf(
      deps,
      targets.filter((target) => target.members.length > 0).map((target) => target.id),
    )
    // 元数据补读是异步窗口：返回标题与元数据前再核一次权限与信号，撤权途中不交付。
    check()
    return targets.map(({ id, members }) => {
      if (!members.length)
        return { id, ok: false, error: { code: SESSION_DELETE_CODES['not-found'], reason: 'session-missing' } }
      const item = meta.get(id)
      const projectDir = item?.projectDir ?? members[0]?.projectDir
      return {
        id,
        ok: true,
        members: members.map(({ sessionId, title }) => ({ sessionId, title })),
        ...(projectDir === undefined ? {} : { projectDir }),
        ...(item?.workspaceId === undefined ? {} : { workspaceId: item.workspaceId }),
        ...(item?.createdAt === undefined ? {} : { createdAt: item.createdAt }),
        ...(item?.lastPromptAt === undefined ? {} : { lastPromptAt: item.lastPromptAt }),
        ...(item?.sizeBytes === undefined ? {} : { sizeBytes: item.sizeBytes }),
        ...(item?.isSeeded === undefined ? {} : { isSeeded: item.isSeeded }),
        ...(item?.parentSessionId === undefined ? {} : { parentSessionId: item.parentSessionId }),
      }
    })
  }
  let approved: string | undefined
  // 仅发码也会异步读取组成员，离场监听须覆盖从读清册到签发清单码的整个窗口。
  const watcher =
    action === 'purge' || (action === 'restore' && access === 'ask') ? dispatch.watchEntries(ids) : undefined
  try {
    if (access === 'ask' || action === 'purge') {
      const { targets } = await agentScope(deps, call, false)
      // 确认 / 批准前先把目标合法性校验完：缺失或非组根条目直接拒绝，不先弹窗再降级发码才报错。
      if (action === 'purge') {
        for (const target of targets) {
          const root = target.members[0]
          if (root === undefined) throw new AgentScopeError('回收站里没有这一条，请重新查询清单并选择现有条目')
          if (root.entryId !== target.id || root.groupId !== target.id)
            throw new AgentScopeError('仅支持彻底删除回收站中的组根条目，请重新查询清单并选择组根')
        }
      } else if (action === 'restore' && targets.some((target) => target.members.length === 0)) {
        throw new AgentScopeError('回收站里没有这一条，请重新查询清单并选择现有条目')
      }
      watcher?.addTargets(targets)
      // 仅发码或会话确认都沿用整组范围检查，不占写队列。
      let manualReason: PurgeManualReason | undefined
      if (access === 'manual') {
        manualReason = 'manual-policy'
      } else if (action === 'purge' && access === 'confirm') {
        const outcome = await confirmPurge(questions(), agent, targets, signal)
        if (outcome.status === 'manual-required') manualReason = outcome.reason
      } else if ((await ask(approvalLines(targets, false), approvalLines(targets, true))) === 'manual-required') {
        manualReason = 'policy-never'
      }
      if (manualReason !== undefined) {
        check()
        if (watcher?.departed()) throw new AgentScopeError('操作范围已变化，请重新请求批准')
        const issued = dispatch.issueSelection(call, targets, lifetime)
        return { ...issued, reason: manualReason }
      }
      approved = JSON.stringify(targets)
    }
    check()
    return await write(dispatch, call, approved, () => {
      check()
      if (watcher?.departed()) throw new AgentScopeError('操作范围已变化，请重新请求批准')
    })
  } finally {
    watcher?.dispose()
  }
}

/** 工具与 UI 共用一次装配的 dispatcher。卸载同时撤回未决审批，旧定义即使被宿主缓存也不能再执行。 */
export function registerAgentTools(
  registry: ToolRegistry,
  approval: () => ApprovalService | undefined,
  deps: DeleteDeps,
  dispatch: AgentDispatcher,
  questions: () => UserQuestionsService | undefined,
): (() => void) & { sync(): void; hasPurge(): boolean } {
  const active = new Map<AgentAction, { access: string; dispose(): void }>()
  let closed = false
  const clear = () => {
    for (const entry of active.values()) entry.dispose()
    active.clear()
  }
  const sync = () => {
    if (closed) return
    const permissions = deps.config.agent
    try {
      for (const [action, description, label] of tools) {
        const access = isAgentActionEnabled(permissions, action) && permissions ? permissions[action] : 'deny'
        const previous = active.get(action)
        if (previous?.access === access) continue
        previous?.dispose()
        active.delete(action)
        if (access === 'deny') continue
        // 每次注册独享审批生命周期，撤权再开启也不能让旧请求继续（ADR-0125）。
        const lifetime = new AbortController()
        const name = AGENT_TOOL_NAMES[action]
        const contract = toolContract(action, access, description)
        const unregister = registry.register({
          name,
          description: contract.description,
          host: 'independent',
          parameters: parameters(action),
          output: {
            schema: contract.schema,
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          async execute(args, exec) {
            try {
              return await executeTool(
                {
                  action,
                  name,
                  description,
                  label,
                  access,
                  lifetime: lifetime.signal,
                  approval,
                  questions,
                  deps,
                  dispatch,
                },
                args,
                exec,
              )
            } catch (error) {
              throw safeToolError(error, exec.signal.aborted || lifetime.signal.aborted)
            }
          },
        })
        active.set(action, {
          access,
          dispose() {
            lifetime.abort()
            unregister()
          },
        })
      }
    } catch (error) {
      clear()
      throw error
    }
  }
  sync()
  return Object.assign(
    () => {
      closed = true
      clear()
    },
    { sync, hasPurge: () => active.has('purge') },
  )
}
