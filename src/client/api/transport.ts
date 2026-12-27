/**
 * 取数通道的**传输引擎**（从 remote.ts 拆出）：同源 fetch 一次往返 → 落地面 `RemoteOutcome`，
 * 永不抛；超时、调用方取消、非信封诊断与值形状闸都在这里收口（无 raw 层）。
 */
import {
  ATTACHMENT_SCOPE_HEADER,
  PARAMS,
  usesAttachmentScope,
  type AttachmentScope,
  type ROUTES,
} from '../../shared/routes.js'
import { isRemoteResult, type RemoteFailure, type WireValueGuard } from '../../shared/wire.js'
import { apiPath } from './api-base.js'
import { CLIENT_UNKNOWN_CODE } from './receipt.js'
import {
  FAILURE_TEXT_DETAILS_KEY,
  failureText,
  type FailureTextCode,
  type FailureTextParams,
} from '../../shared/failure-text.js'
import { localizeFailure } from '../lib/failure.js'

/** 一次请求的线上落地面：成功带值、失败带信封三件；两层都只此一种形状。 */
export type RemoteOutcome<T> = { ok: true; value: T } | { ok: false; failure: RemoteFailure }

export type RouteSeg = (typeof ROUTES)[keyof typeof ROUTES]

/** 宿主 `/api` 的 401/403 是纯文本，不是本插件信封：固定中文原文只住这里（浏览器半唯一消费者）。 */
const UNTRUSTED_MESSAGE = '非受信来源'
const UNAUTHENTICATED_MESSAGE = '需要宿主的 Web 身份：请用 dsh web 打印的那一行 URL 打开页面后重试'

function requestInit(route: RouteSeg, payload: Record<string, unknown>, scope: AttachmentScope): RequestInit {
  const headers: Record<string, string> = {}
  if (usesAttachmentScope(route.path, payload[PARAMS.action])) headers[ATTACHMENT_SCOPE_HEADER] = scope
  if (route.method === 'GET') return { method: 'GET', headers }
  return {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }
}

/** 非信封响应 → 一条失败。401/403 的纯文本是身份/归属失败，不是「回的不是信封」。 */
export function diagnosticFailure(status: number): RemoteFailure {
  if (status === 401) return channelFailure(UNAUTHENTICATED_MESSAGE, 'unauthenticated')
  if (status === 403) return channelFailure(UNTRUSTED_MESSAGE, 'untrusted-origin')
  if (status === 404) return channelFailure('接口不存在，请重启宿主并强制刷新页面。', 'route-missing')
  return channelFailure(`取数通道回的不是信封（HTTP ${String(status)}）`, 'channel-not-envelope', { status })
}

/** 一次普通请求的时长上限（探针另有更短的 5s 上限，见 {@link PROBE_TIMEOUT_MS}）。 */
export const REQUEST_TIMEOUT_MS = 30_000

/** 聚合读 / 批量写 / 清空的上限：工作量随盘上全量数据线性变长，共用 30s 会把「宿主还在干活」误判成超时。 */
export const SLOW_REQUEST_TIMEOUT_MS = 120_000

/** 进度是 300ms 轮询的遥测小读：半开连接最多冻结两秒，不能占满普通请求的 30 秒。 */
export const PROGRESS_TIMEOUT_MS = 2_000

/** 超时的中文原文：留作诊断线索；上屏走 `failure.channel-timeout`（见 `lib/failure.ts`、ADR-0107）。 */
export const REQUEST_TIMEOUT_MESSAGE = '取数通道超时：宿主没有在时限内回应'

/** 调用方自己中止这一趟（探测的 5s 上限）时的原文：与宿主超时分开，诊断才能指对人。 */
export const CALLER_ABORT_MESSAGE = '取数通道打不通：请求已被调用方中止'

/** 成功信封里的值形状不对时的固定中文原文（判形住 `src/shared/wire.ts` 的 `WIRE_VALUE_GUARDS`）。 */
export const CHANNEL_SHAPE_MESSAGE = '取数通道回的值形状不对'

/** 通道失败：原文留作诊断，上屏走 `details.text` 的码（句子住 `failure.*` 键）。这一层是唯一出口。 */
function channelFailure(message: string, code: FailureTextCode, params?: FailureTextParams): RemoteFailure {
  const failure = {
    code: CLIENT_UNKNOWN_CODE,
    message,
    details: { [FAILURE_TEXT_DETAILS_KEY]: failureText(code, params) },
  }
  // 本地化后只交「码 + 上屏原文」：`details.text` 是过线物，浏览器半不把它留在落地面。
  return { code: failure.code, message: localizeFailure(failure).message }
}

/** 超时竞速的哨兵值：`Promise.race` 里与 `Response` 区分开（真实的 fetch 不会回这个字符串）。 */
const TIMED_OUT = 'session-delete-request-timed-out'

/** 一次 HTTP 往返 → 落地面，**永不抛**：打不通、超时、非信封、值形状不对都归 `{ ok:false, failure }`；业务失败原样返回。
 *  超时用**自己的** `AbortController`，从发出算到正文读完；调用方 `signal` 与之联动，谁先 abort 都打断这一趟。 */
export async function requestOutcome<T>(
  route: RouteSeg,
  payload: Record<string, unknown>,
  guard: WireValueGuard<T>,
  timeoutMs: number,
  signal?: AbortSignal,
  attachmentScope: AttachmentScope = 'images-files-cache',
): Promise<RemoteOutcome<T>> {
  if (signal?.aborted === true) {
    return { ok: false, failure: channelFailure(CALLER_ABORT_MESSAGE, 'channel-aborted') }
  }
  const controller = new AbortController()
  /** 超时标记放对象里：只由定时器回调写、请求体里读，`let` 布尔会被控制流收窄成"永远 false"。 */
  const clock: { timedOut: boolean; abortedByCaller: boolean } = { timedOut: false, abortedByCaller: false }
  /** 上限到了：标超时 + 打断 fetch；就算底层 fetch 不认 `signal`，竞速那一边也保证这一趟按时落地。 */
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => {
      clock.timedOut = true
      controller.abort()
      resolve(TIMED_OUT)
    }, timeoutMs)
  })
  const relayAbort = (): void => {
    clock.abortedByCaller = true
    controller.abort()
  }
  if (signal !== undefined) signal.addEventListener('abort', relayAbort, { once: true })
  const timedOutFailure = (): RemoteOutcome<T> => ({
    ok: false,
    failure: channelFailure(REQUEST_TIMEOUT_MESSAGE, 'channel-timeout'),
  })
  const callerAbortFailure = (): RemoteOutcome<T> => ({
    ok: false,
    failure: channelFailure(CALLER_ABORT_MESSAGE, 'channel-aborted'),
  })
  /** 打断的唤醒面：`fetch`/`json()` 可能**不认** signal（桩件、旧中间层），不能让竞速只等它们自己醒。 */
  const CALLER_ABORTED = 'session-delete-request-caller-aborted'
  let onCallerAbort: (() => void) | undefined
  const callerAborted = new Promise<typeof CALLER_ABORTED>((resolve) => {
    onCallerAbort = () => resolve(CALLER_ABORTED)
    if (controller.signal.aborted) onCallerAbort()
    else controller.signal.addEventListener('abort', onCallerAbort, { once: true })
  })
  try {
    let response: Response
    try {
      const first = await Promise.race([
        fetch(apiPath(route.path), {
          ...requestInit(route, payload, attachmentScope),
          signal: controller.signal,
        }),
        timeout,
        callerAborted,
      ])
      if (first === TIMED_OUT) return timedOutFailure()
      if (first === CALLER_ABORTED) {
        return clock.timedOut ? timedOutFailure() : callerAbortFailure()
      }
      response = first
    } catch (reason) {
      if (clock.timedOut) return timedOutFailure()
      if (clock.abortedByCaller) return callerAbortFailure()
      const cause = reason instanceof Error ? reason.message : String(reason)
      return { ok: false, failure: channelFailure(`取数通道打不通：${cause}`, 'channel-unreachable', { cause }) }
    }
    let body: unknown
    // 正文也必须在同一颗计时器下：`AbortController` 不保证拿到响应头后的 `response.json()` 会及时 rejection，
    // 不把「响应头到了、正文永远不结束」留给调用方吊死（`Promise.resolve().then` 把同步抛错也折成 rejection）。
    const readBody = Promise.resolve()
      .then(() => response.json())
      .then((value: unknown) => ({ kind: 'json' as const, value }))
      .catch(() => ({ kind: 'invalid' as const }))
    const bodyOutcome = await Promise.race([
      readBody,
      timeout.then(() => ({ kind: 'timeout' as const })),
      callerAborted.then(() => ({ kind: 'aborted' as const })),
    ])
    if (bodyOutcome.kind === 'timeout' || clock.timedOut) return timedOutFailure()
    if (bodyOutcome.kind === 'aborted' || clock.abortedByCaller) return callerAbortFailure()
    if (bodyOutcome.kind === 'json') body = bodyOutcome.value
    if (!isRemoteResult(body)) return { ok: false, failure: diagnosticFailure(response.status) }
    if (!body.ok) return { ok: false, failure: localizeFailure(body.error) }
    // 信封对、值不对：形状漂移不许喂给组件（少一格就是 `undefined` 上屏 / 渲染炸掉）。
    if (!guard(body.value)) {
      console.warn('[dsh-session-delete] 取数通道回的值形状不对，按失败处理：', route.path)
      return { ok: false, failure: channelFailure(CHANNEL_SHAPE_MESSAGE, 'channel-shape') }
    }
    return { ok: true, value: body.value }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', relayAbort)
    if (onCallerAbort !== undefined) controller.signal.removeEventListener('abort', onCallerAbort)
  }
}

/** `createHttpRemote` 的可选覆盖：**生产不传**（按段用两档上限）。存在只为让超时支在测试里真的跑到，不必等 30/120 秒。 */
export interface HttpRemoteOptions {
  readonly timeoutMs?: number
}
