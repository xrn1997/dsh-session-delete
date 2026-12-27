/**
 * 失败文案的**跨半契约**：Node 半只交「码 + 参数」，句子住浏览器半的字典（`failure.*` 键）。
 * 形状随失败信封的 `details.text` 过线（键名只住本文件）；老服务端不带这一格、老浏览器半不认它，
 * 两侧都按「读不到就回退原文」处理——所以它加得进去，也不会把旧代次的失败信封弄坏。
 *
 * 为什么不是服务端按语言出话：语言偏好是**每浏览器**的（宿主 `locale.preference`），
 * Node 半根本不知道看页面的是谁。和写入进度的步骤码同一条思路：码过线，文案归浏览器半。
 */

/** 失败文案的码。**增一个码要同时补 8 份字典的 `failure.<码>`**（类型闸在浏览器半的映射表上）。 */
export const FAILURE_TEXT_CODES = [
  'entry-missing',
  'trash-dir-missing',
  'session-missing',
  'session-dir-missing',
  'project-missing',
  'session-running',
  'integration-protected',
  'integration-whole',
  'integration-move',
  'integration-unavailable',
  'integration-stale',
  'integration-unreadable',
  'log-unreadable',
  'log-too-large',
  'archive-unreadable',
  'service-missing',
  'store-missing',
  'corpus-unavailable',
  'cleanup-logs',
  'cleanup-objects',
  'cleanup-proof',
  'cleanup-recheck',
  'orphan-refs',
  'orphan-objects',
  'orphan-cache',
  'attachment-unreadable',
  'attachment-too-large',
  'ledger-failed',
  'move-refused',
  'rollback-incomplete',
  'workspace-changed',
  'filter-changed',
  'selection-changed',
  'purge-changed',
  'undo-changed',
  'orphan-scan-unavailable',
  'projection-unavailable',
  'preview-unavailable',
  'preview-too-large',
  'receipt-missing',
  'receipt-null',
  'bad-request',
  'bad-method',
  'route-missing',
  'operation-failed',
  'channel-timeout',
  'channel-aborted',
  'channel-unreachable',
  'channel-shape',
  'channel-not-envelope',
  'unauthenticated',
  'untrusted-origin',
] as const

export type FailureTextCode = (typeof FAILURE_TEXT_CODES)[number]

/**
 * 插值参数：标量（id / 路径 / 字节数 / 宿主服务名 / 底层 cause 原文）或**字符串数组**（原因清单）。
 * 数组在浏览器半按该语言的列表分隔符拼起来再插值——分隔符不是协议的一部分，不能写死在码里。
 */
export type FailureTextParams = Readonly<Record<string, string | number | readonly string[]>>

/** 过线的那一格。`params` 缺席 = 这句话没有洞。 */
export interface FailureText {
  readonly code: FailureTextCode
  readonly params?: FailureTextParams
}

/** 失败信封 `details` 里承载文案的键（与 `attachments` 同级，互不相干）。 */
export const FAILURE_TEXT_DETAILS_KEY = 'text'

export function failureText(code: FailureTextCode, params?: FailureTextParams): FailureText {
  return params === undefined ? { code } : { code, params }
}

const CODE_SET: ReadonlySet<string> = new Set(FAILURE_TEXT_CODES)

/** 运行期判形：认不出（老服务端 / 新码 / 脏值）就走回退原文，不往上抛。 */
export function isFailureText(value: unknown): value is FailureText {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const spec = value as { code?: unknown; params?: unknown }
  if (typeof spec.code !== 'string' || !CODE_SET.has(spec.code)) return false
  if (spec.params === undefined) return true
  if (typeof spec.params !== 'object' || spec.params === null || Array.isArray(spec.params)) return false
  return Object.values(spec.params).every(
    (param) =>
      typeof param === 'string' ||
      typeof param === 'number' ||
      (Array.isArray(param) && param.every((item) => typeof item === 'string')),
  )
}

/** 单个值是不是已知的失败文案码（工具回执只带码不带参；带占位参数的文案需调用方自行回退，别直接缺参渲染）。 */
export function isFailureTextCode(value: unknown): value is FailureTextCode {
  return typeof value === 'string' && CODE_SET.has(value)
}

/** 给任意抛出物挂文案码（不动 message）：端口层不能 import `server/errors.ts`，但 `details.text` 的读法只有一处。 */
export function attachFailureText<T extends object>(error: T, text: FailureText): T {
  const carrier = error as { details?: Record<string, unknown> }
  carrier.details = { ...carrier.details, [FAILURE_TEXT_DETAILS_KEY]: text }
  return error
}
