/** 失败的**结构与措辞**：码与前缀读法住 `shared/errors.ts`（ADR-0003），这里只做动词抛错、回滚措辞，
 *  以及宿主抛出物 → 过线失败信封的映射（`toRemoteFailure`）。 */
import {
  isDSHRemoteError,
  isSessionDeleteCodeError,
  SESSION_DELETE_CODES,
  verbCodeOf,
  type RemoteFailure,
  type RouteCode,
  type VerbCode,
} from '../shared/wire.js'
import { FAILURE_TEXT_DETAILS_KEY, failureText, type FailureText } from '../shared/failure-text.js'

export { attachFailureText, failureText } from '../shared/failure-text.js'

/** 一次失败的结构：码、上屏原文、可选 cause 与结构化附带物（对齐官方 `rpcErrorSchema` 第三件）。 */
export interface VerbError extends Error {
  code: string
  details?: Record<string, unknown>
  cause?: unknown
}

export function verbError(
  code: VerbCode,
  message: string,
  cause?: unknown,
  details?: Record<string, unknown>,
  text?: FailureText,
): VerbError {
  const e = new Error(message) as VerbError
  e.code = SESSION_DELETE_CODES[code]
  if (cause !== undefined) e.cause = cause
  const merged = text === undefined ? details : { ...details, [FAILURE_TEXT_DETAILS_KEY]: text }
  if (merged !== undefined) e.details = merged
  return e
}

/** 带**文案码**的动词失败：句子归浏览器半（`failure.*` 键），这里只交码与插值参数。 */
export function verbErrorText(
  code: VerbCode,
  text: FailureText,
  message: string,
  cause?: unknown,
  details?: Record<string, unknown>,
): VerbError {
  return verbError(code, message, cause, details, text)
}

/** `trash-empty` 的原文：有具体条目就点名那个 id，拿不到时只报通用那句。 */
export function trashEmpty(entryId?: string): VerbError {
  return verbErrorText(
    'trash-empty',
    failureText('entry-missing'),
    entryId === undefined ? '回收站里没有这一条' : `回收站里没有这一条：${entryId}`,
  )
}

/** 路由自检用的失败：带 HTTP 状态语义，**不**冒充五个动词码。
 *  `bad-request` 把原文当参数带走：不带的话 4xx 就只剩一句「请求被拒绝」，配置项范围、检索词上限
 *  这些用户真正要读的原因全被吞掉（原来那句原文是上屏物，现在由浏览器半拼回句子里）。 */
const ROUTE_TEXT: Record<RouteCode, (message: string) => FailureText> = {
  // 参数无条件给：模板的洞是静态的，靠「占位符缺席就原样留下」兜底等于把 `{reason}` 漏到界面上。
  'bad-request': (message) => failureText('bad-request', { reason: message }),
  'bad-method': () => failureText('bad-method'),
  'not-found-route': () => failureText('route-missing'),
}

export function routeError(code: RouteCode, httpStatus: number, message: string): VerbError & { httpStatus: number } {
  const e = verbError('io', message, undefined, undefined, ROUTE_TEXT[code](message)) as VerbError & {
    httpStatus: number
  }
  e.code = SESSION_DELETE_CODES[code]
  e.httpStatus = httpStatus
  return e
}

/** 一条回滚步骤失败的标签句：label 说「这一步在退什么」，原文带出那一步抛的东西。
 *  调用方不许另抄格式，否则同一个失败会上屏三个说法。 */
export function rollbackReason(label: string, error: unknown): string {
  return `${label}：${error instanceof Error ? error.message : String(error)}`
}

/** 内层错误已经挂着的回滚失败（成员自己的就地回滚失败时会有）。组级 catch 再包一次时不能丢。 */
function carriedRollbackFailures(error: unknown): string[] {
  const raw = (error as { details?: { rollbackFailures?: unknown } } | undefined)?.details?.rollbackFailures
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : []
}

/** 原错误保留，回滚失败作为 `details.rollbackFailures` 上线；内层的回滚失败要并进来。
 *  **原错误 details 的其余键原样保留**：孤儿清理的部分回执挂在它上面，整份替换会把已删除报成 0。 */
export function withRollbackFailures(error: unknown, failures: readonly string[]): VerbError {
  const code = verbCodeOf(error) ?? 'io'
  const carried = carriedRollbackFailures(error)
  const merged = [...new Set([...carried, ...failures])]
  const base = error instanceof Error ? error.message : String(error)
  // 内层消息已经带过标签时不再重复标签，但外层新出现的失败仍要进原文（不能只进 details）。
  const extra = failures.filter((failure) => !carried.includes(failure))
  const message = base.includes('；回滚未完成：')
    ? extra.length > 0
      ? `${base}；${extra.join('；')}`
      : base
    : `${base}；回滚未完成：${merged.join('；')}`
  const priorDetails = (error as { details?: Record<string, unknown> } | null | undefined)?.details
  return verbError(
    code,
    message,
    error,
    { ...priorDetails, rollbackFailures: merged },
    failureText('rollback-incomplete', { reasons: merged }),
  )
}

/* ---------------- 宿主抛出物 → 过线失败信封 ---------------- */
/** 五个码的家同样在 `shared/errors.ts`（`io` 是唯一兜底）——这里只是取来用，不再抄第二份。 */
type Code = VerbCode

/** 宿主两条类型化错误 → 我们的码。类不可 import（跨插件值 import 是红线；且宿主包与运行中的宿主不同代）
 *  ⇒ 按官方构造器写死的 `this.name` 认。证据：asar `dsh/node_modules/@deepseek-ai/dsh-workspace/lib/index.js` 里
 *  `WorkspaceUnknownSessionError` / `WorkspaceActiveSessionError` 两个类各自的 `this.name = "<类名>"` 赋值。 */
const HOST_ERROR_CODE: Record<string, Code> = {
  WorkspaceUnknownSessionError: 'not-found',
  WorkspaceActiveSessionError: 'live',
}

/** cause 链上第一个宿主类型化错误本身（字段当 `details` 用）；深度有界，查表必须 `hasOwn`。 */
function hostErrorOf(error: unknown): { host: Error & { name: string }; code: Code } | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 8; depth++) {
    if (current === null || typeof current !== 'object') return undefined
    const name = (current as { name?: unknown }).name
    // 必须 `hasOwn`：`in` 会命中 `Object.prototype`，抛出的东西叫 `constructor` 就会拿回一个函数当码。
    if (typeof name === 'string' && Object.hasOwn(HOST_ERROR_CODE, name)) {
      const code = HOST_ERROR_CODE[name]
      if (code !== undefined) return { host: current as Error & { name: string }, code }
    }
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}

/** 上屏原文：`Error` 与非 Error 的 `message` 字符串都照取，其余 `String()`。 */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return String(error)
}

/** 官方 `<域>/<名>` 形状的 code。动词码也是这个形状，所以调用方另要**排除本域**才作数。 */
const OFFICIAL_CODE = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/

/** 抛出物自己身上挂的结构化字段（`sessionId` / `workspaceId` / `path` / `activity`）；一件都没有就 `undefined`。
 *  `activity` 过一遍 JSON 往返，既保结构也避开循环引用。 */
function ownDetailsOf(error: unknown): Record<string, unknown> | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const out: Record<string, unknown> = {}
  const source = error as Record<string, unknown>
  for (const key of ['sessionId', 'workspaceId', 'path']) {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- 不信任过线值：`typeof` 只把类型面收成 string，断言在这里是给"过线 JSON 的字段真值"留的显式痕迹（类型面与运行时形状分开记账）。
    if (typeof source[key] === 'string') out[key] = source[key] as string
  }
  if (source.activity !== undefined) {
    try {
      out.activity = JSON.parse(JSON.stringify(source.activity))
    } catch {
      /* 循环引用的 activity 不归我修 */
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** 一个可以过线的 details 对象（数组与 null 不算；官方是 `z.record`）。 */
function isDetailsRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `details` 的来历，就近优先：自己挂着的 `details`（官方 `RemoteError` 那件）→ 自己身上的字段 → 无。 */
function detailsOf(error: unknown): Record<string, unknown> | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const carried = (error as { details?: unknown }).details
  if (isDetailsRecord(carried)) return carried
  return ownDetailsOf(error)
}

/** 把任意抛出物折成失败信封里的三件（本文件唯一那张映射表）。
 *  已经是远程失败 / 带官方形状 code / 我们的动词码 ⇒ 原样过桥，details 一起带；
 *  宿主类型化错误（自身或 cause 链上）⇒ 映射成 `live` / `not-found`；动词把它包成 `io` 时只挂在 cause 上。
 *  其余 ⇒ `io`，message 保留原文。返回线上形状，不是 `Error`。 */
export function toRemoteFailure(error: unknown): RemoteFailure {
  if (isDSHRemoteError(error)) {
    const carried = (error as { details?: unknown }).details
    return {
      code: error.code,
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-conversion -- 镜像是谎：过线 JSON 的 message 未必是 string；String() 是运行时归一。
      message: String(error.message),
      ...(isDetailsRecord(carried) ? { details: carried } : {}),
    }
  }

  const raw = (error as { code?: unknown } | undefined)?.code
  if (typeof raw === 'string' && OFFICIAL_CODE.test(raw) && !isSessionDeleteCodeError(error)) {
    const details = detailsOf(error)
    return { code: raw, message: messageOf(error), ...(details === undefined ? {} : { details }) }
  }
  const fromVerb = verbCodeOf(error)

  const host = hostErrorOf(error)
  // 「就近优先」：动词在抛出处挂的 details 比 cause 上的宿主字段更近，前者有就用前者。
  const own = detailsOf(error) ?? (host === undefined ? undefined : detailsOf(host.host))
  if (host === undefined && fromVerb === undefined && typeof raw === 'string' && raw.includes('/')) {
    // 形状像 code 但不是官方域、也不是我们的动词码（`sessiondelete/nope` 那类）⇒ 兜 io，但原文与 details 都照带：
    // 路由自检码（`sessiondelete/bad-request` 等）**只在这条分支**过桥，丢了 details 它们的文案码就到不了浏览器半。
    return {
      code: SESSION_DELETE_CODES.io,
      message: messageOf(error),
      ...(own === undefined ? {} : { details: own }),
    }
  }
  const code = host !== undefined ? host.code : (fromVerb ?? 'io')
  return { code: SESSION_DELETE_CODES[code], message: messageOf(error), ...(own === undefined ? {} : { details: own }) }
}
