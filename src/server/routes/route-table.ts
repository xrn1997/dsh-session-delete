/** 路由表（ADR-0004）：段名 → { 方法, 纯度, 读面, body, deps 切片, 处理 }。
 *  该纯的判成写会堵住读段，该写的判成纯会让写动作绕开到达序链；误判由这张表与 `tests/integration/server/contract/routes.test.ts` 兜。
 *  段名、方法与字段组住 `shared/routes.ts`；这张表只回答「怎么处理」。 */
import { APPLY_ACTION_INDEX } from '../../shared/apply-actions.js'
import { BODY_SCHEMAS, PARAMS, ROUTES, type ApplyAction, type RouteBody, type RouteName } from '../../shared/routes.js'
import { isAgentActionEnabled } from '../../shared/wire.js'
import type { z } from 'zod'
import type { CoreDeps, DeleteDeps, RemovalDeps } from '../deps.js'
import type { AttachmentsPort } from '../adapters/ports/attachments-port.js'
import type { TrashEntry } from '../services/trash/entry.js'
import { applyActions } from '../services/verbs/batch.js'
import type { VerifiedDeleteScope } from '../services/verbs/delete-groups.js'
import { routeError } from '../errors.js'
import { runEmptyBatch } from '../services/verbs/permanent-removal.js'
import { reportOrphans, loadOrphanGroups } from '../services/verbs/orphan-subagents.js'
import { readWriteProgress } from '../services/verbs/write-progress.js'
import { readTrashDetail } from '../services/trash/detail.js'
import { readArchiveDetail } from '../services/trash/archive-detail.js'
import { runArchivePreview, runArchiveSearch, runSearch, runSearchPreview } from '../services/verbs/search.js'
import { filterBodyOf, runFilterPreview } from '../services/verbs/filter-preview.js'
import { readRowTitles, rowTitlesBodyOf } from './read-models.js'
import { runProjectionWarm } from '../services/verbs/projection-warm.js'
import { searchBodyOf, searchPreviewBodyOf } from './search.js'
import { cleanOrphanImageAttachments } from '../services/trash/attachments.js'
import { cleanProjectionCacheOrphans, reportProjectionCacheOrphans } from '../services/trash/projection-cache.js'
import { readAttachmentResponse } from './attachment.js'
import { reportAttachmentOrphans } from './attachment.js'
import { assembleTrashRows } from './read-models.js'
import { assembleArchiveRows } from './read-models.js'
import { loadReleasePreview } from './read-models.js'
import { guardSelection, readPurgeSelection, type PurgeSelections } from './purge-selections.js'

/** 请求体：`json` 才读下来（GET 一律不读；读两遍会把流消费掉）。 */
export type BodyKind = 'none' | 'json'

/** 读的是 wire 那一格（`ROUTES.x.body`）：无字段与查询串段不读，带 JSON 字段的段读一次。 */
export function bodyOf(route: { readonly body: RouteBody }): BodyKind {
  return route.body === 'none' || route.body === 'query' ? 'none' : 'json'
}

/** 到达序：`pure` 不进链；`chained` 进链；函数形式给 `/apply` 用（`count` 是纯读）。 */
export type Purity = 'pure' | 'chained' | ((body: JsonBody) => 'pure' | 'chained')
/** 清册读面：`none` 不读、`list` 先对账、`raw` 索引快照；与纯度是两条独立的轴。 */
export type ReadKind = 'none' | 'list' | 'raw'
export type JsonBody = Record<string, unknown> | null

/** 附件段的二进制落地：处理函数交回字节与安全头，分发器按它写 200（失败仍是 JSON 信封）。 */
export interface BinaryResponse {
  readonly body: Buffer
  readonly contentType: string
  readonly disposition: 'inline' | 'attachment'
  readonly filename?: string
}

/** 进程内工具在写队列内复核后的交接形：对回收站动作固定清册/成员，对移入动作直接交出已核对的成员、目录与标题。 */
export interface PreparedApply {
  readonly deps: DeleteDeps
  readonly deleteScope?: VerifiedDeleteScope
}

/** 不带清册读面的段也可读取请求的取消信号。 */
export interface RouteContext {
  readonly signal: AbortSignal
  readonly selections: Pick<PurgeSelections, 'find' | 'invalidate'>
  /** 仅装配层传入：真实 `dsd_purge` 工具注册状态（含宿主 `tools` 服务在场）。 */
  readonly purgeSelectionAvailable?: () => boolean
  /** 仅进程内的工具适配器提供。在写队列内复核授权，交出本批固定的成员与清册读面。 */
  readonly prepareApply?: (deps: DeleteDeps) => Promise<PreparedApply>
}

/** 路由交给处理函数的读能力：读段与 `/empty` 只能从这一面取行，不能自己挑 `list()` / `raw()`（`/apply` 的写动词读面归动词自己）。 */
export interface RouteRead extends RouteContext {
  rows(): Promise<readonly TrashEntry[]>
}

/** deps 切片（ADR-0032）：每段只声明自己要的那一面；段的 run 里长出超面调用是编译错。
 *  dispatch 也只按这一格注入（运行期收窄住 `src/server/routes/dispatch.ts` 的 `slicesOf`）。 */
export type RouteSlice = 'core' | 'removal' | 'full' | 'attachment'
/** 切片名 → 依赖面：{@link RouteSpec.run} 的 deps 参数类型与 `depsFor` 的返回类型都从这一格取。 */
export type SliceDeps = {
  core: CoreDeps
  removal: RemovalDeps
  full: DeleteDeps
  attachment: CoreDeps & { readonly attachments: AttachmentsPort }
}

interface BaseRouteSpec<S extends RouteSlice> {
  /** 这一行吃哪一格 deps：dispatch 按它注入，`run` 的 deps 参数类型也跟着它走。 */
  readonly slice: S
  readonly method: 'GET' | 'POST'
  readonly body: BodyKind
  readonly purity: Purity
  /** 同源取数闸（ADR-0033）：只有能被别的页面渲染消费的段需要，判据住 `connection-route.ts`。 */
  readonly fetchGate?: 'same-origin'
  /** 请求体字段闸（ADR-0090）：**由分发器在边界调一次**，返回这一段的 typed 字段。
   *  只有 none / query 无 JSON 字段。 */
  readonly parse?: (body: JsonBody) => JsonBody
}

/** `read:'none'` 的 JSON 段：处理函数拿请求体与取消信号，签名里不摆 `rows()`。 */
export interface NoReadJsonRouteSpec<S extends RouteSlice = RouteSlice> extends BaseRouteSpec<S> {
  readonly read: 'none'
  readonly response: 'json'
  /** 声明成函数属性而不是方法：方法签名是双变的，显式标注更宽的 deps 能绕过切片闸；属性按逆变校验。 */
  readonly run: (deps: SliceDeps[S], body: JsonBody, context: RouteContext) => Promise<unknown>
}

/** `read: 'list' | 'raw'` 的 JSON 段：处理函数拿请求体与读面；`query` 不在这里（段名表里只有二进制段需要查询串）。 */
export interface ReadJsonRouteSpec<S extends RouteSlice = RouteSlice> extends BaseRouteSpec<S> {
  readonly read: 'list' | 'raw'
  readonly response: 'json'
  readonly run: (deps: SliceDeps[S], body: JsonBody, read: RouteRead) => Promise<unknown>
}

/** JSON 段（两种读面的并集）：`response` 是 `json` 的行都归它；按 `read` 再分成拿不拿读面两形。 */
export type JsonRouteSpec<S extends RouteSlice = RouteSlice> = NoReadJsonRouteSpec<S> | ReadJsonRouteSpec<S>

/** 二进制段：只有 `/attachment`；处理函数直接拿查询串，交回字节与安全头。 */
export interface BinaryRouteSpec<S extends RouteSlice = RouteSlice> extends BaseRouteSpec<S> {
  readonly read: 'none'
  readonly response: 'binary'
  readonly run: (deps: SliceDeps[S], query: URLSearchParams) => Promise<BinaryResponse>
}

export type RouteSpec<S extends RouteSlice = RouteSlice> = JsonRouteSpec<S> | BinaryRouteSpec<S>

/** 各行的并集（表的值类型）：每行由自己的 `slice` 与 `response` 字面量定型，`run` 的 deps 面随之收窄。 */
export type AnyRouteSpec = { [S in RouteSlice]: RouteSpec<S> }[RouteSlice]

/** 行的决定半：只写 `slice` / 纯度 / 读面 / 处理；`method` 与 `body` 由 `defineRoute` 从段名表取。
 *  none 行的 `run` 可少写形参（探测段没有可读的入参）。 */
interface NoneJsonDecision<S extends RouteSlice> {
  readonly slice: S
  readonly purity: Purity
  readonly read: 'none'
  readonly response?: 'json'
  readonly fetchGate?: 'same-origin'
  readonly run: (deps: SliceDeps[S], body: JsonBody, context: RouteContext) => Promise<unknown>
}

/** 读行：`run` 恰好三参——少接一个就是「带读面声明却拿不到读面」的死接线，多一个或少一个都判成 `never`。 */
type ReadJsonDecision<
  S extends RouteSlice,
  R extends (deps: SliceDeps[S], body: JsonBody, read: RouteRead) => Promise<unknown>,
> = {
  readonly slice: S
  readonly purity: Purity
  readonly read: 'list' | 'raw'
  readonly response?: 'json'
  readonly fetchGate?: 'same-origin'
  readonly run: R
} & (Parameters<R>['length'] extends 3 ? unknown : { readonly run: never })

/** 二进制行：`run` 恰好两参——`query` 是寻址入参，少接一个就只剩不会寻址的处理器。 */
type BinaryDecision<
  S extends RouteSlice,
  R extends (deps: SliceDeps[S], query: URLSearchParams) => Promise<BinaryResponse>,
> = {
  readonly slice: S
  readonly purity: Purity
  readonly read: 'none'
  readonly response: 'binary'
  readonly fetchGate?: 'same-origin'
  readonly run: R
} & (Parameters<R>['length'] extends 2 ? unknown : { readonly run: never })

/** 段名表的键：与 `RouteName`（每项的 `path`）是两个域，`defineRoute` 拿键去段名表取那一格。 */
type RouteKey = keyof typeof ROUTES

/** 段名键 → 行的条目：`name` 是这条目自己的段名键，组装器按它派生键——键与段名同一个字面量，错不开。 */
type RouteEntry<N extends RouteKey> = {
  readonly name: N
  readonly spec: AnyRouteSpec
}

/** 一行路由 = 段名 + 决定半：`method` / `body` 从 `ROUTES[name]` 派生，纯度 / 读面 / 切片 / 处理由调用方给。
 *  三个重载按 `read` 与 `response` 分派 `run` 的形；交回条目而不是裸行，行文里没有第二个可写错的段名。 */
export function defineRoute<N extends RouteKey, S extends RouteSlice>(
  name: N,
  decision: NoneJsonDecision<S>,
): RouteEntry<N>
export function defineRoute<
  N extends RouteKey,
  S extends RouteSlice,
  R extends (deps: SliceDeps[S], body: JsonBody, read: RouteRead) => Promise<unknown>,
>(name: N, decision: ReadJsonDecision<S, R>): RouteEntry<N>
export function defineRoute<
  N extends RouteKey,
  S extends RouteSlice,
  R extends (deps: SliceDeps[S], query: URLSearchParams) => Promise<BinaryResponse>,
>(name: N, decision: BinaryDecision<S, R>): RouteEntry<N>
export function defineRoute(
  name: RouteKey,
  decision:
    | NoneJsonDecision<RouteSlice>
    | ReadJsonDecision<RouteSlice, (deps: SliceDeps[RouteSlice], body: JsonBody, read: RouteRead) => Promise<unknown>>
    | BinaryDecision<RouteSlice, (deps: SliceDeps[RouteSlice], query: URLSearchParams) => Promise<BinaryResponse>>,
): RouteEntry<RouteKey> {
  const seg = ROUTES[name]
  // 字段闸跟着段名表走，不跟着调用方走：加一段忘在 run 里解析是不可能的——边界已经解析过。
  // 无 JSON 字段的 none / query 不设字段闸。
  const schema = BODY_SCHEMAS[seg.body]
  const parse = schema === null ? undefined : (body: JsonBody): JsonBody => parseBody(body, schema)
  return {
    name,
    spec: {
      ...decision,
      response: decision.response ?? 'json',
      method: seg.method,
      body: bodyOf(seg),
      ...(parse === undefined ? {} : { parse }),
    } as NoReadJsonRouteSpec | ReadJsonRouteSpec | BinaryRouteSpec,
  }
}

/** 组装整张表：键从条目的段名派生，缺键 / 多键 / 名不对号都编译不过。 */
function createRouteTable(rows: { readonly [K in RouteKey]: RouteEntry<K> }): Record<RouteName, AnyRouteSpec> {
  return Object.fromEntries(Object.values(rows).map((entry) => [ROUTES[entry.name].path, entry.spec])) as Record<
    RouteName,
    AnyRouteSpec
  >
}

/** `/apply` 六个动作的静态纯度：动作名单由键派生，唯一识别器也只认这些键。
 *  事实源是 `src/shared/apply-actions.ts` 的 `APPLY_ACTION_INDEX`，这里只投影；`satisfies` 是编译闸。 */
export const APPLY_ACTION_TABLE = {
  delete: APPLY_ACTION_INDEX.delete.purity,
  restore: APPLY_ACTION_INDEX.restore.purity,
  purge: APPLY_ACTION_INDEX.purge.purity,
  count: APPLY_ACTION_INDEX.count.purity,
  'orphan-clean': APPLY_ACTION_INDEX['orphan-clean'].purity,
  unarchive: APPLY_ACTION_INDEX.unarchive.purity,
} satisfies Record<ApplyAction, 'pure' | 'chained'>

/** 本表自认的动作序（与 `shared/apply-actions.ts` 的规范序等值，由 `apply-actions-matrix.test` 双向钉住；不另起同名导出）。 */
export const ROUTE_APPLY_ACTIONS = Object.keys(APPLY_ACTION_TABLE) as readonly ApplyAction[]

/** `/apply` 的动作：全仓唯一识别器，纯度函数与字段闸都从这里过。不抛：不认得一律回 `undefined`，
 *  抛不抛、抛哪句话归通用解析手（{@link parseBody}）。 */
function actionValueOf(value: unknown): ApplyAction | undefined {
  if (typeof value !== 'string' || !Object.hasOwn(APPLY_ACTION_TABLE, value)) return undefined
  return value as ApplyAction
}

function actionOf(body: JsonBody): ApplyAction | undefined {
  return actionValueOf(body?.[PARAMS.action])
}

/** 请求体 schema 的边界解析手：zod `safeParse` → typed 字段或 400。
 *  非对象体按空对象处理，与旧字段组“逐格读缺省”的语义一致（不给可选组平白加一道对象闸）。 */
function parseBody(body: JsonBody, schema: z.ZodType): JsonBody {
  const result = schema.safeParse(typeof body === 'object' && body !== null ? body : {})
  if (!result.success) {
    throw routeError('bad-request', 400, result.error.issues[0]?.message ?? '请求体不合法')
  }
  return result.data as JsonBody
}

/** `run` 拿到的请求体**已经过边界解析**（`ROUTES[].body` 那一格）：这里只做类型落地——
 *  字段形状仍由同一份 {@link BODY_SCHEMAS} 声明，不另写校验。忘了取 typed 视就会在字段访问处编译错。 */
export function fieldsOf<S extends z.ZodType>(body: JsonBody, _schema: S): z.infer<S> {
  return body as z.infer<S>
}

/** 段名表逐行：键由 `createRouteTable` 派生；`Record<段名, AnyRouteSpec>` 是闸，漏段编译不过。 */
export const ROUTE_TABLE: Record<RouteName, AnyRouteSpec> = createRouteTable({
  purgeSelection: defineRoute('purgeSelection', {
    slice: 'core',
    purity: 'chained',
    read: 'list',
    run: async (deps, body, read) => {
      const { selectionCode } = fieldsOf(body, BODY_SCHEMAS.purgeSelection)
      const selection = read.selections.find(selectionCode)
      if (selection) {
        const result = await readPurgeSelection(deps, selection, await read.rows(), read.signal)
        if (read.selections.find(selectionCode) === selection) return result
      }
      return { total: 0, entries: [] }
    },
  }),
  list: defineRoute('list', {
    slice: 'core',
    purity: 'chained',
    read: 'list',
    response: 'json',
    // 「读清单」=「对账 + 读」，语义归 `src/server/services/trash/ledger.ts` 的 `list()`；读面由这一行选好，处理函数只消费 `read`。
    run: async (deps, _body, read) => assembleTrashRows(deps, await read.rows()),
  }),
  ping: defineRoute('ping', {
    slice: 'core',
    purity: 'pure',
    read: 'none',
    response: 'json',
    // 客户端探测最便宜一问：信封本身就是答案（路由在、依赖接上），不碰清册与盘。
    // eslint-disable-next-line @typescript-eslint/require-await -- `run` 的契约面是 Promise（路由处理器统一 await）；这一格没有可读的东西，同步字面量就是全部实现体——为一条写法规则把它改成同步值等于改契约。
    run: async () => 'pong',
  }),
  capabilities: defineRoute('capabilities', {
    slice: 'core',
    purity: 'pure',
    read: 'none',
    response: 'json',
    // 能力探测：只问端口方法面与当前工具注册状态，不读盘；旧宿主没有这一面时客户端按「未知」处理。
    run: async (deps, _body, context) => ({
      warm: await deps.host.warmAvailable(),
      purgeSelection: context.purgeSelectionAvailable?.() ?? isAgentActionEnabled(deps.config.agent, 'purge'),
    }),
  }),
  attachment: defineRoute('attachment', {
    slice: 'attachment',
    purity: 'pure',
    read: 'none',
    response: 'binary',
    // 唯一能被别的页面当 <img> 渲染的段：同站不同端口的页面仍带宿主 cookie，字节 oracle 要在这里收口。
    fetchGate: 'same-origin',
    // 全仓唯一的二进制段：闸都住 `api/attachment.ts`，这里只声明怎么被处理。
    run: async (deps, query) => readAttachmentResponse(deps, query),
  }),
  attachmentOrphans: defineRoute('attachmentOrphans', {
    slice: 'core',
    purity: 'pure',
    read: 'none',
    response: 'json',
    // 纯读：扫引用源与附件库，回数量/字节 + 预览清单；引用源读不出 ⇒ 抛 io，不折成 0。
    run: async (deps) => reportAttachmentOrphans(deps),
  }),
  attachmentClean: defineRoute('attachmentClean', {
    slice: 'removal',
    purity: 'chained',
    read: 'none',
    response: 'json',
    // 写动作：先扫引用源再逐文件删，必须排在到达序链上；不读清册。
    run: async (deps) => cleanOrphanImageAttachments(deps),
  }),
  projectionOrphans: defineRoute('projectionOrphans', {
    slice: 'core',
    purity: 'pure',
    read: 'raw',
    response: 'json',
    // 纯读：投影缓存键集 −（语料 ∪ 清册 raw ∪ 回收站目录），不动任何字节；读面读不出 ⇒ io。
    run: async (deps, _body, read) => reportProjectionCacheOrphans(deps, await read.rows()),
  }),
  projectionClean: defineRoute('projectionClean', {
    slice: 'removal',
    purity: 'chained',
    read: 'raw',
    response: 'json',
    // 写动作：按 raw 清册行 + 回收站目录现扫，不对账、不改写清册；必须进到达序链。
    run: async (deps, _body, read) => cleanProjectionCacheOrphans(deps, await read.rows()),
  }),
  orphans: defineRoute('orphans', {
    slice: 'core',
    purity: 'pure',
    read: 'raw',
    response: 'json',
    // 纯读：语料 + 清册 raw 索引 + 回收站目录，量「父既不在语料也不在回收站」的组字节，不动任何字节。
    // 清理走 `/apply` 的 `orphan-clean`（先对账再扫，写动作必须进链）。
    run: async (deps, _body, read) => reportOrphans(await loadOrphanGroups(deps, await read.rows())),
  }),
  apply: defineRoute('apply', {
    slice: 'full',
    purity: (body) => {
      // 边界已由字段闸拒掉不认识的动作（ADR-0090）：线上到不了这一支。留着是纵深防御——直接调
      // `run` / 纯度函数的路径也绝不把认不得的动作当成纯读插队。
      const action = actionOf(body)
      return action === undefined ? 'chained' : APPLY_ACTION_TABLE[action]
    },
    read: 'none',
    response: 'json',
    // `count` 不碰清册也不动文件，和详情一样走豁免；其余五个是写动作，必须排在链上。
    // 写动词的读面归动词自己（谁写谁读），路由只在读动作上选面。
    run: async (deps, body, context) => {
      const fields = fieldsOf(body, BODY_SCHEMAS.apply)
      const prepared = context.prepareApply ? await context.prepareApply(deps) : { deps }
      let scoped = prepared.deps
      if (fields.selectionCode !== undefined) {
        if (fields.action !== 'purge' && fields.action !== 'restore')
          throw routeError('bad-request', 400, '该动作不接受清单码')
        scoped = await guardSelection(scoped, context.selections.find, fields.selectionCode, fields.ids, context.signal)
      }
      const results = await applyActions(scoped, fields.action, fields.ids, fields.filterGuard, prepared.deleteScope)
      // 清册实现默认在摘行落盘时自动广播离场；保留兜底以兼容未提供 onRemoved 的自定义替身。
      if (deps.ledger.onRemoved === undefined && (fields.action === 'restore' || fields.action === 'purge'))
        context.selections.invalidate(results.filter((row) => row.ok).map((row) => row.id))
      return results
    },
  }),
  releasePreview: defineRoute('releasePreview', {
    slice: 'core',
    // 纯读：只读索引快照、不对账、不进写链；慢测量不能堵住 /list 与 /apply（ADR-0094）。
    purity: 'pure',
    read: 'raw',
    response: 'json',
    run: async (deps, body, read) =>
      await loadReleasePreview(deps, await read.rows(), fieldsOf(body, BODY_SCHEMAS.releasePreview).ids, read.signal),
  }),
  empty: defineRoute('empty', {
    slice: 'removal',
    purity: 'chained',
    read: 'list',
    response: 'json',
    // 清空回收站：聚合回执，不按条回——这是它单独一段的理由。**先对账再清**：手工搬进
    // `session-trash/` 的那一格清册里还没有行，只按 raw 索引清会留下点不开的目录。
    // 批的驱动序（计划 → 一次批一扫 → 执行 → 批尾）归 `verbs/removal-scope.ts` 的 `runEmptyBatch`：路由只声明怎么处理。
    run: async (deps, _body, read) => {
      const rows = await read.rows()
      const result = await runEmptyBatch(deps, rows)
      if (deps.ledger.onRemoved === undefined) read.selections.invalidate(rows.map((row) => row.id))
      return result
    },
  }),
  // 检索的四行按**语料**分行：读面是静态声明（不是运行期按 scope 分叉），归档两行不碰回收站清册。
  search: defineRoute('search', {
    slice: 'core',
    // 纯读：检索不写任何字节。`read: 'raw'`——`list()` 会先对账（写清册），pure 读顺手对账等于把写动作带到链外
    // （判据住 `src/server/services/trash/ledger.ts` 头注，与 `/orphans`、`/detail` 同一条纪律）。
    purity: 'pure',
    read: 'raw',
    response: 'json',
    run: async (deps, body, read) =>
      runSearch(deps, searchBodyOf(fieldsOf(body, BODY_SCHEMAS.search)), await read.rows(), read.signal),
  }),
  archiveSearch: defineRoute('archiveSearch', {
    slice: 'core',
    // 纯读：语料是归档集成员（ghost 占一格）、读面是宿主 `readSession`，**不需要**回收站清册（`read:'none'`）。
    purity: 'pure',
    read: 'none',
    response: 'json',
    run: async (deps, body, ctx) =>
      runArchiveSearch(deps, searchBodyOf(fieldsOf(body, BODY_SCHEMAS.search)), ctx.signal),
  }),
  searchPreview: defineRoute('searchPreview', {
    slice: 'core',
    // 纯读：取一条会话的命中窗口，同样零写入。寻址只认清册行（`rowId` 先对 raw 行查），外部输入进不了文件系统。
    purity: 'pure',
    read: 'raw',
    response: 'json',
    run: async (deps, body, read) =>
      runSearchPreview(
        deps,
        searchPreviewBodyOf(fieldsOf(body, BODY_SCHEMAS.searchPreview)),
        await read.rows(),
        read.signal,
      ),
  }),
  archiveSearchPreview: defineRoute('archiveSearchPreview', {
    slice: 'core',
    // 纯读：归档档命中窗口，只认归档集成员；不读回收站清册（`read:'none'`）。
    purity: 'pure',
    read: 'none',
    response: 'json',
    run: async (deps, body, ctx) =>
      runArchivePreview(deps, searchPreviewBodyOf(fieldsOf(body, BODY_SCHEMAS.searchPreview)), ctx.signal),
  }),
  progress: defineRoute('progress', {
    slice: 'core',
    // 纯读：写在飞时轮询也要立刻回，进链就等于被自己要观测的那趟写堵住。
    purity: 'pure',
    read: 'none',
    response: 'json',
    // 读取当前 dispatcher 的进度快照。若跟写入一起排队，要等被观察的写入结束才能读到进度。
    // eslint-disable-next-line @typescript-eslint/require-await -- `run` 的契约面是 Promise（路由处理器统一 await）；读快照是同步的，为一条写法规则把这一格改成同步值等于改契约。
    run: async () => readWriteProgress(),
  }),
  detail: defineRoute('detail', {
    slice: 'core',
    purity: 'pure',
    read: 'raw',
    response: 'json',
    // 读单条详情走 POST：字段栅栏、请求栅栏与错误映射都挂同一张路由表。
    // 读清册 raw 索引、不对账：pure 不进链，行在 raw 里而目录不在时详情自己判 io。
    run: async (deps, body, read) => {
      const fields = fieldsOf(body, BODY_SCHEMAS.entry)
      return readTrashDetail({ fs: deps.fs, rows: () => read.rows(), home: deps.home })(fields.entryId, fields.before)
    },
  }),
  archiveList: defineRoute('archiveList', {
    slice: 'core',
    purity: 'pure',
    read: 'none',
    response: 'json',
    // 纯读：归档集 ∩ 语料一次算好；`sessionQuery` 缺席由装配层折成 `{available:false}`。
    run: async (deps) => assembleArchiveRows(deps),
  }),
  archiveDetail: defineRoute('archiveDetail', {
    slice: 'core',
    purity: 'pure',
    read: 'none',
    response: 'json',
    // 寻址只认 `sessionId`；目标自己已归档，或是 `rootSessionId` 那条已归档会话的闭包成员。
    // 栅栏与 `/detail` 同一套，字段组多一格可选 `rootSessionId`。
    run: async (deps, body) => {
      const fields = fieldsOf(body, BODY_SCHEMAS.sessionId)
      return readArchiveDetail(deps)(fields.sessionId, fields.before, fields.rootSessionId)
    },
  }),
  projectionWarm: defineRoute('projectionWarm', {
    slice: 'core',
    purity: 'chained',
    read: 'none',
    response: 'json',
    // 写动作：补暖会刷新宿主的派生缓存记录，且是长跑扫；进到达序链，单请求自带工作预算压住链占用。
    run: async (deps, body) => runProjectionWarm(deps, fieldsOf(body, BODY_SCHEMAS.projectionWarm).cursor, Date.now),
  }),
  rowTitles: defineRoute('rowTitles', {
    slice: 'core',
    purity: 'pure',
    read: 'none',
    response: 'json',
    // 纯读：只为窗口里点名的那几行开日志补暖；写回是宿主 fail-soft、进不了到达序链。不扫语料、不改清册。
    run: async (deps, body) => readRowTitles(deps, rowTitlesBodyOf(fieldsOf(body, BODY_SCHEMAS.rowTitles))),
  }),
  filterPreview: defineRoute('filterPreview', {
    slice: 'core',
    purity: 'pure',
    read: 'none',
    response: 'json',
    // 纯读：按前缀 / 标题 / 来源范围筛选待移入回收站的会话，不写清册与插件状态，只消费单趟缓存或候选集；
    // 标题筛选会经宿主 `coldSnapshot` 尽力回填派生缓存（ADR-0086），那是宿主的 fail-soft、不进到达序链。
    run: async (deps, body) => runFilterPreview(deps, filterBodyOf(fieldsOf(body, BODY_SCHEMAS.filterPreview))),
  }),
})

/** 段名 → 那一行；不认识的段名回 `undefined`。必须问 `Object.hasOwn`：`constructor` 这类
 *  原型属性名会从索引读里「查到」一个函数，把未知路径判成已知路由。 */
export function routeOf(rest: string): RouteSpec | undefined {
  if (!Object.hasOwn(ROUTE_TABLE, rest)) return undefined
  return (ROUTE_TABLE as Record<string, RouteSpec | undefined>)[rest]
}
