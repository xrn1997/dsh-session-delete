/** /dsh-session-delete-api 的分发核心：只负责路由记录的执行。
 *  传输适配器只有 `connection-route.ts` 一个（ADR-0033）；这里收已解析的请求，做查表 → 按段注入窄面 → 跑处理。
 *  请求本身不对用 4xx；操作失败回 200 + 信封；`chained` 请求串行执行。 */
import { createProgressScope } from '../services/verbs/write-progress.js'
import { IntegrationReader } from '../services/trash/integration-detail.js'
import { applyActions, type ApplyOptions } from '../services/verbs/batch.js'
import { createBindingProtectionCache } from '../services/trash/binding-protection.js'
import { SESSION_DELETE_API_PREFIX } from '../../shared/routes.js'
import type { ApplyOutcome, TrashRowWire } from '../../shared/wire.js'
import { FS_CORE_METHODS, FS_REMOVAL_METHODS, fsSlice } from '../adapters/ports/fs-port.js'
import { routeError } from '../errors.js'
import type { AttachmentScopeOption, BindingProtectionCache, CoreDeps, DeleteDeps } from '../deps.js'
import { createPurgeSelections, type PurgeSelections } from './purge-selections.js'
import { assembleTrashRows } from './read-models.js'
import {
  routeOf,
  type BinaryResponse,
  type JsonBody,
  type Purity,
  type RouteContext,
  type RouteRead,
  type RouteSlice,
  type RouteSpec,
  type SliceDeps,
} from './route-table.js'

/** 适配器归一后的一次请求：`rest` 是插件前缀之后的段名（如 `/list`）。 */
export interface ApiInput extends AttachmentScopeOption {
  readonly method: string
  readonly rest: string
  readonly search: URLSearchParams
  readonly body: JsonBody
  /** 宿主 bridge 的请求关闭信号；缺席（老适配器 / 单测）时用一枚永不 abort 的信号。 */
  readonly signal?: AbortSignal
}

/** 没有宿主 signal 的调用方（单测、进程内调用）共用这一枚：永不 abort，读面形状统一。 */
const NEVER_ABORTED = new AbortController().signal

/** 适配器归一后的一次响应：JSON 信封或二进制字节，状态码与头由适配器写。 */
export type ApiResult =
  | { readonly kind: 'json'; readonly status: number; readonly body: unknown }
  | { readonly kind: 'binary'; readonly body: BinaryResponse }

function requireMethod(method: string, want: string, route: string): void {
  if (method !== want)
    throw routeError('bad-method', 405, `方法不允许：${method}（${SESSION_DELETE_API_PREFIX}${route} 需 ${want}）`)
}

/** 段名的 404 与方法的 405 只在这里判一次；空段名按插件前缀显示，避免 404 原文出现一个空串。 */
export function resolveRoute(method: string, rest: string): RouteSpec {
  const spec = routeOf(rest)
  if (spec === undefined) {
    throw routeError('not-found-route', 404, `未知路由：${method} ${rest === '' ? SESSION_DELETE_API_PREFIX : rest}`)
  }
  requireMethod(method, spec.method, rest)
  return spec
}

function isPure(purity: Purity, body: JsonBody): boolean {
  return typeof purity === 'function' ? purity(body) === 'pure' : purity === 'pure'
}

/** 全量面按行收窄：`core` 的 fs 由 `FS_CORE_METHODS` 现切，删除能力根本不在对象上。
 *  收窄是运行期事实，不是类型投影。 */
function coreDepsOf(full: DeleteDeps, bindingCache: BindingProtectionCache): CoreDeps {
  return {
    fs: fsSlice(full.fs, FS_CORE_METHODS),
    host: full.host,
    ledger: full.ledger,
    home: full.home,
    presence: full.presence,
    config: full.config,
    ...(full.readBindingProtection && { readBindingProtection: full.readBindingProtection }),
    bindingCache,
    // 检索 worker 面是必填格：收窄时原样带过去（丢了 `/search` 会静默退回主线程同步扫描）。
    searchScan: full.searchScan,
  }
}

/** `removal` 保留删除能力但不带删除时钟；fs 按 `FS_CORE_METHODS + FS_REMOVAL_METHODS` 现切。 */
function removalOf(full: DeleteDeps, core: CoreDeps): SliceDeps['removal'] {
  return {
    ...core,
    host: full.host,
    fs: fsSlice(full.fs, [...FS_CORE_METHODS, ...FS_REMOVAL_METHODS]),
  }
}

/** 切片只建一次：收窄对象在 dispatcher 构造期固定，请求路径只做引用选择。
 *  绑定保护缓存随切片归属一个分发器实例；调用方未提供时在此新建，不落到进程全局。 */
export function slicesOf(full: DeleteDeps): SliceDeps {
  const bindingCache = full.bindingCache ?? createBindingProtectionCache()
  const core = coreDepsOf(full, bindingCache)
  return {
    core,
    removal: removalOf(full, core),
    full,
    attachment: { ...core, attachments: full.attachments },
  }
}

/** 按行选格：`spec.slice` 与 {@link SliceDeps} 的键同域，查表结果的类型由 `S` 直接给出。 */
function depsFor<S extends RouteSlice>(spec: { readonly slice: S }, slices: SliceDeps): SliceDeps[S] {
  return slices[spec.slice]
}

/** 进程内工具在写队列内复核后的交接形：对回收站动作固定清册快照/成员，对移入动作直接交出已核对的成员、目录与标题。 */
type PreparedApply = Pick<ApplyOptions, 'verifiedDelete' | 'purgeRevisions' | 'rows'>

export type AgentWriteAction = 'delete' | 'restore' | 'purge'

/** 分发函数：查段 → 方法闸 → 读面 → 处理。 */
export type Dispatch = (input: ApiInput) => Promise<ApiResult>
export type AgentDispatcher = Dispatch & {
  readonly listTrash: (signal: AbortSignal) => Promise<TrashRowWire[]>
  readonly applyVerified: (
    action: AgentWriteAction,
    ids: readonly string[],
    prepare: (deps: DeleteDeps) => Promise<PreparedApply>,
    signal: AbortSignal,
  ) => Promise<ApplyOutcome[]>
  readonly issueSelection: PurgeSelections['issue']
  readonly watchEntries: PurgeSelections['watch']
}

/** 路由执行器：查段 → 方法闸 → 读面 → 处理；返回归一结果。组合根只建一次。 */
export function createDispatcher(
  deps: DeleteDeps,
  options?: { readonly purgeSelectionAvailable?: () => boolean },
): AgentDispatcher {
  const purgeSelections = createPurgeSelections(() => deps.now())
  const { issue, find, watch } = purgeSelections
  // 离场失效只在清册端口边界挂钩一次（真实清册 onRemoved；替身清册由 attach 兜底）。
  const wired: DeleteDeps = {
    ...deps,
    ledger: purgeSelections.attach(deps.ledger),
    bindingCache: deps.bindingCache ?? createBindingProtectionCache(),
  }
  const slices = slicesOf(wired)
  const selections = { find }
  const integrations = new IntegrationReader()
  const withProgress = createProgressScope()
  /** 到达序串行链：`tail` 永不 reject（任务失败留在交回给请求的那个 promise 上），一次失败不卡死链。 */
  let tail: Promise<void> = Promise.resolve()
  const throughChain = <T>(task: () => Promise<T>): Promise<T> => {
    // 目录可能已经搬动而清册提交失败。等回滚结束后再提示宿主索引复查，下一批写入不能抢先。
    const started = tail.then(task).finally(() => deps.presence.flushPersistenceChanges())
    tail = started.then(
      () => undefined,
      () => undefined,
    )
    return started
  }

  async function dispatch(input: ApiInput): Promise<ApiResult> {
    const spec = resolveRoute(input.method, input.rest)
    // 字段闸在边界只过一次（ADR-0090）：`run` 拿到的就是这一段的 typed 字段，忘解析不可能发生。
    // 请求本身不对在这里就是 400，早于纯度判定与到达序链（零字段段原样透传）。
    const body = spec.parse === undefined ? input.body : spec.parse(input.body)
    // body 由适配器读好再进来：`apply` 的纯读判断与处理共用这一份（流不能被消费两遍）。
    const slice = depsFor(spec, slices)
    const rowDeps = input.attachmentScope === undefined ? slice : { ...slice, attachmentScope: input.attachmentScope }
    const signal = input.signal ?? NEVER_ABORTED
    const task = (): Promise<unknown> => {
      if (spec.response === 'binary') return spec.run(rowDeps, input.search)
      const context: RouteContext = {
        signal,
        selections,
        integrations,
        ...(options?.purgeSelectionAvailable ? { purgeSelectionAvailable: options.purgeSelectionAvailable } : {}),
      }
      if (spec.read === 'none') return spec.run(rowDeps, body, context)
      let rowsPromise: ReturnType<RouteRead['rows']> | undefined
      const read: RouteRead = {
        ...context,
        rows() {
          rowsPromise ??=
            spec.read === 'list'
              ? wired.ledger.list(spec.slice === 'removal' ? 'write' : undefined)
              : wired.ledger.raw()
          return rowsPromise
        },
      }
      return spec.run(rowDeps, body, read)
    }
    // 排到写链里等着的请求若在出队前已被客户端取消/断开，不再执行破坏性动作：出队即查 abort。
    const result = await withProgress(() =>
      isPure(spec.purity, body)
        ? task()
        : throughChain(() => {
            signal.throwIfAborted()
            return task()
          }),
    )
    if (spec.response === 'binary') return { kind: 'binary', body: result as BinaryResponse }
    return { kind: 'json', status: 200, body: { ok: true, value: result } }
  }
  async function listTrash(signal: AbortSignal): Promise<TrashRowWire[]> {
    return await withProgress(() =>
      throughChain(async () => {
        signal.throwIfAborted()
        return await assembleTrashRows(slices.core, await wired.ledger.list())
      }),
    )
  }

  async function applyVerified(
    action: AgentWriteAction,
    ids: readonly string[],
    prepare: (full: DeleteDeps) => Promise<PreparedApply>,
    signal: AbortSignal,
  ): Promise<ApplyOutcome[]> {
    return await withProgress(() =>
      throughChain(async () => {
        signal.throwIfAborted()
        const verified = await prepare(slices.full)
        return await applyActions(slices.full, action, ids, verified)
      }),
    )
  }

  return Object.assign(dispatch, { listTrash, applyVerified, issueSelection: issue, watchEntries: watch })
}
