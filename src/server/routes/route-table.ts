/** 路由表（ADR-0004）：段名 → { 方法, 纯度, 读面, body, deps 切片, 处理 }。
 *  该纯的判成写会堵住读段，该写的判成纯会让写动作绕开到达序链；误判由这张表与 `tests/integration/server/contract/routes.test.ts` 兜。
 *  段名、方法与字段组住 `shared/routes.ts`；这张表只回答「怎么处理」。 */
import { APPLY_ACTION_INDEX } from '../../shared/apply-actions.js'
import { PARAMS, ROUTES, type ApplyAction, type RouteName } from '../../shared/routes.js'
import { isAgentActionEnabled } from '../../shared/wire.js'
import { routeError } from '../errors.js'
import { applyActions } from '../services/verbs/batch.js'
import { cleanSegmentNotes } from '../services/verbs/segment-notes.js'
import { detectedIntegrations } from '../services/trash/integrations.js'
import { runEmptyBatch } from '../services/verbs/permanent-removal.js'
import { reportOrphans, loadOrphanGroups } from '../services/verbs/orphan-subagents.js'
import { readWriteProgress } from '../services/verbs/write-progress.js'
import { readTrashDetail } from '../services/trash/detail.js'
import { entryWire, trashEntryOf } from '../services/trash/entry.js'
import { readArchiveDetail } from '../services/trash/archive-detail.js'
import { exportArchiveMarkdown, exportTrashMarkdown } from '../services/trash/export-markdown.js'
import { runArchivePreview, runArchiveSearch, runSearch, runSearchPreview } from '../services/verbs/search.js'
import { filterBodyOf, runFilterPreview } from '../services/verbs/filter-preview.js'
import { readRowTitles, rowTitlesBodyOf } from './read-models.js'
import { runProjectionWarm } from '../services/verbs/projection-warm.js'
import { searchBodyOf, searchPreviewBodyOf } from './search.js'
import { cleanOrphanAttachments } from '../services/trash/attachments.js'
import { cleanProjectionCacheOrphans, reportProjectionCacheOrphans } from '../services/trash/projection-cache.js'
import { readAttachmentResponse } from './attachment.js'
import { reportAttachmentOrphans } from './attachment.js'
import { assembleTrashRows } from './read-models.js'
import { assembleArchiveRows } from './read-models.js'
import { loadReleasePreview } from './read-models.js'
import { guardSelection, readPurgeSelection } from './purge-selections.js'
import {
  defineRoute,
  type AnyRouteSpec,
  type JsonBody,
  type RouteEntry,
  type RouteKey,
  type RouteSpec,
} from './route-spec.js'

export * from './route-spec.js'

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

/** 段名表逐行：键由 `createRouteTable` 派生；`Record<段名, AnyRouteSpec>` 是闸，漏段编译不过。 */
export const ROUTE_TABLE: Record<RouteName, AnyRouteSpec> = createRouteTable({
  purgeSelection: defineRoute('purgeSelection', {
    slice: 'core',
    purity: 'chained',
    read: 'list',
    run: async (deps, body, read) => {
      const { selectionCode } = body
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
    // 第三方只探测已知位置，不读索引正文，不触发维护扫描。
    run: async (deps, _body, context) => {
      const sources = await detectedIntegrations(deps.home)
      const display = deps.config.integrationDisplay ?? 'auto'
      return {
        ...(sources.length ? { integrations: true, integrationSources: sources } : {}),
        ...(display === 'auto' ? {} : { integrationDisplay: display }),
        warm: await deps.host.warmAvailable(),
        purgeSelection: context.purgeSelectionAvailable?.() ?? isAgentActionEnabled(deps.config.agent, 'purge'),
      }
    },
  }),
  integrations: defineRoute('integrations', {
    slice: 'core',
    purity: 'pure',
    read: 'raw',
    response: 'json',
    run: async (deps, _body, read) =>
      read.integrations.list(deps, await read.rows().catch(() => undefined), read.signal),
  }),
  integrationDetail: defineRoute('integrationDetail', {
    slice: 'core',
    purity: 'pure',
    read: 'none',
    response: 'json',
    run: (deps, body, context) => context.integrations.detail(deps, body, context.signal),
  }),
  cleanSegmentNotes: defineRoute('cleanSegmentNotes', {
    slice: 'removal',
    purity: 'chained',
    read: 'none',
    response: 'json',
    run: cleanSegmentNotes,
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
    run: async (deps) => cleanOrphanAttachments(deps),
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
      const fields = body
      let scoped = deps
      if (
        (fields.filterGuard?.integrationRevision !== undefined ||
          fields.filterGuard?.integrationGroups !== undefined) &&
        fields.action !== 'delete'
      )
        throw routeError('bad-request', 400, '该动作不接受第三方移入预览')
      if (fields.selectionCode !== undefined) {
        if (fields.action !== 'purge' && fields.action !== 'restore')
          throw routeError('bad-request', 400, '该动作不接受清单码')
        scoped = await guardSelection(scoped, context.selections.find, fields.selectionCode, fields.ids, context.signal)
      }
      const results = await applyActions(
        scoped,
        fields.action,
        fields.ids,
        fields.filterGuard === undefined ? {} : { filterGuard: fields.filterGuard },
      )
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
    run: async (deps, body, read) => await loadReleasePreview(deps, await read.rows(), body.ids, read.signal),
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
    run: async (deps, body, read) => runSearch(deps, searchBodyOf(body), await read.rows(), read.signal),
  }),
  archiveSearch: defineRoute('archiveSearch', {
    slice: 'core',
    // 纯读：语料是归档集成员（ghost 占一格）、读面是宿主 `readSession`，**不需要**回收站清册（`read:'none'`）。
    purity: 'pure',
    read: 'none',
    response: 'json',
    run: async (deps, body, ctx) => runArchiveSearch(deps, searchBodyOf(body), ctx.signal),
  }),
  searchPreview: defineRoute('searchPreview', {
    slice: 'core',
    // 纯读：取一条会话的命中窗口，同样零写入。寻址只认清册行（`rowId` 先对 raw 行查），外部输入进不了文件系统。
    purity: 'pure',
    read: 'raw',
    response: 'json',
    run: async (deps, body, read) => runSearchPreview(deps, searchPreviewBodyOf(body), await read.rows(), read.signal),
  }),
  archiveSearchPreview: defineRoute('archiveSearchPreview', {
    slice: 'core',
    // 纯读：归档档命中窗口，只认归档集成员；不读回收站清册（`read:'none'`）。
    purity: 'pure',
    read: 'none',
    response: 'json',
    run: async (deps, body, ctx) => runArchivePreview(deps, searchPreviewBodyOf(body), ctx.signal),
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
      const fields = body
      return readTrashDetail({ fs: deps.fs, rows: () => read.rows(), home: deps.home })(fields.entryId, fields.before)
    },
  }),
  export: defineRoute('export', {
    slice: 'core',
    purity: 'pure',
    read: 'raw',
    response: 'json',
    // 纯读：整本导出单条回收站会话为 Markdown，不写盘、不对账。
    run: async (deps, body, read) =>
      exportTrashMarkdown({ fs: deps.fs, rows: () => read.rows(), home: deps.home })(body.entryId, body.mode),
  }),
  entry: defineRoute('entry', {
    slice: 'core',
    purity: 'pure',
    read: 'raw',
    response: 'json',
    // 清册行寻址只认 raw 索引：不读日志、不对账；找不到才是 trash-empty，读盘失败不许折成「没有」。
    run: async (_deps, body, read) => entryWire(trashEntryOf(await read.rows(), body.entryId)),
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
      const fields = body
      return readArchiveDetail(deps)(fields.sessionId, fields.before, fields.rootSessionId)
    },
  }),
  archiveExport: defineRoute('archiveExport', {
    slice: 'core',
    purity: 'pure',
    read: 'none',
    response: 'json',
    // 纯读：与 `/archive-detail` 共用寻址边界，整本导出为 Markdown。
    run: async (deps, body) => exportArchiveMarkdown(deps)(body.sessionId, body.mode, body.rootSessionId),
  }),
  projectionWarm: defineRoute('projectionWarm', {
    slice: 'core',
    purity: 'chained',
    read: 'none',
    response: 'json',
    // 写动作：补暖会刷新宿主的派生缓存记录，且是长跑扫；进到达序链，单请求自带工作预算压住链占用。
    run: async (deps, body) => runProjectionWarm(deps, body.cursor, Date.now),
  }),
  rowTitles: defineRoute('rowTitles', {
    slice: 'core',
    purity: 'pure',
    read: 'none',
    response: 'json',
    // 纯读：只为窗口里点名的那几行开日志补暖；写回是宿主 fail-soft、进不了到达序链。不扫语料、不改清册。
    run: async (deps, body) => readRowTitles(deps, rowTitlesBodyOf(body)),
  }),
  filterPreview: defineRoute('filterPreview', {
    slice: 'core',
    purity: 'pure',
    read: 'none',
    response: 'json',
    // 纯读：按前缀 / 标题 / 项目 / 时间 / 体积 / 来源范围筛选待移入回收站的会话，不写清册与插件状态，只消费单趟缓存或候选集；
    // 标题筛选会经宿主 `coldSnapshot` 尽力回填派生缓存（ADR-0086），那是宿主的 fail-soft、不进到达序链。
    run: async (deps, body) => runFilterPreview(deps, filterBodyOf(body), Date.now),
  }),
})

/** 段名 → 那一行；不认识的段名回 `undefined`。必须问 `Object.hasOwn`：`constructor` 这类
 *  原型属性名会从索引读里「查到」一个函数，把未知路径判成已知路由。 */
export function routeOf(rest: string): RouteSpec | undefined {
  if (!Object.hasOwn(ROUTE_TABLE, rest)) return undefined
  return (ROUTE_TABLE as Record<string, RouteSpec | undefined>)[rest]
}
