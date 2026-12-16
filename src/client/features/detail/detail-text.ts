/**
 * 详情正文的**文字与时间读法**（纯函数，无 React）：时间戳降级、活跃跨度、块摘要、注入来源标签、
 * 工具状态词。判据住在这一层：给同样的日志形状，正文到处是同一句人话。
 */
import { absoluteText, type CopyKey, type Translate } from '../../lib/copy.js'

const HOUR = 3600000
const DAY = 86400000

/** 日志里那两个时间戳缺省时的降级（`src/server/services/trash/detail.ts` 把初值写成 0，读不到就是 0）。 */
export function timeText(ms: number): string {
  return ms === 0 ? '—' : absoluteText(ms)
}

/** 活跃跨度：不足一天给小时、超过给天；两端任一缺省就不答（不把「不知道」报成任何量级）。 */
export function spanText(from: number, to: number, t: Translate): string | undefined {
  if (from === 0 || to === 0) return undefined
  const ms = Math.max(0, to - from)
  if (ms < HOUR) return t('detail.value.spanLessThanHour')
  return ms < DAY
    ? t('detail.value.spanHours', { n: Math.round(ms / HOUR) })
    : t('detail.value.spanDays', { n: Math.round(ms / DAY) })
}

export function firstLine(text: string): string {
  const line = text.split('\n').find((candidate) => candidate.trim() !== '') ?? ''
  return line.trim()
}

// 多行工具结果或参数常以单独的 { 或 [ 开头，预览取下一行，展开和复制仍读原文。
export function toolSummary(result: string, args: string): string {
  const text = result.trim() || args.trim()
  const line = firstLine(text)
  return line === '{' || line === '[' ? firstLine(text.slice(1)) || line : line
}

/** Markdown 块的摘要去掉粗体星号（与宿主 ReasoningRow 同一手法）；纯文本块照原样。 */
export function markdownSummary(text: string): string {
  return firstLine(text).replaceAll('**', '')
}

/** 宿主当前发过的 `source.kind` 全在这里；日志词表随宿主代次增长，新值先落到「其他上下文」。 */
const INJECTION_LABEL_KEYS = {
  'runtime-context': 'detail.injection.runtimeContext',
  'time-context': 'detail.injection.timeContext',
  'agent-instructions': 'detail.injection.agentInstructions',
  'skill-catalog': 'detail.injection.skillCatalog',
  'agent-message': 'detail.injection.agentMessage',
  'subagent-settled': 'detail.injection.subagentSettled',
  'tool-jobs': 'detail.injection.toolJobs',
  'skill-invocation': 'detail.injection.skillInvocation',
  'user-approval': 'detail.injection.userApproval',
  goal: 'detail.injection.goal',
  'plan-mode': 'detail.injection.planMode',
} as const satisfies Record<string, CopyKey>

/** 来源标签 + 悬停原串：认不出的 kind 收进「其他上下文」，原串留在 title。 */
export function injectionLabel(kind: string, t: Translate): { text: string; title: string } {
  const key = (INJECTION_LABEL_KEYS as Record<string, CopyKey>)[kind]
  if (key !== undefined) {
    const text = t(key)
    return { text, title: text }
  }
  // 空串是日志里就没有来源；非空但认不出只把原串交给 title，不让英文 slug 混进中文正文。
  return { text: t('detail.injection.other'), title: kind === '' ? t('detail.injection.other') : kind }
}

export function toolStatus(status: 'ok' | 'error' | 'unfinished', t: Translate): string {
  if (status === 'ok') return t('detail.block.status.ok')
  if (status === 'error') return t('detail.block.status.error')
  return t('detail.block.status.unfinished')
}
