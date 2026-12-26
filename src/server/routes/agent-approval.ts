/**
 * DSH Agent 审批与彻底删除确认卡（从 agent-tools.ts 拆出）：宿主审批策略解释、答复校验、确认卡文本与结果判定。
 * 不碰路由与 dispatcher；执行与权限复核仍住 `agent-tools.ts`。
 */
import { z } from 'zod'
import { NO_CWD_PROJECT_DIR, unescapeProjectKey } from '../../shared/project-key.js'
import { AgentScopeError, agentScope } from '../services/verbs/agent-scope.js'
import { purgeAttachmentNotice, type Caller, type Execution } from './agent-contracts.js'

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
const purgeConfirmTimeoutMs = 5 * 60 * 1000
/** 确认卡必须完整展示全部目标；超出任一上限就短路转回收站核对，绝不隐藏目标却仍允许批准。 */
const maxConfirmGroups = 5
const maxConfirmMembers = 15
const maxConfirmDetailChars = 4000
const contractErrorCodes: ReadonlySet<string> = new Set([
  'BAD_INTENT',
  'BAD_TIMEOUT',
  'EMPTY_QUESTIONS',
  'INVALID_PARAMS',
])

export type ConfirmFallbackReason = 'scope-too-large' | 'confirm-unavailable' | 'confirm-timeout' | 'confirm-dismissed'
export type ConfirmPurgeOutcome =
  | { readonly status: 'approved' }
  | { readonly status: 'manual-required'; readonly reason: ConfirmFallbackReason }

function approvalText(value: string, max?: number): string {
  // 去掉控制符与行/段分隔符：标题、标识都不能在审批文本里伪造额外行。
  const cleaned = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
  return JSON.stringify(max === undefined ? cleaned : cleaned.slice(0, max))
}

function quoted(value: string, max?: number): string {
  return approvalText(value, max).replaceAll('`', "'")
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

export interface BranchApprovalItem {
  readonly sessionId: string
  readonly title: string
}

export function branchApprovalLines(
  branches: ReadonlyMap<string, { readonly total: number; readonly items: readonly BranchApprovalItem[] }>,
  titles: boolean,
): string {
  const lines: string[] = []
  for (const [id, group] of branches) {
    if (group.items.length === 0) continue
    const entries = group.items.map(({ sessionId, title }) => {
      const name = titles && title ? ' ' + approvalText(title, 100) : ''
      return approvalText(sessionId) + name
    })
    lines.push('\n' + approvalText(id) + ' (independent branches, not moved) → ' + entries.join(', '))
  }
  return lines.join('')
}

type PurgeTargets = Awaited<ReturnType<typeof agentScope>>['targets']
type ConfirmMemberKind = 'ledger-child' | 'stranded'
interface ConfirmMemberView {
  readonly sessionId: string
  readonly title: string
  readonly kind: ConfirmMemberKind
}
interface ConfirmGroupView {
  readonly id: string
  readonly rootSessionId: string
  readonly rootTitle: string
  readonly project: string | null
  readonly deletedAt: number | undefined
  readonly ledgerBytes: number
  readonly children: readonly ConfirmMemberView[]
}
interface ConfirmScopeView {
  readonly groups: readonly ConfirmGroupView[]
  readonly groupCount: number
  readonly sessionCount: number
  readonly inLedgerChildren: number
  readonly strandedChildren: number
  readonly ledgerBytes: number
}

function projectNameOf(projectDir: string): string | null {
  const bare = unescapeProjectKey(projectDir.replace(/^--/, '').replace(/--$/, ''))
  return bare === '' || bare === NO_CWD_PROJECT_DIR ? null : bare
}

function bytesText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0B'
  if (bytes < 1024) return `${bytes}B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)}KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)}MB`
  const gb = mb / 1024
  return `${gb < 10 ? gb.toFixed(1) : Math.round(gb)}GB`
}

/** 固定格式的本地时间 + 明确 UTC 偏移：既避免 UTC 原始串产生时差误读，也不受系统 locale 差异影响。 */
export function formatLocalTime(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, '0')
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  const offset = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())} (UTC${offset})`
}

function scopeViewOf(targets: PurgeTargets): ConfirmScopeView {
  let inLedgerChildren = 0
  let strandedChildren = 0
  let ledgerBytes = 0
  const groups = targets.map(({ id, members }) => {
    let groupBytes = 0
    const children: ConfirmMemberView[] = []
    for (const [index, member] of members.entries()) {
      if (member.entryId !== undefined && typeof member.sizeBytes === 'number' && Number.isFinite(member.sizeBytes)) {
        groupBytes += member.sizeBytes
        ledgerBytes += member.sizeBytes
      }
      if (index === 0) continue
      const kind: ConfirmMemberKind = member.entryId === undefined ? 'stranded' : 'ledger-child'
      if (kind === 'ledger-child') inLedgerChildren += 1
      else strandedChildren += 1
      children.push({ sessionId: member.sessionId, title: member.title, kind })
    }
    const root = members[0]
    return {
      id,
      rootSessionId: root?.sessionId ?? '',
      rootTitle: root?.title ?? '',
      project: root === undefined ? null : projectNameOf(root.projectDir),
      deletedAt: root?.deletedAt,
      ledgerBytes: groupBytes,
      children,
    }
  })
  return {
    groups,
    groupCount: groups.length,
    sessionCount: groups.reduce((sum, group) => sum + 1 + group.children.length, 0),
    inLedgerChildren,
    strandedChildren,
    ledgerBytes,
  }
}

const untitledTitle = { en: 'untitled session', zh: '无标题会话' } as const

function displayTitle(title: string, lang: 'en' | 'zh'): string {
  return quoted(title.trim() === '' ? untitledTitle[lang] : title, 100)
}

function childLabel(kind: ConfirmMemberKind, lang: 'en' | 'zh'): string {
  if (lang === 'zh') return kind === 'ledger-child' ? '在册子会话' : '盘上残留后代'
  return kind === 'ledger-child' ? 'in-ledger child' : 'stranded child'
}

const purgeBodyCopy = {
  zh: {
    unknownTime: '未知',
    ungrouped: '未分组',
    summary: (view: ConfirmScopeView): readonly [string, string] => [
      `共 ${view.groupCount} 组 / ${view.sessionCount} 条会话（含 ${view.inLedgerChildren} 条在册子会话、${view.strandedChildren} 条盘上残留后代）。`,
      `移入时清册合计约 ${bytesText(view.ledgerBytes)}（不含盘上残留后代，不等于实际释放量）。`,
    ],
    groupHeader: (index: number, title: string, project: string, movedAt: string, size: string) =>
      `${index + 1}. ${title}（项目：${project} · 移入 ${movedAt} · 约 ${size}）`,
    entryLine: (id: string, hasChildren: boolean, rootSessionId: string) =>
      `   条目 ${id} · ${hasChildren ? '根会话' : '会话'} ${rootSessionId}`,
    childrenHeader: (count: number) => `   关联子会话（${count} 条）：`,
  },
  en: {
    unknownTime: 'unknown',
    ungrouped: 'ungrouped',
    summary: (view: ConfirmScopeView): readonly [string, string] => {
      const groupWord = view.groupCount === 1 ? 'trash group' : 'trash groups'
      const sessionWord = view.sessionCount === 1 ? 'session' : 'sessions'
      const childWord = view.inLedgerChildren === 1 ? 'in-ledger child session' : 'in-ledger child sessions'
      const strandedWord = view.strandedChildren === 1 ? 'stranded child' : 'stranded children'
      return [
        `${view.groupCount} ${groupWord} / ${view.sessionCount} ${sessionWord} (${view.inLedgerChildren} ${childWord}, ${view.strandedChildren} ${strandedWord}).`,
        `Ledger total at move time: about ${bytesText(view.ledgerBytes)} (excludes stranded children; not the actual freed bytes).`,
      ]
    },
    groupHeader: (index: number, title: string, project: string, movedAt: string, size: string) =>
      `${index + 1}. ${title} (Project: ${project} · Moved ${movedAt} · ~${size})`,
    entryLine: (id: string, hasChildren: boolean, rootSessionId: string) =>
      `   Entry ${id} · ${hasChildren ? 'root session' : 'session'} ${rootSessionId}`,
    childrenHeader: (count: number) => `   Dependent children (${count}):`,
  },
} as const

function purgeBody(view: ConfirmScopeView, lang: 'en' | 'zh'): string {
  const copy = purgeBodyCopy[lang]
  const lines: string[] = [...copy.summary(view)]
  for (const [index, group] of view.groups.entries()) {
    lines.push('')
    const movedAt = group.deletedAt === undefined ? copy.unknownTime : formatLocalTime(group.deletedAt)
    const size = bytesText(group.ledgerBytes)
    const project = group.project === null ? copy.ungrouped : quoted(group.project)
    lines.push(copy.groupHeader(index, displayTitle(group.rootTitle, lang), project, movedAt, size))
    lines.push(copy.entryLine(quoted(group.id, 512), group.children.length > 0, quoted(group.rootSessionId, 512)))
    if (group.children.length > 0) {
      lines.push(copy.childrenHeader(group.children.length))
      for (const child of group.children) {
        lines.push(
          `   - ${childLabel(child.kind, lang)} ${quoted(child.sessionId, 512)} ${displayTitle(child.title, lang)}`,
        )
      }
    }
  }
  return lines.join('\n')
}

function purgeConfirmDetails(view: ConfirmScopeView): { readonly en: string; readonly zh: string } {
  const body = { en: purgeBody(view, 'en'), zh: purgeBody(view, 'zh') }
  const fenced = {
    en: '\n\n```text\n' + body.en.replaceAll('`', "'") + '\n```\n\n',
    zh: '\n\n```text\n' + body.zh.replaceAll('`', "'") + '\n```\n\n',
  }
  return {
    en:
      `The following trash groups and their members will be permanently deleted and cannot be recovered. ${purgeAttachmentNotice.en}` +
      fenced.en +
      'Choose "Permanently delete" to delete now, or "Cancel" to stop. Closing this card, timing out, or lacking a question UI deletes nothing and offers one-click review in Trash.',
    zh:
      `以下回收站组及其成员将被彻底删除，且无法恢复。${purgeAttachmentNotice.zh}` +
      fenced.zh +
      '点「批准彻底删除」立即永久删除；点「取消」直接终止；关闭此卡片、超时或无界面时不会删除，并在回执中提供「在回收站核对」入口。',
  }
}

/** 宿主 `userQuestions.ask()` 可能忽略 `signal` / `timeoutMs` 的旧代次兜底：插件侧自建 5 分钟定时器与中止竞速。 */
type ConfirmationOutcome =
  | { readonly kind: 'answer'; readonly value: unknown }
  | { readonly kind: 'error'; readonly error: unknown }
  | { readonly kind: 'timeout' }

async function askPurgeConfirmation(
  service: UserQuestionsService,
  request: Omit<Parameters<UserQuestionsService['ask']>[0], 'signal' | 'timeoutMs'>,
  signal: AbortSignal,
): Promise<ConfirmationOutcome> {
  const guard = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const retired = new Promise<ConfirmationOutcome>((resolve) => {
    timer = setTimeout(() => {
      guard.abort()
      resolve({ kind: 'timeout' })
    }, purgeConfirmTimeoutMs)
    // 父信号中止统一走 error 落面，由 confirmPurge 里的 signal.throwIfAborted() 抛出原中止原因。
    if (signal.aborted) {
      resolve({ kind: 'error', error: signal.reason })
      return
    }
    onAbort = () => {
      resolve({ kind: 'error', error: signal.reason })
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const asked = Promise.resolve()
    .then(() =>
      service.ask({
        ...request,
        signal: AbortSignal.any([signal, guard.signal]),
        timeoutMs: purgeConfirmTimeoutMs,
      }),
    )
    .then(
      (value): ConfirmationOutcome => ({ kind: 'answer', value }),
      (error: unknown): ConfirmationOutcome => ({ kind: 'error', error }),
    )
  try {
    return await Promise.race([asked, retired])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : undefined
}

function fallbackReasonOf(code: string | undefined): ConfirmFallbackReason {
  if (code === 'ASK_TIMED_OUT') return 'confirm-timeout'
  if (code === 'ASK_CANCELLED') return 'confirm-dismissed'
  return 'confirm-unavailable'
}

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

export async function confirmPurge(
  service: UserQuestionsService | undefined,
  agent: unknown,
  targets: PurgeTargets,
  signal: AbortSignal,
): Promise<ConfirmPurgeOutcome> {
  signal.throwIfAborted()
  const view = scopeViewOf(targets)
  if (view.groupCount > maxConfirmGroups || view.sessionCount > maxConfirmMembers) {
    return { status: 'manual-required', reason: 'scope-too-large' }
  }
  const details = purgeConfirmDetails(view)
  if (details.en.length > maxConfirmDetailChars || details.zh.length > maxConfirmDetailChars) {
    return { status: 'manual-required', reason: 'scope-too-large' }
  }
  if (!service) return { status: 'manual-required', reason: 'confirm-unavailable' }
  const approve = purgeConfirmLabels.approve
  const reject = purgeConfirmLabels.reject
  const count = targets.length
  const answered = await askPurgeConfirmation(
    service,
    {
      agent,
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
    },
    signal,
  )
  if (answered.kind === 'timeout') return { status: 'manual-required', reason: 'confirm-timeout' }
  if (answered.kind === 'error') {
    signal.throwIfAborted()
    const code = errorCodeOf(answered.error)
    if (code !== undefined && contractErrorCodes.has(code)) {
      console.warn('[dsh-session-delete] userQuestions contract error:', answered.error)
      throw new AgentScopeError('确认界面参数不兼容，未执行彻底删除，请在回收站界面手动处理')
    }
    // 关闭问题卡、无交互界面、子代理调用或服务异常都只降级到清单码；
    // 清单码不授予执行权限，用户仍须在回收站显式确认。
    return { status: 'manual-required', reason: fallbackReasonOf(code) }
  }
  signal.throwIfAborted()
  const verdict = parsePurgeConfirmation(answered.value, 'purge', approve, reject)
  if (verdict === 'approved') return { status: 'approved' }
  if (verdict === 'rejected') throw new AgentScopeError('本次彻底删除已被拒绝')
  throw new AgentScopeError('彻底删除确认结果无效，未执行彻底删除')
}
