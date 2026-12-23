/**
 * 检索的**编排层**：把语料扫成「元数据命中（标题 / 会话 id，首页即给全）+ 正文命中（按游标分页）」。
 *
 * 四条口径：
 * ① **不建索引、不缓存**：回收站每次请求都现解压走帧，归档读宿主 `readSession` 事件流。索引是第二份事实源，会因会话继续写入 / 压缩 / 修复而失效，
 *    而回收站的语义是"永不自动过期、随时可恢复"——维护一份会腐烂的副本比多解几次便宜得多（ADR-0074）。
 * ② **扫描序 = 可见组序**：组根按清册原序、根接住的孩子紧跟其根；服务端不复刻界面的项目分组排序（那是视图语义），
 *    标题命中只认组根标题、会话 id 命中按行（含孩子，`groupId` 归组根）、正文区按这条扫描序，分页也稳定。
 *    游标记「下一条待扫的会话 + 该会话内已扫到的消息」，不记语料下标。
 * ③ **读不出的会话不是"没有"**：解不开、超上限的进 `skipped` 单列，单位是**会话**（与 `scanned/total` 同单位），
 *    界面必须说出来（否则用户以为自己搜全了）。
 * ④ **预算是会话的属性、分页是传输的属性**：字符预算归抽取器（停机只停"收命中"、不停"计字符"），
 *    编排层只负责一页扫多少会话。这样任何页都不会出现「先给了命中、后来又说没搜完」的半截结论。
 *
 * 两档的语料与读面不同，**由段名分开**（`/search` = 回收站、`/archive-search` = 归档）：回收站读清册目录里的
 * 日志文件（`readWholeSessionLog`），归档读宿主 `readSession` 的整本事件流；归档档是**平铺**的（一行一条会话、
 * 不折孩子，`groupId` 就是 `sessionId`），且只认归档集成员（ADR-0061 的寻址边界）。分页 / 预算 / 游标的状态机
 * 只写一遍（{@link runPagedSearch}），档差异由 {@link SearchSource} 的七格适配器注入。
 */
import { type TrashEntry } from '../trash/entry.js'
import { readTrashLog } from '../trash/log-read.js'
import { preferredNameOf } from '../../../shared/display-name.js'
import { rootIdOf, visibleGroups } from '../trash/groups.js'
import { mapLimit } from '../domain/map-limit.js'
import { ROW_READ_CONCURRENCY } from '../trash/session-rows.js'
import { readPreview } from '../search/preview.js'
import { scanBody, SEARCH_MAX_LOG_BYTES, SEARCH_MAX_TEXT_CHARS } from '../search/scan.js'
import {
  WorkerPoolDisposedError,
  WorkerTaskFailureError,
  type PreviewEventsTask,
  type PreviewRawTask,
  type ScanEventsTask,
  type ScanRawTask,
  type SearchScanOutcome,
} from '../../adapters/ports/search-port.js'
import {
  encodeCursor,
  findRanges,
  hashQuery,
  normalizeQuery,
  sessionIdNeedleOf,
  snippetOf,
  type SearchCursor,
} from '../trash/search-text.js'
import type { CoreDeps } from '../../deps.js'
import { failureText, routeError, verbErrorText } from '../../errors.js'
import type {
  SearchBodyHitWire,
  SearchPageWire,
  SearchPreviewWire,
  SearchScopeWire,
  SearchSessionIdHitWire,
  SearchSkippedWire,
  SearchTitleHitWire,
} from '../../../shared/wire.js'

/** `/search` 与 `/archive-search` 的请求。 */
export interface SearchRequest {
  /** 已归一（trim + 小写）的查询串；匹配与哈希都认它。 */
  readonly query: string
  readonly cursor: SearchCursor | undefined
}

/** 请求是否已被宿主 bridge 取消（函数形式绕开 TS 对 `signal.aborted` 的控制流窄化）。 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted
}

/** 扫一条会话的 worker 路线与主线程回退：仅池基础设施不可用时回落同步实现，
 *  毒任务（超时 / 崩溃 / 序列化失败）与已取消、池已关闭绝不回落主线程。 */
async function scanWithWorker(
  deps: CoreDeps,
  task: ScanRawTask | ScanEventsTask,
  signal?: AbortSignal,
): Promise<ScanOutcome> {
  try {
    return mapScanOutcome(await deps.searchScan.scan(task, signal))
  } catch (error) {
    if (isAborted(signal)) return { ok: true, lastHitIndex: -1, hits: [], hasMore: false, cancelled: true }
    if (error instanceof WorkerTaskFailureError || error instanceof WorkerPoolDisposedError)
      return { ok: false, reason: 'unreadable' }
  }
  return mapScanOutcome(scanBody(task, signal === undefined ? undefined : () => isAborted(signal)))
}

/** `/search-preview` 与 `/archive-search-preview` 的请求。 */
export interface SearchPreviewRequest {
  readonly query: string
  readonly rowId: string
  readonly messageIndex: number
}

/** 一页最多回多少条正文命中。 */
export const SEARCH_PAGE_HITS = 20
/** 一页最多扫多少条会话（防单个请求被一个大回收站拖死）。 */
export const SEARCH_PAGE_SESSIONS = 40
/** 一页的软时限：到点先回这一页，剩下的走游标续扫。 */
export const SEARCH_PAGE_MS = 1500
/** 归档档一页最多扫多少条会话：`readSession` 是整本事件流（没有字节读数、也没有流式），单页条数压小。 */
export const SEARCH_ARCHIVE_PAGE_SESSIONS = 8
/** 两道预算闸的数值住 `src/server/services/search/scan.ts`（worker 与主线程回退共用同一对值）；这里只是对外再导出。 */
export { SEARCH_MAX_LOG_BYTES, SEARCH_MAX_TEXT_CHARS }

/** 摘录开窗宽度（字符）：标题短、正文长。 */
const TITLE_SNIPPET = { before: 40, after: 60 } as const

/** 一条标题命中：标题只读不扫日志，标题命中没有消息位置（判别式联合）。 */
function titleHitOf(rowId: string, groupId: string, title: string, query: string): SearchTitleHitWire | null {
  if (findRanges(title, query).length === 0) return null
  const snippet = snippetOf(title, query, TITLE_SNIPPET.before, TITLE_SNIPPET.after)
  return { rowId, groupId, kind: 'title', snippet: snippet.text, ranges: snippet.ranges, isChild: rowId !== groupId }
}

/**
 * 一条会话 id 命中：与标题命中同为元数据命中（零日志读、首页给全）。
 * 匹配口径住 `sessionIdNeedleOf`（去掉 `session-` 公共前缀、短查询不横扫）；高亮用的是它交回的针，
 * 不是原始查询串——带前缀的查询在无前缀的旧 id 上只能高亮有效段。
 */
function sessionIdHitOf(
  rowId: string,
  groupId: string,
  sessionId: string,
  query: string,
): SearchSessionIdHitWire | null {
  const needle = sessionIdNeedleOf(sessionId, query)
  if (needle === undefined) return null
  const snippet = snippetOf(sessionId, needle, TITLE_SNIPPET.before, TITLE_SNIPPET.after)
  return {
    rowId,
    groupId,
    kind: 'sessionId',
    snippet: snippet.text,
    ranges: snippet.ranges,
    isChild: rowId !== groupId,
  }
}

/* ── 回收站语料：清册目录里的日志文件 ────────────────────────────────────────────── */

/** 展平后的扫描单元：一条会话（组根或孩子）连同它归属的结果行。 */
interface ScanCell {
  readonly row: TrashEntry
  readonly groupId: string
}

function scanCellsOf(rows: readonly TrashEntry[]): ScanCell[] {
  return visibleGroups(rows).flatMap(({ root, kids }) => [
    { row: root, groupId: root.id },
    ...kids.map((kid) => ({ row: kid, groupId: root.id })),
  ])
}

/**
 * 扫一条会话的结论：正常扫完（带上命中的**本条会话局部**命中与最后一条命中消息的下标），或读不出 / 超限。
 * 命中先落在局部数组里、`ok` 才由调用方并入整页：超限（`finish().ok === false`）时一条都不许出线。
 */
type ScanOutcome =
  | {
      readonly ok: true
      readonly lastHitIndex: number
      readonly hits: readonly SearchBodyHitWire[]
      readonly hasMore: boolean
      readonly cancelled?: boolean
    }
  | { readonly ok: false; readonly reason: SearchSkippedWire['reason'] }

function mapScanOutcome(outcome: SearchScanOutcome): ScanOutcome {
  switch (outcome.kind) {
    case 'hits':
      return { ok: true, lastHitIndex: outcome.lastHitIndex, hits: outcome.hits, hasMore: outcome.hasMore }
    case 'skipped':
      return { ok: false, reason: outcome.reason }
    case 'cancelled':
      return { ok: true, lastHitIndex: -1, hits: [], hasMore: false, cancelled: true }
    case 'preview':
    case 'preview-error':
      return { ok: false, reason: 'unreadable' }
  }
}

/**
 * 扫一条会话，把命中收进局部数组；`afterMessageIndex` 之前的消息跳过（续页用）。
 * 本条会话的命中数到 `limit` 就停收命中，但抽取器**继续计字符到会话结束**（或到预算溢出为止）——
 * 预算结论因此对整条会话成立，续页不会翻出「前页已命中、后页说太大」。
 */
async function scanOne(
  deps: CoreDeps,
  cell: ScanCell,
  query: string,
  afterMessageIndex: number,
  limit: number,
  signal?: AbortSignal,
): Promise<ScanOutcome> {
  if (isAborted(signal)) return { ok: true, lastHitIndex: -1, hits: [], hasMore: false, cancelled: true }
  // 读路一份（`readTrashLog`）：这一段过去与命中预览各写一遍，上限与失败分类三处同步。
  const read = await readTrashLog(deps, cell.row, deps.home, SEARCH_MAX_LOG_BYTES)
  if (!read.ok) return { ok: false, reason: read.reason }
  if (isAborted(signal)) return { ok: true, lastHitIndex: -1, hits: [], hasMore: false, cancelled: true }

  const task: ScanRawTask = {
    mode: 'scan',
    raw: read.raw,
    rowId: cell.row.id,
    groupId: cell.groupId,
    query,
    afterMessageIndex,
    limit,
  }

  return await scanWithWorker(deps, task, signal)
}

/* ── 归档语料：宿主 readSession 的整本事件流，平铺（一行一条会话） ────────────────── */

/** 归档档的扫描单元：一条已归档会话。`groupId` 就是 `sessionId`（不折孩子——闭包里的未归档孩子不进归档检索，ADR-0061）。 */
interface ArchiveCell {
  readonly sessionId: string
  readonly title: string
}

/** 归档语料：归档集成员按 `archivedSessionIds()` 的原序（ghost 占一格，扫描按读不出记 skipped）。
 *  归档服务缺席 ⇒ `io`（不拿「搜到零条」冒充「没有」）。
 *  元数据命中（标题 / 会话 id）只在首页产出（续页两者恒空）；续页不白付一次全量标题读。
 *
 *  标题口径与归档清单行**同一份显示名**（`src/server/services/trash/session-rows.ts` 的 `projectRowFacts`）：批量标题缺席
 *  ⇒ 逐条回退 `titleOf`（旧宿主不是「这一条读不出」）；子代理行 label 优先于日志标题。不拿空标题冒充
 *  「没有这条命中」——归档检索的标题区与正文区一样，读不出就是读不出。 */
async function archiveCellsOf(deps: CoreDeps): Promise<ArchiveCell[]> {
  const archived = await deps.host.archivedSessionIds()
  const cached = await deps.host.cachedSessionRows(archived, { sizeFailure: 'absent' })
  if (cached.status === 'corpus-missing') {
    throw verbErrorText('io', failureText('corpus-unavailable'), '归档语料不可见，检索无法进行')
  }
  // 顺序只认 `archivedSessionIds()`：续页拿同一面做身份校验，两处顺序必须同源，否则翻页会跳行。
  if (cached.status === 'ready') {
    const titleById = new Map(cached.rows.map((row) => [row.sessionId, preferredNameOf(row)]))
    return archived.map((sessionId) => ({ sessionId, title: titleById.get(sessionId) ?? '' }))
  }
  const corpus = await deps.host.listSessions()
  if (!corpus.available) throw verbErrorText('io', failureText('corpus-unavailable'), '归档语料不可见，检索无法进行')
  const byId = new Map(corpus.value.map((identity) => [identity.sessionId, identity]))
  /** 语料里没有的归档 id（ghost）不参与标题读，但**仍占一格**：续页拿 `archivedSessionIds` 的规模验身份，
   *  首页的成员集必须与它同源——「归档集有、语料已无」的一条会把翻页在第二页折断。 */
  const identities = archived.flatMap((sessionId) => {
    const identity = byId.get(sessionId)
    return identity === undefined ? [] : [identity]
  })
  const titles = await deps.host.titleSnapshots(identities.map((identity) => identity.sessionId))
  const cells = titles.available
    ? await mapLimit(identities, ROW_READ_CONCURRENCY, async (identity) => {
        const logTitle = titles.value.get(identity.sessionId) ?? ''
        if (!identity.subagent) return { sessionId: identity.sessionId, title: logTitle }
        // 子代理的显示名是 label；空 label 才回落日志标题（与 Node 半的显示名同序）。
        const label = await deps.host.labelOf(identity.sessionId)
        return { sessionId: identity.sessionId, title: preferredNameOf({ label, title: logTitle }) }
      })
    : await mapLimit(identities, ROW_READ_CONCURRENCY, async (identity) => ({
        sessionId: identity.sessionId,
        title: await deps.host.titleOf(identity.sessionId),
      }))
  const titleById = new Map(cells.map((cell) => [cell.sessionId, cell.title]))
  return archived.map((sessionId) => ({ sessionId, title: titleById.get(sessionId) ?? '' }))
}

/** 归档事件流预过滤：抽取器只读 `user/message` / `assistant/message` / `command/run`，先剔除占绝大多数体积的 `tool/result`，避免整表结构化克隆过 worker 线程。 */
function messageEventsOf(
  events: readonly { readonly type: string; readonly time: number; readonly data?: unknown }[],
): readonly { readonly type: string; readonly time: number; readonly data?: unknown }[] {
  return events.filter(
    (event) => event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'command/run',
  )
}

/** 一条归档会话的扫描：整本事件流喂同一个抽取器（回收站读日志文件、这里读宿主事件流，语料口径同一份）。 */
async function scanArchiveOne(
  deps: CoreDeps,
  cell: ArchiveCell,
  query: string,
  afterMessageIndex: number,
  limit: number,
  signal?: AbortSignal,
): Promise<ScanOutcome> {
  if (isAborted(signal)) return { ok: true, lastHitIndex: -1, hits: [], hasMore: false, cancelled: true }
  let read
  try {
    read = await deps.host.readSession(cell.sessionId)
  } catch {
    return { ok: false, reason: 'unreadable' }
  }
  if (isAborted(signal)) return { ok: true, lastHitIndex: -1, hits: [], hasMore: false, cancelled: true }
  const task: ScanEventsTask = {
    mode: 'scan',
    events: messageEventsOf(read.events),
    rowId: cell.sessionId,
    groupId: cell.sessionId,
    query,
    afterMessageIndex,
    limit,
  }
  return await scanWithWorker(deps, task, signal)
}

/* ── 一页检索的驱动：分页 / 预算 / 游标的状态机只写一遍 ───────────────────────────── */

/** 一页检索的公共开头：归一查询串、校验**本档**游标。两档各用各的 `scope`，跨档游标一律 400。 */
interface OpenedSearch {
  readonly query: string
  readonly queryHash: string
  readonly cursor: SearchCursor | undefined
}

function openSearch(request: SearchRequest, scope: SearchScopeWire): OpenedSearch {
  const query = normalizeQuery(request.query)
  if (query === undefined) throw routeError('bad-request', 400, '检索词不能是空白')
  const queryHash = hashQuery(query)
  const { cursor } = request
  if (cursor !== undefined && (cursor.scope !== scope || cursor.queryHash !== queryHash)) {
    throw routeError('bad-request', 400, '检索游标不属于这一次查询')
  }
  return { query, queryHash, cursor }
}

/**
 * 一档语料的适配器：分页驱动只认七格。**首页贵、续页便宜**写进接口：
 * `open` 读出元数据命中（标题 / 会话 id；归档档是整套会话头，贵），`resume` 只验语料身份并交回有序 id（便宜）。
 */
interface SearchSource<Cell> {
  readonly scope: SearchScopeWire
  /** 一页最多扫多少条会话。 */
  readonly pageSessions: number
  /** 首页：语料与标题 / 会话 id 命中一次读出。 */
  open(query: string): Promise<{
    readonly cells: readonly Cell[]
    readonly titleHits: readonly SearchTitleHitWire[]
    readonly sessionIdHits: readonly SearchSessionIdHitWire[]
  }>
  /** 续页：语料规模对得上就交回有序 id；对不上回 `null`（这一页判 `incomplete`，不重建语料）。 */
  resume(total: number): Promise<readonly string[] | null>
  scan(id: string, afterMessageIndex: number, limit: number): Promise<ScanOutcome>
  idOf(cell: Cell): string
  groupIdOf(id: string): string
}

/** 一页检索：标题 / 会话 id 命中首页给全，正文命中按实体游标续扫；`cursor === null` 表示扫完。 */
async function runPagedSearch<Cell>(
  source: SearchSource<Cell>,
  opened: OpenedSearch,
  signal?: AbortSignal,
): Promise<SearchPageWire> {
  const { query, queryHash, cursor } = opened
  const bodyHits: SearchBodyHitWire[] = []
  const skipped: SearchSkippedWire[] = []
  let titleHits: readonly SearchTitleHitWire[] = []
  let sessionIdHits: readonly SearchSessionIdHitWire[] = []
  let ids: readonly string[]
  if (cursor === undefined) {
    const page = await source.open(query)
    titleHits = page.titleHits
    sessionIdHits = page.sessionIdHits
    ids = page.cells.map((cell) => source.idOf(cell))
  } else {
    const resumed = await source.resume(cursor.total)
    // 语料规模变了（归档 / 恢复 / 删除）：游标不再可信。`cursor:null` 在客户端等于「搜完了」，
    // 所以必须带 `incomplete`：保留已得结果、给「重新检索」，不把没扫过的尾部冒充没有。
    if (resumed === null) {
      return {
        titleHits,
        sessionIdHits,
        bodyHits,
        cursor: null,
        scanned: 0,
        total: cursor.total,
        skipped,
        incomplete: true,
      }
    }
    ids = resumed
  }
  const total = ids.length
  const startedAt = Date.now()
  const startIndex = cursor === undefined ? 0 : ids.findIndex((id) => id === cursor.rowId)
  let index = startIndex
  let after = cursor === undefined ? -1 : cursor.messageIndex
  let scanned = 0
  let nextCursor: string | null = null

  // 游标指向的会话已经不在这份快照里（被恢复 / 删除）：尾部会话一条都没扫。
  if (cursor !== undefined && index < 0) {
    return { titleHits, sessionIdHits, bodyHits, cursor: null, scanned: 0, total, skipped, incomplete: true }
  }
  while (index < ids.length) {
    const id = ids[index]
    if (id === undefined) break
    // 宿主 bridge 在请求关闭时 abort：别为了一个没人收的响应再扫下去。
    if (isAborted(signal)) break
    if (scanned >= source.pageSessions || Date.now() - startedAt >= SEARCH_PAGE_MS) {
      nextCursor = encodeCursor({ v: 1, scope: source.scope, queryHash, rowId: id, messageIndex: after, total })
      break
    }
    const outcome = await source.scan(id, after, SEARCH_PAGE_HITS - bodyHits.length)
    if (outcome.ok) bodyHits.push(...outcome.hits)
    else skipped.push({ rowId: id, groupId: source.groupIdOf(id), reason: outcome.reason })
    if (outcome.ok && outcome.cancelled === true) {
      scanned += 1
      break
    }
    // 命中数到上限：只有本条会话确实还有后续命中时才原地停留（不记为已扫完）；
    // 本条已扫尽时直接记为已扫完，游标推到下一条会话（若已是末条则直接结束，零多余续页）。
    if (outcome.ok && bodyHits.length >= SEARCH_PAGE_HITS) {
      if (outcome.hasMore) {
        nextCursor = encodeCursor({
          v: 1,
          scope: source.scope,
          queryHash,
          rowId: id,
          messageIndex: outcome.lastHitIndex,
          total,
        })
        break
      }
      scanned += 1
      const nextId = ids[index + 1]
      if (nextId !== undefined) {
        nextCursor = encodeCursor({
          v: 1,
          scope: source.scope,
          queryHash,
          rowId: nextId,
          messageIndex: -1,
          total,
        })
      }
      break
    }
    scanned += 1
    if (isAborted(signal)) break
    index += 1
    after = -1
  }
  if (isAborted(signal)) {
    return {
      titleHits,
      sessionIdHits,
      bodyHits,
      cursor: null,
      scanned: startIndex + scanned,
      total,
      skipped,
      incomplete: true,
    }
  }
  // `scanned` 是**这一场检索**已扫过的会话（游标点之前那段按 `startIndex` 补上），界面据此显示 k / N。
  return { titleHits, sessionIdHits, bodyHits, cursor: nextCursor, scanned: startIndex + scanned, total, skipped }
}

/** 回收站档的一页检索（段名 `/search`）：标题 / 会话 id 命中首页给全，正文命中按实体游标续扫。 */
export async function runSearch(
  deps: CoreDeps,
  request: SearchRequest,
  rows: readonly TrashEntry[],
  signal?: AbortSignal,
): Promise<SearchPageWire> {
  const opened = openSearch(request, 'trash')
  // 清册快照已在手：首页与续页的语料都从这一份派生（续页不重读盘）。
  const cells = scanCellsOf(rows)
  const byId = new Map(cells.map((cell) => [cell.row.id, cell]))
  const titleHitsOf = (sourceCells: readonly ScanCell[], query: string): SearchTitleHitWire[] =>
    sourceCells.flatMap((cell) => {
      // 标题命中的语料是**组根**那一行的标题（孩子并到父行，不单独产生标题命中）。
      if (cell.row.id !== cell.groupId) return []
      const hit = titleHitOf(cell.row.id, cell.groupId, cell.row.title, query)
      return hit === null ? [] : [hit]
    })
  // 会话 id 命中按**行**（组根与孩子都算）：孩子 id 也要能搜到，`groupId` 仍指向组根。
  const sessionIdHitsOf = (sourceCells: readonly ScanCell[], query: string): SearchSessionIdHitWire[] =>
    sourceCells.flatMap((cell) => {
      const hit = sessionIdHitOf(cell.row.id, cell.groupId, cell.row.sessionId, query)
      return hit === null ? [] : [hit]
    })
  return await runPagedSearch<ScanCell>(
    {
      scope: 'trash',
      pageSessions: SEARCH_PAGE_SESSIONS,
      open: (query) =>
        Promise.resolve({
          cells,
          titleHits: titleHitsOf(cells, query),
          sessionIdHits: sessionIdHitsOf(cells, query),
        }),
      // 清册快照就是这一场的语料：规模对得上即续扫（同一份内存数组，零 I/O）。
      resume: (total) => Promise.resolve(cells.length === total ? cells.map((cell) => cell.row.id) : null),
      scan: async (id, after, limit) => {
        const cell = byId.get(id)
        // 语料身份已由 resume 验过；同一拍里被写走的行按读不出记，不静默丢。
        if (cell === undefined) return { ok: false, reason: 'unreadable' }
        return await scanOne(deps, cell, opened.query, after, limit, signal)
      },
      idOf: (cell) => cell.row.id,
      groupIdOf: (id) => byId.get(id)?.groupId ?? id,
    },
    opened,
    signal,
  )
}

/** 归档档的一页检索（段名 `/archive-search`）：与回收站同一条分页协议，语料换成归档集成员（ghost 占一格）。 */
export async function runArchiveSearch(
  deps: CoreDeps,
  request: SearchRequest,
  signal?: AbortSignal,
): Promise<SearchPageWire> {
  const opened = openSearch(request, 'archive')
  return await runPagedSearch<ArchiveCell>(
    {
      scope: 'archive',
      pageSessions: SEARCH_ARCHIVE_PAGE_SESSIONS,
      open: async (query) => {
        const cells = await archiveCellsOf(deps)
        const titleHits = cells.flatMap((cell) => {
          const hit = titleHitOf(cell.sessionId, cell.sessionId, cell.title, query)
          return hit === null ? [] : [hit]
        })
        const sessionIdHits = cells.flatMap((cell) => {
          const hit = sessionIdHitOf(cell.sessionId, cell.sessionId, cell.sessionId, query)
          return hit === null ? [] : [hit]
        })
        return { cells, titleHits, sessionIdHits }
      },
      // 续页只要归档集的**成员与规模**：`archivedSessionIds` 是便宜面，不碰会话头（ADR-0091）。
      resume: async (total) => {
        const ids = await deps.host.archivedSessionIds()
        return ids.length === total ? ids : null
      },
      scan: async (id, after, limit) =>
        await scanArchiveOne(deps, { sessionId: id, title: '' }, opened.query, after, limit, signal),
      idOf: (cell) => cell.sessionId,
      groupIdOf: (id) => id,
    },
    opened,
    signal,
  )
}

/* ── 命中预览：两档共用同一份窗口构造（`src/server/services/search/preview.ts`） ───────────────────── */

/** 预览失败面 → 用户可见错误：worker 远端与主线程回退共用同一条映射。 */
function throwPreviewFailure(reason: 'bad-index' | 'too-large' | 'unreadable'): never {
  if (reason === 'bad-index') throw routeError('bad-request', 400, '这个位置不是这次查询的一处命中')
  if (reason === 'too-large') {
    throw verbErrorText('io', failureText('preview-too-large'), '这条会话的正文超出检索上限，取不出预览')
  }
  throw verbErrorText('io', failureText('preview-unavailable'), '读不出这条会话的日志')
}

function unwrapPreviewOutcome(outcome: SearchScanOutcome): SearchPreviewWire {
  switch (outcome.kind) {
    case 'preview':
      return outcome.preview
    case 'preview-error':
      return throwPreviewFailure(outcome.reason)
    case 'hits':
    case 'skipped':
    case 'cancelled':
      return throwPreviewFailure('unreadable')
  }
}

/** 池不可用才允许同步回退，已取消或已交给线程执行的毒任务不再重跑。 */
async function runPreview(
  deps: CoreDeps,
  task: PreviewRawTask | PreviewEventsTask,
  signal?: AbortSignal,
): Promise<SearchPreviewWire> {
  if (isAborted(signal)) throwPreviewFailure('unreadable')
  let remote: SearchScanOutcome
  try {
    remote = await deps.searchScan.scan(task, signal)
  } catch (error) {
    if (error instanceof WorkerTaskFailureError || error instanceof WorkerPoolDisposedError || isAborted(signal))
      throwPreviewFailure('unreadable')
    remote = readPreview(task, signal === undefined ? undefined : () => isAborted(signal))
  }
  // worker 发出消息后，主线程收到消息前，连接仍可能断开。
  if (isAborted(signal)) throwPreviewFailure('unreadable')
  return unwrapPreviewOutcome(remote)
}

/** 回收站档的命中预览（段名 `/search-preview`）：寻址只认清册行（外部输入进不了文件系统）。 */
export async function runSearchPreview(
  deps: CoreDeps,
  request: SearchPreviewRequest,
  rows: readonly TrashEntry[],
  signal?: AbortSignal,
): Promise<SearchPreviewWire> {
  const query = normalizeQuery(request.query)
  if (query === undefined) throw routeError('bad-request', 400, '检索词不能是空白')
  const row = rows.find((candidate) => candidate.id === request.rowId)
  if (row === undefined) {
    throw verbErrorText('not-found', failureText('entry-missing'), `回收站里没有这一条：${request.rowId}`)
  }
  if (isAborted(signal)) throwPreviewFailure('unreadable')
  const groupId = rootIdOf(rows, row.id)

  // 预览与扫描同一条读路；差别只在落地：读不出 / 太大都抛成用户可见原文。
  const read = await readTrashLog(deps, row, deps.home, SEARCH_MAX_LOG_BYTES)
  if (!read.ok) {
    throw read.reason === 'too-large'
      ? verbErrorText('io', failureText('preview-too-large'), '这条会话的日志太大，取不出预览', 'too-large')
      : verbErrorText('io', failureText('preview-unavailable'), '读不出这条会话的日志', read.cause)
  }

  const task: PreviewRawTask = {
    mode: 'preview',
    raw: read.raw,
    rowId: row.id,
    groupId,
    query,
    previewIndex: request.messageIndex,
  }
  // worker 路线：解码 + 抽取 + 窗口构造都在线程里；仅基础设施不可用时落下面的同步回退，毒任务直接报 unreadable。
  return runPreview(deps, task, signal)
}

/** 归档档的命中预览（段名 `/archive-search-preview`）：只认归档集成员（与 `/archive-detail` 同一条寻址边界，ADR-0061）。 */
export async function runArchivePreview(
  deps: CoreDeps,
  request: SearchPreviewRequest,
  signal?: AbortSignal,
): Promise<SearchPreviewWire> {
  const query = normalizeQuery(request.query)
  if (query === undefined) throw routeError('bad-request', 400, '检索词不能是空白')
  if (isAborted(signal)) throwPreviewFailure('unreadable')
  let archived: boolean
  try {
    archived = await deps.host.isArchived(request.rowId)
  } catch (error) {
    throw verbErrorText(
      'io',
      failureText('operation-failed', { cause: String(error) }),
      '读归档状态失败，无法校验这条会话',
      error,
    )
  }
  if (!archived) {
    throw verbErrorText(
      'not-found',
      failureText('session-missing', { id: request.rowId }),
      `归档里没有这一条：${request.rowId}`,
    )
  }
  if (isAborted(signal)) throwPreviewFailure('unreadable')
  let read
  try {
    read = await deps.host.readSession(request.rowId)
  } catch (error) {
    throw verbErrorText(
      'io',
      failureText('preview-unavailable'),
      `读归档日志失败：${error instanceof Error ? error.message : String(error)}`,
      error,
    )
  }
  if (isAborted(signal)) throwPreviewFailure('unreadable')
  const task: PreviewEventsTask = {
    mode: 'preview',
    events: messageEventsOf(read.events),
    rowId: request.rowId,
    groupId: request.rowId,
    query,
    previewIndex: request.messageIndex,
  }
  return runPreview(deps, task, signal)
}
