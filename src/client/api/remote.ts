/**
 * 浏览器半的取数通道：同源 fetch 宿主 `connection.fetch` 的 exact 路由。一次调用只有一种落地面
 * `RemoteOutcome<T>`——信封解析、401/403 原文、非信封诊断与网络失败都在这里收口（无 raw 层、不抛）。
 *
 * 路径与方法只从 `src/shared/routes.ts` 的 `ROUTES` 投影，地址归 `api-base.ts`；鉴权归宿主 `/api`（ADR-0033）。
 */
import { isSlowApplyRequest } from '../../shared/apply-actions.js'
import {
  WIRE_VALUE_GUARDS,
  isRemoteResult,
  type ApplyOutcome,
  type ApplyValueByAction,
  type ArchiveDetailWire,
  type ArchiveListWire,
  type AttachmentCleanupWire,
  type AttachmentOrphanReportWire,
  type CapabilitiesWire,
  type FilterPreviewWire,
  type OrphanReportWire,
  type ProjectionCacheCleanupWire,
  type ProjectionCacheOrphanReportWire,
  type ProjectionWarmWire,
  type PurgeStatsWire,
  type PurgeSelectionWire,
  type ReleasePreviewWire,
  type RemoteFailure,
  type RowTitlesWire,
  type SearchPageWire,
  type SearchPreviewWire,
  type SearchScopeWire,
  type TrashDetailWire,
  type TrashRowWire,
  type WireValueGuard,
  type WriteProgressWire,
} from '../../shared/wire.js'
import { PARAMS, ROUTES, type ApplyAction, type FilterMoveGuard } from '../../shared/routes.js'
import { apiPath } from './api-base.js'
import { CLIENT_UNKNOWN_CODE, missingOutcomeMessage, readSingleReceipt } from './receipt.js'
import {
  failureText,
  FAILURE_TEXT_DETAILS_KEY,
  type FailureTextCode,
  type FailureTextParams,
} from '../../shared/failure-text.js'
import { localizeFailure } from '../lib/failure.js'

/** 下面这些只读面都是 `shared/wire.ts` 的别名：形状的家只在那边（`ADR-0003`）。 */
export type TrashEntryLike = TrashRowWire

export type PurgeResultLike = PurgeStatsWire
export type ApplyGuard = FilterMoveGuard | { readonly selectionCode: string }

/** 回收站单条详情：线上只有日志里读出来的那几件，清册已有字段不过线（组件按 `entryId` 与手上清单配对）；
 *  例外是 `subagents`——孩子不在客户端清单里，只能随详情过线（单级随详情带出）。 */
export type TrashDetailLike = TrashDetailWire

export type ArchiveListLike = ArchiveListWire

/** 归档单条详情：基座 + sessionId，无 `entryId`；子会话段是只读投影，来源与回收站不同。 */
export type ArchiveDetailLike = ArchiveDetailWire

/** 检索一页：标题命中（首页即给全）+ 正文命中一页 + 续扫游标。 */
export type SearchPageLike = SearchPageWire

/** 一条正文命中的窗口（前邻 / 命中 / 后邻）与本会话内命中序号。 */
export type SearchPreviewLike = SearchPreviewWire

export interface FilterPreviewInput {
  readonly idPrefix?: string
  readonly titleQuery?: string
  readonly unownedOnly?: boolean
  readonly archivedOnly?: boolean
}

/** 信封与失败形状的家在 `shared/wire.js`：浏览器半不补标记位、不抛失败（异常 → 失败面是 Node 半的活）。 */
export type RemoteOutcome<T> = { ok: true; value: T } | { ok: false; failure: RemoteFailure }

/** 唯一取数 interface：生产是同源 fetch（{@link createHttpRemote}），测试是内存假件；没有第二条 raw 信封面。 */
export interface SessionDeleteRemote {
  /** 探测专用零成本 GET；`signal` 由探测方给——半开连接不能把 `activate` 吊住。 */
  ping(signal?: AbortSignal): Promise<RemoteOutcome<string>>
  /** 只读能力探测：启动时与 `/ping` 各问一次；服务端没有这一段（旧版本 404）时调用方按「未知」处理。
   *  `signal` 由探测方给——可选读不能把 `activate` 吊住。 */
  capabilities(signal?: AbortSignal): Promise<RemoteOutcome<CapabilitiesWire>>
  list(signal?: AbortSignal): Promise<RemoteOutcome<TrashEntryLike[]>>
  purgeSelection(selectionCode: string, signal?: AbortSignal): Promise<RemoteOutcome<PurgeSelectionWire>>
  /** 纯读：确认框打开时现测选中组的「将释放」字节；缺席的 id = 测不到（客户端落「无法测量」）。 */
  releasePreview(ids: readonly string[], signal?: AbortSignal): Promise<RemoteOutcome<ReleasePreviewWire>>
  /** 纯读：扫描无主子会话；不清理（清理是 `apply` 的 `orphan-clean`），读不到是失败，不折成「零条残留」。 */
  scanOrphans(signal?: AbortSignal): Promise<RemoteOutcome<OrphanReportWire>>
  /** 纯读：`.dsh` 内无引用图片对象的数量、字节与预览清单（引用源读不出是失败，不折成 0）。 */
  scanAttachmentOrphans(signal?: AbortSignal): Promise<RemoteOutcome<AttachmentOrphanReportWire>>
  /** 聚合写：只删上一条报告那一刻无引用的图片对象，回 `AttachmentCleanupWire`。 */
  cleanAttachmentOrphans(): Promise<RemoteOutcome<AttachmentCleanupWire>>
  /** 纯读：`session_projcache` 里找不到会话痕迹的记录条数（判据住 `src/server/services/trash/projection-cache.ts`）；读不出是失败。 */
  scanProjectionCacheOrphans(signal?: AbortSignal): Promise<RemoteOutcome<ProjectionCacheOrphanReportWire>>
  /** 聚合写：现扫一遍，只删这一刻仍找不到会话痕迹的投影缓存记录，回 `ProjectionCacheCleanupWire`。 */
  cleanProjectionCacheOrphans(): Promise<RemoteOutcome<ProjectionCacheCleanupWire>>
  detail(entryId: string, before?: number, signal?: AbortSignal): Promise<RemoteOutcome<TrashDetailLike>>
  /** 纯读：归档清单。`{ available: false }` 是成功信封里的显式「语料不可见」，不是失败。 */
  archiveList(signal?: AbortSignal): Promise<RemoteOutcome<ArchiveListLike>>
  /** 纯读：归档单条详情（subagent 闭包成员也行；寻址红线：只传 id）。 */
  archiveDetail(
    sessionId: string,
    before?: number,
    rootSessionId?: string,
    signal?: AbortSignal,
  ): Promise<RemoteOutcome<ArchiveDetailLike>>
  /** 纯读：按 ID 前缀 / 标题关键字 / 来源范围筛选预览待移入回收站的会话。 */
  filterPreview(input: FilterPreviewInput, signal?: AbortSignal): Promise<RemoteOutcome<FilterPreviewWire>>
  /** 纯读：按 id 补读窗口里冷行的标题 / label（服务端只为这些行开日志；`available:false` = 旧宿主没这一面）。 */
  rowTitles(ids: readonly string[], signal?: AbortSignal): Promise<RemoteOutcome<RowTitlesWire>>
  /** 写动作：维护卡的全量补暖，一块一趟；`nextCursor` 缺席即扫完。走慢请求档。 */
  warmProjectionCache(cursor?: string): Promise<RemoteOutcome<ProjectionWarmWire>>
  /** 纯读：按查询串扫一档语料（`scope` 只用来选段名，见实现处的投影）；`cursor` 缺省是首页，`null` 即扫完。 */
  search(
    input: {
      readonly scope: SearchScopeWire
      readonly query: string
      readonly cursor?: string
    },
    signal?: AbortSignal,
  ): Promise<RemoteOutcome<SearchPageLike>>
  /** 纯读：一条正文命中的窗口；只服务正文命中，标题命中走 `detail`。 */
  searchPreview(
    input: {
      readonly scope: SearchScopeWire
      readonly query: string
      readonly rowId: string
      readonly messageIndex: number
    },
    signal?: AbortSignal,
  ): Promise<RemoteOutcome<SearchPreviewLike>>
  /** 一组 id 上的同一动作：顶层 `ok:false` 只表示整次调用没办成，单条成败住在 `ApplyOutcome` 里。 */
  applyOutcomes(action: ApplyAction, ids: readonly string[], guard?: ApplyGuard): Promise<RemoteOutcome<ApplyOutcome[]>>
  emptyTrash(): Promise<RemoteOutcome<PurgeResultLike>>
  /** 纯读：在飞写入的进度快照（`idle` = 没写在飞，是成功值不是失败）。进度是小读，走独立短上限。 */
  progress(signal?: AbortSignal): Promise<RemoteOutcome<WriteProgressWire>>
}

export type ProgressDeps = Pick<SessionDeleteRemote, 'progress'>

/** 需要那一段 `/apply` 的组件只要这一段 deps（单条非写调用见 {@link applyOne}，写动作走 `./write-seats.ts` 的七个座位）；
 *  `progress` 随身是因为写身份认领轮询（`./use-write-progress.ts`）跟写动作同一批组件进出，共用一份 deps。 */
export type OneShotDeps = Pick<SessionDeleteRemote, 'applyOutcomes' | 'progress'>

type RouteSeg = (typeof ROUTES)[keyof typeof ROUTES]

/** 宿主 `/api` 的 401/403 是纯文本，不是本插件信封：固定中文原文只住这里（浏览器半唯一消费者）。 */
const UNTRUSTED_MESSAGE = '非受信来源'
const UNAUTHENTICATED_MESSAGE = '需要宿主的 Web 身份：请用 dsh web 打印的那一行 URL 打开页面后重试'

function requestInit(route: RouteSeg, payload: Record<string, unknown>): RequestInit {
  if (route.method === 'GET') return { method: 'GET' }
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }
}

/** 非信封响应 → 一条失败。401/403 的纯文本是身份/归属失败，不是「回的不是信封」。 */
function diagnostic(status: number): RemoteFailure {
  if (status === 401) return channelFailure(UNAUTHENTICATED_MESSAGE, 'unauthenticated')
  if (status === 403) return channelFailure(UNTRUSTED_MESSAGE, 'untrusted-origin')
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
async function requestOutcome<T>(
  route: RouteSeg,
  payload: Record<string, unknown>,
  guard: WireValueGuard<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RemoteOutcome<T>> {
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
  if (signal === undefined) {
    // 没有调用方的 signal：这一趟只归超时管。
  } else if (signal.aborted) {
    clock.abortedByCaller = true
    controller.abort()
  } else {
    signal.addEventListener('abort', relayAbort, { once: true })
  }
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
          ...requestInit(route, payload),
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
    if (!isRemoteResult(body)) return { ok: false, failure: diagnostic(response.status) }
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

/**
 * `scope → 段名` 的**唯一投影**（与 `archive-list` / `archive-detail` 的分段同构）：视图只交 scope，不认识段名。
 * `satisfies Record<SearchScopeWire, …>` 是闸：范围名单多一档而这里没补，编译不过（不会静默落到回收站段）。
 */
const SEARCH_ROUTE_OF = {
  trash: {
    page: ROUTES.search,
    preview: ROUTES.searchPreview,
    pageGuard: WIRE_VALUE_GUARDS.search,
    previewGuard: WIRE_VALUE_GUARDS.searchPreview,
  },
  archive: {
    page: ROUTES.archiveSearch,
    preview: ROUTES.archiveSearchPreview,
    pageGuard: WIRE_VALUE_GUARDS.archiveSearch,
    previewGuard: WIRE_VALUE_GUARDS.archiveSearchPreview,
  },
} as const satisfies Record<
  SearchScopeWire,
  {
    readonly page: RouteSeg
    readonly preview: RouteSeg
    readonly pageGuard: WireValueGuard<SearchPageWire>
    readonly previewGuard: WireValueGuard<SearchPreviewWire>
  }
>

/**
 * 唯一生产 adapter：同源 fetch，不拼 host、不认 origin——页面本身从宿主加载，同源是这条通道的全部前提；
 * 路径由 `api-base.ts` 从 `document.baseURI` 目录与 `/api` 前缀拼出（反代到 `/dsh/` 时得到 `/dsh/api/...`）。
 * 鉴权归宿主 `/api` bridge（ADR-0033），凭据是宿主页面访问换来的 cookie，不是插件自己的秘密。
 */
export function createHttpRemote(options: HttpRemoteOptions = {}): SessionDeleteRemote {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
  const slowTimeoutMs = options.timeoutMs ?? SLOW_REQUEST_TIMEOUT_MS
  return {
    ping: (signal) => requestOutcome<string>(ROUTES.ping, {}, WIRE_VALUE_GUARDS.ping, timeoutMs, signal),
    capabilities: (signal) =>
      requestOutcome<CapabilitiesWire>(ROUTES.capabilities, {}, WIRE_VALUE_GUARDS.capabilities, timeoutMs, signal),
    // 清单测量工作量随回收站会话数量线性变长，大批量移入后需走慢请求档防 30s 超时。
    list: (signal) => requestOutcome<TrashEntryLike[]>(ROUTES.list, {}, WIRE_VALUE_GUARDS.list, slowTimeoutMs, signal),
    purgeSelection: (selectionCode, signal) =>
      requestOutcome<PurgeSelectionWire>(
        ROUTES.purgeSelection,
        { [PARAMS.selectionCode]: selectionCode },
        WIRE_VALUE_GUARDS.purgeSelection,
        slowTimeoutMs,
        signal,
      ),
    scanOrphans: (signal) =>
      requestOutcome<OrphanReportWire>(ROUTES.orphans, {}, WIRE_VALUE_GUARDS.orphans, slowTimeoutMs, signal),
    scanAttachmentOrphans: (signal) =>
      requestOutcome<AttachmentOrphanReportWire>(
        ROUTES.attachmentOrphans,
        {},
        WIRE_VALUE_GUARDS.attachmentOrphans,
        slowTimeoutMs,
        signal,
      ),
    cleanAttachmentOrphans: () =>
      requestOutcome<AttachmentCleanupWire>(
        ROUTES.attachmentClean,
        {},
        WIRE_VALUE_GUARDS.attachmentClean,
        slowTimeoutMs,
      ),
    scanProjectionCacheOrphans: (signal) =>
      requestOutcome<ProjectionCacheOrphanReportWire>(
        ROUTES.projectionOrphans,
        {},
        WIRE_VALUE_GUARDS.projectionOrphans,
        slowTimeoutMs,
        signal,
      ),
    cleanProjectionCacheOrphans: () =>
      requestOutcome<ProjectionCacheCleanupWire>(
        ROUTES.projectionClean,
        {},
        WIRE_VALUE_GUARDS.projectionClean,
        slowTimeoutMs,
      ),
    detail: (entryId, before, signal) =>
      requestOutcome<TrashDetailLike>(
        ROUTES.detail,
        {
          [PARAMS.entryId]: entryId,
          ...(before === undefined ? {} : { [PARAMS.before]: before }),
        },
        WIRE_VALUE_GUARDS.detail,
        timeoutMs,
        signal,
      ),
    // 归档清单工作量随盘上全量会话数线性变长，归入慢请求档避免冷读撞 30s 超时。
    archiveList: (signal) =>
      requestOutcome<ArchiveListLike>(ROUTES.archiveList, {}, WIRE_VALUE_GUARDS.archiveList, slowTimeoutMs, signal),
    releasePreview: (ids, signal) =>
      requestOutcome<ReleasePreviewWire>(
        ROUTES.releasePreview,
        {
          [PARAMS.ids]: [...ids],
        },
        WIRE_VALUE_GUARDS.releasePreview,
        slowTimeoutMs,
        signal,
      ),
    // 窗口补读是一块日志读，量级与单条详情同档；不用慢档，慢档留给全量扫描。
    rowTitles: (ids, signal) =>
      requestOutcome<RowTitlesWire>(
        ROUTES.rowTitles,
        { [PARAMS.ids]: [...ids] },
        WIRE_VALUE_GUARDS.rowTitles,
        timeoutMs,
        signal,
      ),
    warmProjectionCache: (cursor) =>
      requestOutcome<ProjectionWarmWire>(
        ROUTES.projectionWarm,
        {
          ...(cursor === undefined ? {} : { [PARAMS.cursor]: cursor }),
        },
        WIRE_VALUE_GUARDS.projectionWarm,
        slowTimeoutMs,
      ),
    archiveDetail: (sessionId, before, rootSessionId, signal) =>
      requestOutcome<ArchiveDetailLike>(
        ROUTES.archiveDetail,
        {
          [PARAMS.sessionId]: sessionId,
          ...(before === undefined ? {} : { [PARAMS.before]: before }),
          ...(rootSessionId === undefined ? {} : { [PARAMS.rootSessionId]: rootSessionId }),
        },
        WIRE_VALUE_GUARDS.archiveDetail,
        timeoutMs,
        signal,
      ),
    filterPreview: (input, signal) => {
      const idPrefix = input.idPrefix?.trim()
      const titleQuery = input.titleQuery?.trim()
      return requestOutcome<FilterPreviewWire>(
        ROUTES.filterPreview,
        {
          ...(idPrefix === undefined || idPrefix === '' ? {} : { [PARAMS.idPrefix]: idPrefix }),
          ...(titleQuery === undefined || titleQuery === '' ? {} : { [PARAMS.titleQuery]: titleQuery }),
          ...(input.unownedOnly === undefined ? {} : { [PARAMS.unownedOnly]: input.unownedOnly }),
          ...(input.archivedOnly === undefined ? {} : { [PARAMS.archivedOnly]: input.archivedOnly }),
        },
        WIRE_VALUE_GUARDS.filterPreview,
        slowTimeoutMs,
        signal,
      )
    },
    // 检索是「读整本日志」的重活：走慢档超时（单条详情那档 30s 不够一整页扫描），续页由浏览器半自己控制节奏。
    search: (input, signal) =>
      requestOutcome<SearchPageLike>(
        SEARCH_ROUTE_OF[input.scope].page,
        {
          [PARAMS.query]: input.query,
          ...(input.cursor === undefined ? {} : { [PARAMS.cursor]: input.cursor }),
        },
        SEARCH_ROUTE_OF[input.scope].pageGuard,
        slowTimeoutMs,
        signal,
      ),
    searchPreview: (input, signal) =>
      requestOutcome<SearchPreviewLike>(
        SEARCH_ROUTE_OF[input.scope].preview,
        {
          [PARAMS.query]: input.query,
          [PARAMS.rowId]: input.rowId,
          [PARAMS.messageIndex]: input.messageIndex,
        },
        SEARCH_ROUTE_OF[input.scope].previewGuard,
        slowTimeoutMs,
        signal,
      ),
    // 慢请求分档：聚合写恒慢；其余动作一批多个 id 时也慢（逐条搬目录 / 写清册随条数线性增长）。
    applyOutcomes: (action, ids, guard) =>
      requestOutcome<ApplyOutcome[]>(
        ROUTES.apply,
        {
          [PARAMS.action]: action,
          [PARAMS.ids]: [...ids],
          ...(guard === undefined
            ? {}
            : 'selectionCode' in guard
              ? { [PARAMS.selectionCode]: guard.selectionCode }
              : { [PARAMS.filterGuard]: guard }),
        },
        WIRE_VALUE_GUARDS.apply,
        isSlowApplyRequest(action, ids.length) ? slowTimeoutMs : timeoutMs,
      ),
    emptyTrash: () => requestOutcome<PurgeResultLike>(ROUTES.empty, {}, WIRE_VALUE_GUARDS.empty, slowTimeoutMs),
    // 进度是遥测小读：独立短上限，半开连接不把 300ms 轮询的脸冻在旧帧。
    progress: (signal) =>
      requestOutcome<WriteProgressWire>(ROUTES.progress, {}, WIRE_VALUE_GUARDS.progress, PROGRESS_TIMEOUT_MS, signal),
  }
}

/** 探测默认上限：5s。超时信号由 `AbortSignal.timeout` 产生，取数面把它转发给 fetch，`activate` 不会永远吊在一条半开连接上。 */
export const PROBE_TIMEOUT_MS = 5000

/** 探测的可选覆盖：**生产不传**（只用 {@link PROBE_TIMEOUT_MS}）；存在只为让「超时算探测不过」在测试里跑到。 */
export interface ProbeOptions {
  readonly timeoutMs?: number
}

/**
 * 探测唯一通道：一次 `GET /ping` 回成功信封（`pong`）才注册入口；401/403 与任何失败都不装禁用态。
 * 往返有 5s 上限，超时与网络失败同样是「这一代不可用」，不自动重试（刷新才会再探）；失败在 console 留原因。
 *
 * 上限用 `AbortSignal.timeout`（平台原语，2022 年起 widely available）：这里没有「取消这一趟」的第二
 * 个入口——探测是单发、无人回撤，`clearTimeout` 那一支也就没有必要。调用方 signal 仍由
 * `requestOutcome` 转发（见那里的 relayAbort），两者互不替代。
 */
export async function probeChannel(deps: SessionDeleteRemote, options: ProbeOptions = {}): Promise<boolean> {
  try {
    // 构造放 try 内：平台缺 `AbortSignal.timeout`（或 timeoutMs 非法）时是「这一代不可用」，
    // 不是把一次探测变成 reject——激活链没有第二处 catch，reject 等于条目挂不上。
    const timeout = AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS)
    const result = await deps.ping(timeout)
    if (!result.ok) {
      console.warn('[dsh-session-delete] 取数通道探测失败，入口不注册：', result.failure.code, result.failure.message)
      return false
    }
    if (result.value !== 'pong') {
      console.warn('[dsh-session-delete] 取数通道回的不是 pong，入口不注册：', result.value)
      return false
    }
    return true
  } catch (error) {
    console.warn('[dsh-session-delete] 取数通道打不通，入口不注册：', error)
    return false
  }
}

/** 可选能力探测：`/capabilities` 成功才交回能力摘要；旧服务端 404 / 任何失败都交回 `undefined`（未知），
 *  不把一次可选读变成激活失败。 */
export async function probeCapabilities(
  deps: Pick<SessionDeleteRemote, 'capabilities'>,
): Promise<CapabilitiesWire | undefined> {
  try {
    const result = await deps.capabilities(AbortSignal.timeout(PROBE_TIMEOUT_MS))
    return result.ok ? result.value : undefined
  } catch {
    return undefined
  }
}

/** N=1 的成功支：`value` 必然非空（null 已由 `readSingleReceipt` 折成协议错）；成败只认 `RemoteOutcome.ok`（ADR-0053）。 */
export type OneShotSuccess<A extends ApplyAction> = {
  readonly id: string
  readonly action: A
  readonly value: Exclude<ApplyValueByAction[A], null>
}

/** **N=1 的 `apply`**：按发出去的那个 id 取结果（取「第一条」会把别条成败安在这条头上），
 *  判读只走 {@link readSingleReceipt}；这里只把 verdict 折成同一落地面，不抛。 */
export async function applyOne<A extends ApplyAction>(
  deps: OneShotDeps,
  action: A,
  id: string,
): Promise<RemoteOutcome<OneShotSuccess<A>>> {
  const outcome = await deps.applyOutcomes(action, [id])
  if (!outcome.ok) return outcome
  const verdict = readSingleReceipt(action, id, outcome.value).byId.get(id)
  // `readSingleReceipt` 保证每个请求 id 都有一条 verdict；这一支只为类型收窄（别删）。
  if (verdict === undefined) {
    return { ok: false, failure: { code: CLIENT_UNKNOWN_CODE, message: missingOutcomeMessage(action, id) } }
  }
  if (verdict.kind === 'failed' || verdict.kind === 'neutral') return { ok: false, failure: verdict.error }
  if (verdict.kind === 'missing') {
    return { ok: false, failure: { code: CLIENT_UNKNOWN_CODE, message: verdict.message } }
  }
  return { ok: true, value: { id, action, value: verdict.value } }
}
