import type { CoreDeps } from '../../deps.js'
import type { BatchSessionSnapshot, SubagentMember } from '../../adapters/ports/host-port.js'
import { mapLimit } from '../domain/map-limit.js'
import { sessionDirForId } from '../trash/entry.js'
import { preferredNameOf } from '../../../shared/display-name.js'
import { bareSessionId } from '../domain/closure.js'
import { failureText, verbErrorText } from '../../errors.js'
import type { FilterMoveGuard } from '../../../shared/routes.js'

/** 维护预览是用户确认的上界。先整组核对，再按搬移时真实归属复核；先前块带走的成员允许缺席。 */
export function confirmedMove(ids: readonly string[], guard: FilterMoveGuard, workspaceIds: readonly string[]) {
  const allowed = new Set([...ids, ...guard.extraIds].map(bareSessionId))
  const confirmedOwned = new Set(guard.ownedIds.map(bareSessionId))
  const owned = new Set(workspaceIds)
  return (id: string, inWorkspace = owned.has(id)) => {
    const bare = bareSessionId(id)
    if (!allowed.has(bare) || (inWorkspace && !confirmedOwned.has(bare))) {
      throw verbErrorText('io', failureText('filter-changed'), `移入范围或工作区归属已变更，请重新预览：${id}`)
    }
  }
}

/** 批级一次实况读的产物：预测搬走组（预裁决表吃）+ 语料闭包（波次 1 的组判据吃）+ 复用给单条删除的子会话表。 */
interface SessionGroupScan {
  readonly moved: ReadonlyMap<string, readonly string[]>
  readonly raw: ReadonlyMap<string, readonly string[]>
  readonly kidsByParent?: ReadonlyMap<string, readonly SubagentMember[]>
}

/** 批级实况读缺席（语料看不见 / 真读失败）时的组判据：人人同一个键 ⇒ 整批退成一条组（串行）。 */
export const SERIAL_CHAIN_KEY = '批级实况读缺席'

/** 盘上在场探测的有界并发（仿 `VISIBLE_MEASURE_CONCURRENCY` 的口径：批量口一次可能上千个 kid，
 *  同样走有界预算），预读不无界放飞。 */
const PRESENCE_PROBE_CONCURRENCY = 8

/**
 * 已读到的后代表 → 盘上在场预测组：预测「这条跑起来会一起搬走谁」。
 * `moved` = 自己 + 盘上在场的孩子（会被一起搬走的成员）；`raw` = 去重前的语料闭包（**含盘上缺席的孩子**）
 * ——执行期才出现的子目录也在同一组里，同组必须串行，双搬红线不许赌预测对。
 * **写入时预判只管调度**：成员枚举以批级语料读那一刻为准（ADR-0083），批读之后新出现的子会话留给 `GET /orphans`；
 * 第二波按 `movedSessionIds` 裁决。探测本身出错按「在场」收（宁可多算进预测组，
 * 第二波按实况裁决兜底）；全批一趟有界并发（`PRESENCE_PROBE_CONCURRENCY`），结果按 index 落位（`mapLimit`）。
 */
export async function scanGroupsWith(
  deps: CoreDeps,
  wanted: readonly string[],
  members: BatchSessionSnapshot['members'],
): Promise<SessionGroupScan> {
  const kidsOf = (id: string) => members[id] ?? []
  const moved = new Map<string, string[]>()
  const raw = new Map<string, readonly string[]>()
  const kidsByParent = new Map<string, readonly SubagentMember[]>()
  for (const id of wanted) {
    const kids = kidsOf(id)
    kidsByParent.set(id, kids)
    raw.set(id, [id, ...kids.map((kid) => kid.sessionId)])
    moved.set(id, [id])
  }
  const probes = await mapLimit(
    wanted.flatMap((id) => kidsOf(id).map((kid) => ({ id, kid }))),
    PRESENCE_PROBE_CONCURRENCY,
    async ({ id, kid }) => {
      try {
        return {
          id,
          sessionId: kid.sessionId,
          present: await deps.fs.exists(sessionDirForId(kid.projectDir, kid.sessionId, deps.home)),
        }
      } catch {
        return { id, sessionId: kid.sessionId, present: true }
      }
    },
  )
  for (const probe of probes) {
    if (probe.present) moved.get(probe.id)?.push(probe.sessionId)
  }
  return { moved, raw, kidsByParent }
}

/**
 * 批开始**一次** `subagentMembersOf`（它本来就是批量口）+ 盘上在场预测组。语料缺席 / 真读失败不整批炸
 * （逐条失败不传染），也不拿不成立的预测排并发：退回**人人同组的串行批**——预测没了，串行兜住不双搬，
 * 语义与单条依次执行一格不动；读失败照旧由各自动词在自己那条里再问一遍、折进自己的信封。
 */
async function scanSessionGroups(deps: CoreDeps, wanted: readonly string[]): Promise<SessionGroupScan> {
  const serial = (): SessionGroupScan => ({
    moved: new Map(wanted.map((id) => [id, [id] as readonly string[]])),
    raw: new Map(wanted.map((id) => [id, [SERIAL_CHAIN_KEY] as readonly string[]])),
  })
  let read: Awaited<ReturnType<CoreDeps['host']['subagentMembersOf']>>
  try {
    read = await deps.host.subagentMembersOf(wanted)
  } catch {
    return serial()
  }
  // 语料看不见：动词也只会删父（写侧只许降级），预测同样只认自己；实况可能与预测不符 ⇒ 串行兜底。
  if (!read.available) return serial()
  return await scanGroupsWith(deps, wanted, read.value)
}

/** 预览和执行共用同一套后代闭包与盘上在场判据。执行另在移动前复核活体和目录。 */
export async function prepareDeleteGroups(deps: CoreDeps, wanted: readonly string[]) {
  // 多条：批级一次语料快照同时给预裁决闭包与行预取（不再先扫 `subagentMembersOf` 再扫缓存投影）；
  // 单条不付批级快照，仍只问一次 `subagentMembersOf`。
  let scan: SessionGroupScan
  let prefetchedRows: ReadonlyMap<string, { readonly projectDir: string; readonly title: string }> | undefined
  if (wanted.length > 1) {
    let snapshot: BatchSessionSnapshot | undefined
    try {
      const read = await deps.host.batchSessionSnapshot(wanted)
      if (read.status === 'ready') snapshot = read.snapshot
    } catch {
      // 批级快照读不出只退回逐类读取，不阻断批量移入回收站。
    }
    if (snapshot === undefined) {
      scan = await scanSessionGroups(deps, wanted)
    } else {
      scan = await scanGroupsWith(deps, wanted, snapshot.members)
      prefetchedRows = new Map(
        [...snapshot.rows].map(([id, row]) => [id, { projectDir: row.projectDir, title: preferredNameOf(row) }]),
      )
    }
  } else {
    scan = await scanSessionGroups(deps, wanted)
  }
  return { scan, prefetchedRows }
}
