/**
 * 维护卡的「补暖投影缓存」（`POST /projection-warm`）：全量语料按序扫 `cold` 行，分块交给补暖引擎，
 * **单请求自带工作预算**（到点停在块边界、带不透明游标返回），续跑由客户端拿游标再发——不挂后台任务。
 *
 * 三条承重口径：
 * - **游标里带「取这份列表时的行数」**：语料顺序不保证稳定，行数对不上就从头来；重复检查暖行是零 I/O，
 *   顺序漂移最坏只是让个别冷行留到下一次。
 * - **暖行不付钱**：只把 `cold` 行喂引擎（`cold` 缺席 = 暖行或探针读错，不是「旧宿主」）。
 * - **`filled` = 折出并把写回交给宿主**（写回 fail-soft，不保证已落盘）；`failed` = 打不开 / 折不出。
 */
import type { CoreDeps } from '../../deps.js'
import { isColdRow, type ProjectionWarmWire } from '../../../shared/wire.js'
import { coldFillProjectionRows } from '../trash/session-rows.js'

/** 单请求的工作预算：留出慢档余量（客户端慢档 120s），也让到达序链的单次占用有上界。 */
export const PROJECTION_WARM_BUDGET_MS = 10_000
/** 一块多少行：块越大单次占用越久，而预算只在**块之间**看——一块就是链占用的硬上界。
 *  台架约 6.5ms/条，200 条 ≈ 1.3s，慢盘留一个数量级余量；块再大就把「慢档余量」赌在单行耗时上。 */
export const PROJECTION_WARM_CHUNK = 200

/** 游标形状只住这里：`<offset>:<取列表时的行数>`。坏串与负数一律当「从头开始」。 */
const CURSOR_RE = /^(\d+):(\d+)$/

export function decodeWarmCursor(cursor: string | undefined): {
  readonly offset: number
  readonly count: number | null
} {
  if (cursor === undefined) return { offset: 0, count: null }
  const m = CURSOR_RE.exec(cursor)
  if (m === null) return { offset: 0, count: null }
  const offset = Number(m[1])
  const count = Number(m[2])
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(count)) return { offset: 0, count: null }
  return { offset, count }
}

export async function runProjectionWarm(
  deps: CoreDeps,
  cursor: string | undefined,
  now: () => number,
): Promise<ProjectionWarmWire> {
  const read = await deps.host.cachedSessionRows(undefined, { sizeFailure: 'absent' })
  // 两种不可用给的活不一样：`cache-missing` = 宿主没有投影缓存服务（也就没有 `coldSnapshot`），重试永远不会好，
  // 属 `unsupported`；`corpus-missing` = 语料读面当前不可用，重试才有意义，属 `unreadable`。
  if (read.status === 'cache-missing') return { available: false, reason: 'unsupported' }
  if (read.status === 'corpus-missing') return { available: false, reason: 'unreadable' }
  const rows = read.rows
  const decoded = decodeWarmCursor(cursor)
  const start = decoded.count === rows.length && decoded.offset <= rows.length ? decoded.offset : 0
  let offset = start
  const startedAt = now()
  let filled = 0
  let failed = 0
  while (offset < rows.length) {
    // 第一块必跑（否则预算被时钟抢在前面就永远不前进）；之后的块看预算。
    if (offset > start && now() - startedAt >= PROJECTION_WARM_BUDGET_MS) break
    const slice = rows.slice(offset, offset + PROJECTION_WARM_CHUNK)
    const coldIds = slice.filter(isColdRow).map((row) => row.sessionId)
    if (coldIds.length > 0) {
      const batch = await coldFillProjectionRows(deps, coldIds)
      if (batch.unavailable) return { available: false, reason: 'unsupported' }
      filled += batch.values.size
      failed += batch.failedIds.length
    }
    offset += slice.length
  }
  return {
    available: true,
    filled,
    failed,
    ...(offset < rows.length ? { nextCursor: `${offset}:${rows.length}` } : {}),
  }
}
