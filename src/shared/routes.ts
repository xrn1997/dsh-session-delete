/**
 * 段名表与请求体 schema：**通道的声明层**（`ARCHITECTURE.md` §1）。
 *
 * 一张表管三件事：段名（相对 `/api` 前缀的路径）、方法、请求体形状；`body` 那一格指向
 * {@link BODY_SCHEMAS} 的 zod schema，Node 半在分发边界 `safeParse` 成 typed 字段。
 * 浏览器半只投影这张表（不写第二份字面量）。信封、失败码与成功值形状住 `wire.ts`。
 */
import { z } from 'zod'
import { APPLY_ACTIONS } from './apply-actions.js'

/** 插件专属前缀（段名相对它命名）。必须带插件名：宿主 exact Fetch 路由重名直接抛错，撞了整棵插件树 boot 失败。 */
export const SESSION_DELETE_API_PREFIX = '/dsh-session-delete-api'

/** 唯一的取数基础路径：宿主 `/api` + 插件前缀；全部段名与附件 URL 都从它起。 */
export const OFFICIAL_SESSION_DELETE_API_PREFIX = `/api${SESSION_DELETE_API_PREFIX}`

/** JSON 请求体按 UTF-8 字节计。整份确认名单须在一趟请求内送达。 */
export const JSON_BODY_MAX_BYTES = 1024 * 1024

/** 请求体线上形状：`none` 无字段、`query` 查询串，其余是 JSON 字段组（字段清单见 {@link BODY_SCHEMAS}）。
 *  名单从 {@link ROUTES} 的 `body` 格派生，不另写一份字面量；Node 半按它决定是否预读 JSON。 */
export type RouteBody = (typeof ROUTES)[keyof typeof ROUTES]['body']

/** 段名表（相对前缀）。每项 `{ path, method, body }`：方法与请求体也是线上形状（ADR-0090），
 *  路由记录与浏览器半都从这里派生，不写第二份字面量。逐条写动作统一走 apply；
 *  单条是长度为 1 的批量，仓里不留第二条执行路径。各段语义见下。 */
export const ROUTES = {
  list: { path: '/list', method: 'GET', body: 'none' },
  /** 按码核对可勾选的回收站组，清单码不放进 URL。 */
  purgeSelection: { path: '/purge-selection', method: 'POST', body: 'purgeSelection' },
  /** 通道的"在不在"专用：没有入参、没有副作用、没有磁盘读。 */
  ping: { path: '/ping', method: 'GET', body: 'none' },
  /** 只读能力探测（不暴露宿主版本）：启动时与 `/ping` 各问一次，UI 据此隐藏当前宿主永远做不了的动作。 */
  capabilities: { path: '/capabilities', method: 'GET', body: 'none' },
  integrations: { path: '/integrations', method: 'GET', body: 'none' },
  /** 其他会话的纯读入口。只接受清单发出的定位键，不接受路径、项目或工作区。 */
  integrationDetail: { path: '/integration-detail', method: 'POST', body: 'integrationDetail' },
  /** 会话全部消失后单独确认。不接受文件名、路径或部分段 ID。 */
  cleanSegmentNotes: { path: '/clean-segment-notes', method: 'POST', body: 'cleanSegmentNotes' },
  /** 单条详情（读回收站目录里那条会话自己的日志）。 */
  detail: { path: '/detail', method: 'POST', body: 'entry' },
  /** 纯读：单条回收站会话导出为 Markdown（整本日志，不截断分页）。 */
  export: { path: '/export', method: 'POST', body: 'exportTrash' },
  /** 纯读：按条目 id 从清册取一行（不读日志）；打开摘要之外的原会话 / 子会话时用。 */
  entry: { path: '/entry', method: 'POST', body: 'entryRef' },
  /** 旧版会忽略确认字段。apply 与 empty 使用新的 exact 段，页面跨版本存活时也不能落到旧写路径。 */
  apply: { path: '/apply-v2', method: 'POST', body: 'apply' },
  /** 纯读：确认框打开时现测选中组的「将释放」字节；不改清册、不对账、不进写链（ADR-0094）。 */
  releasePreview: { path: '/release-preview', method: 'POST', body: 'releasePreview' },
  /** 清空回收站。 */
  empty: { path: '/empty-v2', method: 'POST', body: 'empty' },
  /** 纯读：扫描回收站之外的无主子会话（父已不在语料/回收站）。 */
  orphans: { path: '/orphans', method: 'GET', body: 'none' },
  /** 附件字节（图片/普通文件）：全仓唯一的二进制响应段，按查询串寻址。 */
  attachment: { path: '/attachment', method: 'GET', body: 'query' },
  /** 纯读：扫全部引用源与附件库（图片、普通文件及别名），报无引用附件的数量、字节与预览清单；另附请求图片缓存占用。 */
  attachmentOrphans: { path: '/attachment-orphans', method: 'GET', body: 'none' },
  /** 聚合清理：删无引用的图片/普通文件（含文件名别名）并失效请求图片缓存，回 `AttachmentCleanupWire`。 */
  attachmentClean: { path: '/attachment-clean', method: 'POST', body: 'none' },
  /** 纯读：宿主 `session_projcache` 里找不到会话痕迹（语料/持久化、清册 raw 行与回收站目录都不认）的记录条数。 */
  projectionOrphans: { path: '/projection-orphans', method: 'GET', body: 'none' },
  /** 聚合清理：按 raw 行 + 目录名现扫（不对账、不改写清册），只删这一刻仍找不到会话痕迹的记录（不信任旧报告）。 */
  projectionClean: { path: '/projection-clean', method: 'POST', body: 'none' },
  /** 纯读：归档清单（registry 归档集 ∩ 语料，服务端一次算好行投影）。 */
  archiveList: { path: '/archive-list', method: 'GET', body: 'none' },
  /** 归档单条详情（POST 表达一个读，判据在 `src/server/routes/route-table.ts` 的 archiveDetail 行）：
   *  目标自己仍在归档集，**或**目标是 `rootSessionId` 那条已归档会话的依赖子会话（subagent / side）闭包成员；
   *  不是通用会话正文通道。 */
  archiveDetail: { path: '/archive-detail', method: 'POST', body: 'sessionId' },
  /** 纯读：单条归档会话导出为 Markdown（与 `/archive-detail` 共用寻址边界，整本日志不分页）。 */
  archiveExport: { path: '/archive-export', method: 'POST', body: 'exportArchive' },
  /** 纯读：在飞写入的进度快照（`idle` = 没写在飞）；写在飞时轮询也要立刻回，不进到达序链。 */
  progress: { path: '/progress', method: 'GET', body: 'none' },
  /** 纯读：**回收站档**按查询串扫一页（标题命中首页给全 + 正文命中一页 + 续扫游标）。不建索引、不缓存、零写入。 */
  search: { path: '/search', method: 'POST', body: 'search' },
  /** 纯读：**归档档**按查询串扫一页；语料是归档集成员（ghost 占一格、读不出记 skipped），读面是宿主
   *  `readSession`，**不碰回收站清册**。 */
  archiveSearch: { path: '/archive-search', method: 'POST', body: 'search' },
  /** 纯读：回收站档一条正文命中的窗口（前邻 / 命中 / 后邻）与本会话命中序号 / 相邻命中下标。 */
  searchPreview: { path: '/search-preview', method: 'POST', body: 'searchPreview' },
  /** 纯读：归档档一条正文命中的窗口；每次重校验归档集成员（ADR-0061 寻址边界）。 */
  archiveSearchPreview: { path: '/archive-search-preview', method: 'POST', body: 'searchPreview' },
  /** 纯读：按会话 ID 前缀 / 标题关键字 / 项目 / 时间 / 体积 / 来源范围筛选预览待移入回收站的会话清单。 */
  filterPreview: { path: '/filter-preview', method: 'POST', body: 'filterPreview' },
  /** 纯读：归档窗口里那几行冷行的标题补读（只为点名的 id 开日志；写回是宿主的 fail-soft，不进到达序链）。 */
  rowTitles: { path: '/row-titles', method: 'POST', body: 'rowTitles' },
  /** 写动作（主数据是宿主派生缓存）：按块补暖冷行，单请求自带工作预算、带游标续跑，必须进到达序链。 */
  projectionWarm: { path: '/projection-warm', method: 'POST', body: 'projectionWarm' },
} as const

/** 段名 → 那一段的路径；类型闸与运行期键集比对都跟着这张表走。 */
export type RouteName = (typeof ROUTES)[keyof typeof ROUTES]['path']

export type { ApplyAction } from './apply-actions.js'

/** 只声明页面确认过的清理范围，不承担鉴权。旧页面没有这个头，只能看和清图片副本。 */
export const ATTACHMENT_SCOPE_HEADER = 'x-dsh-session-delete-attachments'
export const ATTACHMENT_SCOPE = z.enum(['images', 'images-files-cache', 'cache-only'])
export type AttachmentScope = z.infer<typeof ATTACHMENT_SCOPE>

export function usesAttachmentScope(path: string, action: unknown): boolean {
  return (
    path === ROUTES.attachmentOrphans.path ||
    path === ROUTES.attachmentClean.path ||
    path === ROUTES.empty.path ||
    (path === ROUTES.apply.path && (action === 'purge' || action === 'orphan-clean'))
  )
}

/** 请求参数名：浏览器半发、Node 半读，同名同义；附件段是 query 参数。 */
export const PARAMS = {
  entryId: 'entryId',
  /** `/archive-detail` 的寻址键（红线：路径字段不过线）。 */
  sessionId: 'sessionId',
  readKey: 'readKey',
  groupId: 'groupId',
  revision: 'revision',
  /** 归档详情的只读根：看未归档子会话时带上已归档父会话的 id；给了也只用于校验闭包归属。 */
  rootSessionId: 'rootSessionId',
  /** `/detail` 的分页游标：只取这个块序号之前的块。缺省 = 从尾部取。 */
  before: 'before',
  action: 'action',
  ids: 'ids',
  filterGuard: 'filterGuard',
  selectionCode: 'selectionCode',
  purgeRevisions: 'purgeRevisions',
  undoRevisions: 'undoRevisions',
  attachmentId: 'id',
  attachmentKind: 'kind',
  attachmentName: 'name',
  /** 图片引用的媒体类型 / 宽高：只给宿主 `attachments.readImage` 做引用校验，不参与路径拼接。 */
  attachmentMediaType: 'mediaType',
  /** 字节数：图片支与文件支都带，先过 `maxAttachmentBytes` 闸再让宿主读。 */
  attachmentBytes: 'bytes',
  attachmentWidth: 'width',
  attachmentHeight: 'height',
  /** 检索的查询串（浏览器半去抖后原样发来；Node 半归一后匹配）。 */
  query: 'query',
  /** 正文命中续扫游标：上一页回的 `cursor` 原样带回；缺省 = 首页。 */
  cursor: 'cursor',
  /** 命中预览的寻址键：命中所在行（回收站条目 id / 归档 sessionId）。 */
  rowId: 'rowId',
  /** 命中预览要取的那条消息在会话抽取序里的下标。 */
  messageIndex: 'messageIndex',
  /** 按条件筛选：ID 前缀串（逗号 / 换行分隔，支持末尾 `*`）。 */
  idPrefix: 'idPrefix',
  /** 按条件筛选：标题关键字（大小写不敏感子串）。 */
  titleQuery: 'titleQuery',
  /** 按条件筛选：项目路径 / 目录名关键字（大小写不敏感子串，兼容分隔符与转义还原）。 */
  projectQuery: 'projectQuery',
  /** 按条件筛选：闲置天数下限（最后活动早于 N 天前；缺时间读数不命中）。 */
  idleDays: 'idleDays',
  /** 按条件筛选：最后活动时间下限（毫秒时间戳，含端点；缺时间读数不命中）。 */
  activityAfter: 'activityAfter',
  /** 按条件筛选：最后活动时间上限（毫秒时间戳，含端点；缺时间读数不命中）。 */
  activityBefore: 'activityBefore',
  /** 按条件筛选：会话日志最小体积（字节，含端点；缺大小读数不命中）。 */
  minBytes: 'minBytes',
  /** 按条件筛选：仅保留未归属任何工作区的会话。 */
  unownedOnly: 'unownedOnly',
  /** 按条件筛选：仅保留已归档会话。 */
  archivedOnly: 'archivedOnly',
  /** 导出模式：`dialogue`（仅对话）或 `full`（含思考、工具调用等过程内容）。 */
  exportMode: 'mode',
} as const

/* ── 请求体 schema：段名表 `body` 那一格的**内容**（ADR-0090 / ADR-0101） ───────────────────
 * 字段名、类型与拒绝原文都由 zod 声明一次；Node 半在分发边界 `safeParse`，半开对象只取声明的格。 */

const requiredString = (field: string): z.ZodString =>
  z.string({ error: `请求体需带非空字符串字段 ${field}` }).min(1, `请求体需带非空字符串字段 ${field}`)

const optionalString = (field: string): z.ZodOptional<z.ZodString> => {
  const message = `请求体字段 ${field} 需是非空字符串`
  return z.string({ error: message }).min(1, message).optional()
}

const optionalBoolean = (field: string): z.ZodOptional<z.ZodBoolean> =>
  z.boolean({ error: `请求体字段 ${field} 需是布尔值` }).optional()

/** 导出模式：仅对话（用户与助手）或完整记录（含思考、工具调用与过程块）。 */
export const EXPORT_MODES = ['dialogue', 'full'] as const
export const EXPORT_MODE = z.enum(EXPORT_MODES, {
  error: `导出模式不认识：需是 ${EXPORT_MODES.join(' / ')} 之一`,
})
export type ExportMode = z.infer<typeof EXPORT_MODE>

/** 闲置天数筛选的上限（约 100 年）：防溢出，也给前端输入框共用同一上限。 */
export const FILTER_IDLE_DAYS_MAX = 36500

const optionalPositiveInt = (field: string, max?: number): z.ZodOptional<z.ZodNumber> => {
  const message = max === undefined ? `请求体字段 ${field} 需是正整数` : `请求体字段 ${field} 需是 1–${max} 的整数`
  const base = z.number({ error: message }).int(message).min(1, message)
  return (max === undefined ? base : base.max(max, message)).optional()
}

const optionalCursor = (field: string): z.ZodOptional<z.ZodNumber> => {
  const message = `请求体字段 ${field} 需是非负整数`
  return z.number({ error: message }).int(message).min(0, message).optional()
}

const requiredNumber = (field: string): z.ZodNumber => {
  const message = `请求体字段 ${field} 需是非负整数`
  return z.number({ error: message }).int(message).min(0, message)
}

const idArray = (field: string): z.ZodArray<z.ZodString> => {
  const message = `请求体需带 ${field}：非空字符串组成的非空数组`
  return z.array(z.string({ error: message }).min(1, message), { error: message }).min(1, message)
}

/** 维护操作按块确认：筛选预览守卫只带已确认范围；第三方迁移另带报告版本与完整对话键。 */
const FILTER_PREVIEW_GUARD = z.strictObject({
  extraIds: z.array(z.string().min(1)),
  ownedIds: z.array(z.string().min(1)),
})
const INTEGRATION_MOVE_GUARD = z.strictObject({
  integrationGroups: z.array(z.string().min(1).max(256)).min(1),
  integrationRevision: z.string().regex(/^[a-f0-9]{64}$/u),
  extraIds: z.array(z.string().min(1)).max(0),
  ownedIds: z.array(z.string().min(1)),
})
export const FILTER_MOVE_GUARD = z.union([INTEGRATION_MOVE_GUARD, FILTER_PREVIEW_GUARD])
export type FilterMoveGuard = z.infer<typeof FILTER_MOVE_GUARD>
export type IntegrationMoveGuard = z.infer<typeof INTEGRATION_MOVE_GUARD>
export type FilterPreviewGuard = z.infer<typeof FILTER_PREVIEW_GUARD>
export function isIntegrationMoveGuard(guard: FilterMoveGuard): guard is IntegrationMoveGuard {
  return 'integrationRevision' in guard
}

/** 清单码只定位一批条目，不是授权。输入允许省略中间的连字符。 */
export const SELECTION_CODE = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-HJ-NP-Z2-9]{4}-?[A-HJ-NP-Z2-9]{4}$/u, '清单码格式无效')
  .transform((code) => (code.length === 8 ? code.slice(0, 4) + '-' + code.slice(4) : code))

export const INTEGRATION_READ_KEY = z.string().regex(/^[a-f0-9]{64}$/u)
/** 每个可见组的一次确认范围，绑定清册版本和盘上后代。 */
export const PURGE_REVISION = z.string().regex(/^[A-Za-z0-9_-]{43}$/u)

export const BODY_SCHEMAS = {
  none: null,
  query: null,
  purgeSelection: z.object({ [PARAMS.selectionCode]: SELECTION_CODE }),
  cleanSegmentNotes: z.strictObject({
    [PARAMS.groupId]: z.string().min(1).max(256),
    [PARAMS.revision]: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
  integrationDetail: z.strictObject({
    [PARAMS.readKey]: INTEGRATION_READ_KEY,
    [PARAMS.sessionId]: requiredString(PARAMS.sessionId),
    [PARAMS.before]: optionalCursor(PARAMS.before),
  }),
  entry: z.object({
    [PARAMS.entryId]: requiredString(PARAMS.entryId),
    [PARAMS.before]: optionalCursor(PARAMS.before),
  }),
  exportTrash: z.object({
    [PARAMS.entryId]: requiredString(PARAMS.entryId),
    [PARAMS.exportMode]: EXPORT_MODE.optional(),
  }),
  exportArchive: z.object({
    [PARAMS.sessionId]: requiredString(PARAMS.sessionId),
    [PARAMS.rootSessionId]: optionalString(PARAMS.rootSessionId),
    [PARAMS.exportMode]: EXPORT_MODE.optional(),
  }),
  entryRef: z.object({
    [PARAMS.entryId]: requiredString(PARAMS.entryId),
  }),
  empty: z.strictObject({ [PARAMS.revision]: PURGE_REVISION }),
  apply: z
    .strictObject({
      [PARAMS.action]: z.enum(APPLY_ACTIONS, {
        error: `批量动作不认识：需是 ${APPLY_ACTIONS.join(' / ')} 之一`,
      }),
      [PARAMS.ids]: idArray(PARAMS.ids),
      [PARAMS.filterGuard]: FILTER_MOVE_GUARD.optional(),
      /** 导入后的手动操作仍须给出明确 ids。此字段只会额外拒绝已失效的选择。 */
      [PARAMS.selectionCode]: SELECTION_CODE.optional(),
      [PARAMS.purgeRevisions]: z.array(PURGE_REVISION).optional(),
      [PARAMS.undoRevisions]: z.array(PURGE_REVISION).optional(),
    })
    .refine(({ action, filterGuard }) => !filterGuard || action === 'delete', '只有移入接受筛选预览')
    .refine(
      ({ action, selectionCode }) => !selectionCode || action === 'purge' || action === 'restore',
      '只有恢复和彻底删除接受清单码',
    )
    .refine(
      ({ action, ids, purgeRevisions }) =>
        action === 'purge' || action === 'orphan-clean'
          ? purgeRevisions?.length === ids.length
          : purgeRevisions === undefined,
      '删除前须逐项确认当前范围，请刷新清单或重新检查',
    )
    .refine(
      ({ action, ids, undoRevisions, selectionCode }) =>
        undoRevisions === undefined ||
        (action === 'restore' && selectionCode === undefined && undoRevisions.length === ids.length),
      '撤销须逐项确认移入的条目',
    ),
  /** 确认预览：组根 id 列表；去重、映射到可见组与测量住 `src/server/routes/read-models.ts`。 */
  releasePreview: z.object({ [PARAMS.ids]: idArray(PARAMS.ids) }),
  sessionId: z.object({
    [PARAMS.sessionId]: requiredString(PARAMS.sessionId),
    [PARAMS.before]: optionalCursor(PARAMS.before),
    [PARAMS.rootSessionId]: optionalString(PARAMS.rootSessionId),
  }),
  /** 检索一页：查询串必填、游标缺省 = 首页；语料由**段名**（`/search` vs `/archive-search`）决定，不在请求体里再带一次范围。 */
  search: z.object({
    [PARAMS.query]: requiredString(PARAMS.query),
    [PARAMS.cursor]: optionalString(PARAMS.cursor),
  }),
  /** 命中预览：寻址键 + 消息下标；语料同样由段名决定。 */
  searchPreview: z.object({
    [PARAMS.query]: requiredString(PARAMS.query),
    [PARAMS.rowId]: requiredString(PARAMS.rowId),
    [PARAMS.messageIndex]: requiredNumber(PARAMS.messageIndex),
  }),
  /** 按条件筛选预览：可选筛选维度，语义非空与时间范围交叉校验住 `src/server/services/verbs/filter-preview.ts`。 */
  filterPreview: z.object({
    [PARAMS.idPrefix]: optionalString(PARAMS.idPrefix),
    [PARAMS.titleQuery]: optionalString(PARAMS.titleQuery),
    [PARAMS.projectQuery]: optionalString(PARAMS.projectQuery),
    [PARAMS.idleDays]: optionalPositiveInt(PARAMS.idleDays, FILTER_IDLE_DAYS_MAX),
    [PARAMS.activityAfter]: optionalCursor(PARAMS.activityAfter),
    [PARAMS.activityBefore]: optionalCursor(PARAMS.activityBefore),
    [PARAMS.minBytes]: optionalPositiveInt(PARAMS.minBytes),
    [PARAMS.unownedOnly]: optionalBoolean(PARAMS.unownedOnly),
    [PARAMS.archivedOnly]: optionalBoolean(PARAMS.archivedOnly),
  }),
  /** 窗口补读：调用方点名要补的行；上限与去重住 `src/server/routes/read-models.ts`。 */
  rowTitles: z.object({ [PARAMS.ids]: idArray(PARAMS.ids) }),
  /** 全量补暖：游标缺席 = 从头；形状解码住 `src/server/services/verbs/projection-warm.ts`。 */
  projectionWarm: z.object({ [PARAMS.cursor]: optionalString(PARAMS.cursor) }),
} as const satisfies Record<RouteBody, z.ZodType | null>

/** 检索两段的请求字段（schema 推导的类型面）：语义校验住 `src/server/routes/search.ts`，字段形状只住这里。 */
export type SearchBodyFields = z.infer<typeof BODY_SCHEMAS.search>
export type SearchPreviewBodyFields = z.infer<typeof BODY_SCHEMAS.searchPreview>
export type FilterPreviewBodyFields = z.infer<typeof BODY_SCHEMAS.filterPreview>
