/**
 * DSH Agent 审批与彻底删除确认卡（从 agent-tools.ts 拆出）：宿主审批策略解释、答复校验、确认卡文本与结果判定。
 * 不碰路由与 dispatcher；执行与权限复核仍住 `agent-tools.ts`。
 */
import { z } from 'zod'
import { AgentScopeError, agentScope } from '../services/verbs/agent-scope.js'
import type { Caller, Execution } from './agent-contracts.js'

export interface ApprovalRequest extends Execution {
  readonly agent: Caller
  readonly toolName: string
  readonly reason: string
  readonly displayReason: { en: string; zh: string }
}
export interface ApprovalService {
  readonly config?: { readonly policy?: string }
  overrideOf?(session: unknown): string | undefined
  request(question: ApprovalRequest): Promise<unknown>
}

/** DSH `userQuestions` 的窄镜像：只声明确认卡需要的问/答形状，不把宿主类型带进插件。 */
export interface UserQuestionOption {
  readonly label: string
  readonly description?: string
}
export interface UserQuestion {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly UserQuestionOption[]
  readonly intent?: {
    readonly kind: 'approval'
    readonly approve: string
    readonly reject: string
    readonly subject?: { readonly name: string; readonly icon?: string }
    readonly display?: {
      readonly question: { readonly en: string; readonly [locale: string]: string }
      readonly detail?: { readonly en: string; readonly [locale: string]: string }
      readonly approve?: { readonly en: string; readonly [locale: string]: string }
    }
  }
}
export interface UserQuestionsService {
  ask(request: {
    readonly agent: unknown
    readonly questions: readonly UserQuestion[]
    readonly signal?: AbortSignal
    readonly timeoutMs?: number
  }): Promise<unknown>
}

// never 与人工拒绝都返回 rejected。策略用于解释拒绝，不能代替宿主审批或省略审计。
export function approvalPolicy(service: ApprovalService, agent: Caller): string | undefined {
  if (agent.session == null || !service.overrideOf) return undefined
  try {
    return service.overrideOf(agent.session) ?? service.config?.policy
  } catch {
    return undefined
  }
}

export function requireApproval(answer: unknown, policy: string | undefined): void {
  if (answer === 'allowed-once') return
  if (answer === 'cancelled') throw new AgentScopeError('本次审批已取消')
  if (answer === 'unavailable') throw new AgentScopeError('宿主审批通道不可用，请在回收站界面手动处理')
  if (answer === 'rejected') {
    if (policy === 'never')
      throw new AgentScopeError(
        '当前 DSH 会话的审批策略为 never，宿主自动拒绝且不会弹窗。请用户改为 ask 或在回收站界面手动处理',
      )
    if (policy === 'ask') throw new AgentScopeError('本次审批已被拒绝')
  }
  throw new AgentScopeError('未获得本次操作的批准，请检查当前 DSH 会话的审批策略是否为 ask，或在回收站界面手动处理')
}

const purgeConfirmLabels = { approve: '批准彻底删除', reject: '取消' } as const
const purgeConfirmTimeoutMs = 90 * 1000

function approvalText(value: string, max?: number): string {
  // 去掉控制符与行/段分隔符：标题、标识都不能在审批文本里伪造额外行。
  const cleaned = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
  return JSON.stringify(max === undefined ? cleaned : cleaned.slice(0, max))
}

export function approvalLines(targets: Awaited<ReturnType<typeof agentScope>>['targets'], titles: boolean) {
  // 标题只给审批人看，审计理由只记标识。
  return targets
    .map(({ id, members }) => {
      const entries = members.map(({ sessionId, title }) => {
        const name = titles && title ? ' ' + approvalText(title, 100) : ''
        return approvalText(sessionId) + name
      })
      return '\n' + approvalText(id) + ' → ' + entries.join(', ')
    })
    .join('')
}

type PurgeTargets = Awaited<ReturnType<typeof agentScope>>['targets']

// DSH 的附加答复字段是 custom。兼容其他答复方的字段名，存在附言时不能推断为无条件批准。
const noComment = z.string().trim().max(0).optional()
const userQuestionAnswerSchema = z.object({
  id: z.string(),
  selected: z.array(z.string()),
  custom: noComment,
  freeText: noComment,
  otherText: noComment,
})
const userQuestionsResponseSchema = z.object({
  answers: z.array(userQuestionAnswerSchema),
})

/** 严格校验问题卡答复：只接受单题、单答、单字符串项，不清洗非字符串、不忽略重复答案或附加文本。 */
function parsePurgeConfirmation(
  value: unknown,
  questionId: string,
  approve: string,
  reject: string,
): 'approved' | 'rejected' | 'invalid' {
  const parsed = userQuestionsResponseSchema.safeParse(value)
  if (!parsed.success || parsed.data.answers.length !== 1) return 'invalid'
  const answer = parsed.data.answers[0]
  if (answer === undefined || answer.id !== questionId) return 'invalid'
  if (answer.selected.length !== 1) return 'invalid'
  const choice = answer.selected[0]
  if (choice === approve) return 'approved'
  if (choice === reject) return 'rejected'
  return 'invalid'
}

function purgeConfirmDetails(targets: PurgeTargets): { readonly en: string; readonly zh: string } {
  // 标题是不可信数据：去掉控制符后放进代码围栏，再消掉可能截断围栏的反引号。
  const fenced = '\n\n```text' + approvalLines(targets, true).replaceAll('`', "'") + '\n```\n\n'
  return {
    en:
      'The following trash groups and their members will be permanently deleted and cannot be recovered:' +
      fenced +
      'Closing this card, timing out, or lacking a question UI returns only a selection code; nothing is deleted.',
    zh:
      '以下回收站组及其成员将被彻底删除，且无法恢复：' +
      fenced +
      '关闭问题卡、超时或无法显示问题时，只返回清单码，不会删除。',
  }
}

export async function confirmPurge(
  service: UserQuestionsService | undefined,
  agent: unknown,
  targets: PurgeTargets,
  signal: AbortSignal,
): Promise<'approved' | 'manual-required'> {
  if (!service) return 'manual-required'
  const approve = purgeConfirmLabels.approve
  const reject = purgeConfirmLabels.reject
  const count = targets.length
  const details = purgeConfirmDetails(targets)
  let value: unknown
  try {
    value = await service.ask({
      agent,
      signal,
      timeoutMs: purgeConfirmTimeoutMs,
      questions: [
        {
          id: 'purge',
          header: '彻底删除确认',
          question: `彻底删除 ${count} 组会话？`,
          detail: details.zh,
          options: [{ label: approve }, { label: reject }],
          intent: {
            kind: 'approval',
            approve,
            reject,
            subject: { name: 'dsh-session-delete' },
            display: {
              question: {
                en: `Permanently delete ${count} trash group${count === 1 ? '' : 's'}?`,
                zh: `彻底删除 ${count} 组会话？`,
              },
              detail: details,
              approve: { en: 'Permanently delete', zh: approve },
            },
          },
        },
      ],
    })
  } catch {
    // 超时、关闭问题卡、无交互界面、子代理调用或服务缺席都只降级到清单码；
    // 清单码不授予执行权限，用户仍须在回收站显式确认。
    signal.throwIfAborted()
    return 'manual-required'
  }
  signal.throwIfAborted()
  const verdict = parsePurgeConfirmation(value, 'purge', approve, reject)
  if (verdict === 'approved') return 'approved'
  if (verdict === 'rejected') throw new AgentScopeError('本次彻底删除已被拒绝')
  throw new AgentScopeError('彻底删除确认结果无效，未执行彻底删除')
}
