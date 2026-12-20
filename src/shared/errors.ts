/**
 * 失败码的唯一家：域、动词码、路由自检码与两半共用的读法（ADR-0003）。
 * 失败信封的形状在 `wire-envelope.ts`；Node 半的错误映射在 `server/errors.ts`。
 */

/** 失败码的域。与宿主官方域（`workspace/*`、`session/*`…）不重名。 */
export const SESSION_DELETE_ERROR_DOMAIN = 'sessiondelete'

/** 五个**动词码**（本文件那张表）。`io` 是唯一兜底。 */
export const VERB_CODES = ['live', 'not-found', 'trash-empty', 'project-missing', 'io'] as const
export type VerbCode = (typeof VERB_CODES)[number]

/** 三个**路由自检码**：请求本身不对，不是一次操作的结果（它们带 HTTP 状态，见 `api/dispatch.ts`）。 */
export const ROUTE_CODES = ['bad-method', 'not-found-route', 'bad-request'] as const
export type RouteCode = (typeof ROUTE_CODES)[number]

/** 完整码（`sessiondelete/<后缀>`）：`Record` 是闸，加后缀忘了这里或写错字面量都编译不过。 */
export type AllCodeSuffix = VerbCode | RouteCode

export const SESSION_DELETE_CODES: Record<AllCodeSuffix, `sessiondelete/${AllCodeSuffix}`> = {
  live: 'sessiondelete/live',
  'not-found': 'sessiondelete/not-found',
  'trash-empty': 'sessiondelete/trash-empty',
  'project-missing': 'sessiondelete/project-missing',
  io: 'sessiondelete/io',
  'bad-method': 'sessiondelete/bad-method',
  'not-found-route': 'sessiondelete/not-found-route',
  'bad-request': 'sessiondelete/bad-request',
}

/** 失败码的前缀。读码只走下面两条，别在调用点各写一份字面量。 */
const CODE_PREFIX = `${SESSION_DELETE_ERROR_DOMAIN}/`

/** 官方 `<域>/<名>` 形状的码：域与名各只含小写字母、数字和连字符。
 *  本仓的码也走这个形状；两边共用这一条判定，调用点不各写一份。 */
const DOMAIN_CODE = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/

/** 值是不是 `<域>/<名>` 形状的失败码。只判形状，不判域是否在册。 */
export function isDomainErrorCode(value: unknown): value is string {
  return typeof value === 'string' && DOMAIN_CODE.test(value)
}

/** `error.code` 是不是本仓的失败形状：只认前缀，后缀在不在册是 {@link verbCodeOf} 的问题。 */
export function isSessionDeleteCodeError(error: unknown): boolean {
  const raw = (error as { code?: unknown } | undefined)?.code
  return typeof raw === 'string' && raw.startsWith(CODE_PREFIX)
}

/** `error.code` 折回动词词：前缀与后缀两件都成立才交回；路由自检码与别域的码一律 `undefined`。 */
export function verbCodeOf(error: unknown): VerbCode | undefined {
  const raw = (error as { code?: unknown } | undefined)?.code
  if (typeof raw !== 'string' || !raw.startsWith(CODE_PREFIX)) return undefined
  const suffix = raw.slice(CODE_PREFIX.length)
  return (VERB_CODES as readonly string[]).includes(suffix) ? (suffix as VerbCode) : undefined
}
