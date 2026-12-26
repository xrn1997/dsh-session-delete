import type { CoreDeps } from '../../deps.js'
import type { BatchSessionSnapshot, SubagentMember } from '../../adapters/ports/host-port.js'
import { mapLimit } from '../domain/map-limit.js'
import { sessionDirForId } from '../trash/entry.js'
import { preferredNameOf } from '../../../shared/display-name.js'
import {
  bareSessionId,
  dependentChainOf,
  dependentParentMap,
  ownedBaresOf,
  type OwnershipNode,
} from '../domain/closure.js'
import { failureText, verbErrorText } from '../../errors.js'
import type { FilterMoveGuard } from '../../../shared/routes.js'

export interface FilterMoveChecks {
  admit(id: string): void
  recheck(id: string, workspaceId: string | undefined, projectDir: string, stamp: string): Promise<void>
}

export function filterChanged(id: string) {
  return verbErrorText('io', failureText('filter-changed'), `移入范围或工作区归属已变更，请重新预览：${id}`)
}

/** 维护预览是用户确认的上界。先按批初有效归属整组核对，再在测量后按当前有效归属复核；先前块带走的成员允许缺席。 */
export function confirmedMove(
  ids: readonly string[],
  guard: FilterMoveGuard,
  workspaceIds: readonly string[],
  ownership: readonly OwnershipNode[] | undefined,
  host: Pick<CoreDeps['host'], 'workspaceOf' | 'hasWorkspaceSession'>,
): FilterMoveChecks {
  const allowed = new Set([...ids, ...guard.extraIds].map(bareSessionId))
  const confirmedOwned = new Set(guard.ownedIds.map(bareSessionId))
  const initialOwned = ownership === undefined ? undefined : ownedBaresOf(workspaceIds, ownership)
  const parentByBare = dependentParentMap(ownership ?? [])
  return {
    admit(id) {
      const bare = bareSessionId(id)
      if (!initialOwned || !allowed.has(bare) || (initialOwned.has(bare) && !confirmedOwned.has(bare))) {
        throw filterChanged(id)
      }
    },
    async recheck(id, workspaceId) {
      if (!confirmedOwned.has(bareSessionId(id))) {
        // 预览时未归属：只查自己及依赖祖先的两代写法，避免逐成员展开全量工作区账本。
        const candidates = new Set<string>()
        for (const bare of dependentChainOf(parentByBare, id)) {
          candidates.add(bare)
          candidates.add(`session-${bare}`)
        }
        if (workspaceId !== undefined || host.hasWorkspaceSession(candidates)) throw filterChanged(id)
      } else if ((await host.workspaceOf(id)) !== workspaceId) {
        throw verbErrorText('io', failureText('workspace-changed', { id }), `会话工作区已变更：${id}`)
      }
    },
  }
}

/** 批级一次实况读的产物：预测搬走组（预裁决表吃）+ 语料闭包（波次 1 的组判据吃）+ 复用给单条删除的子会话表。 */
interface SessionGroupScan {
  readonly moved: ReadonlyMap<string, readonly string[]>
  readonly raw: ReadonlyMap<string, readonly string[]>
  readonly kidsByParent?: ReadonlyMap<string, readonly SubagentMember[]>
}

/** 入队后已核对的移入范围：跳过二次语料快照与重复标题读，同时显式区分「已核对为缺失的根」与「未预取」。 */
export interface VerifiedDeleteScope {
  readonly members: Readonly<Record<string, readonly SubagentMember[]>>
  readonly projects: ReadonlyMap<string, string | undefined>
  readonly titles: ReadonlyMap<string, string>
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
    if (Object.hasOwn(members, id)) kidsByParent.set(id, kids)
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
export async function prepareDeleteGroups(
  deps: CoreDeps,
  wanted: readonly string[],
  needsOwnership = false,
  verifiedScope?: VerifiedDeleteScope,
) {
  // 入队后已核对成员范围（Agent 移入）：直接基于这份成员表做盘上在场探测，不再触发二次语料快照。
  if (verifiedScope !== undefined && !needsOwnership) {
    return {
      scan: await scanGroupsWith(deps, wanted, verifiedScope.members),
      prefetchedRows: undefined,
      ownership: undefined,
    }
  }
  // 多条或带维护守卫：批级一次语料快照同时给预裁决闭包、行预取与归属父链；
  // 普通单条不付批级快照，仍只问一次 `subagentMembersOf`。
  let scan: SessionGroupScan
  let prefetchedRows: ReadonlyMap<string, { readonly projectDir: string; readonly title: string }> | undefined
  let ownership: readonly OwnershipNode[] | undefined
  if (wanted.length > 1 || needsOwnership) {
    let snapshot: BatchSessionSnapshot | undefined
    let corpusMissing = false
    try {
      const read = await deps.host.batchSessionSnapshot(wanted)
      if (read.status === 'ready') snapshot = read.snapshot
      else if (read.status === 'corpus-missing') corpusMissing = true
    } catch {
      // 批级快照读不出只退回逐类读取，不阻断批量移入回收站。
    }
    if (snapshot === undefined) {
      scan = await scanSessionGroups(deps, wanted)
    } else {
      scan = await scanGroupsWith(deps, wanted, snapshot.members)
      ownership = snapshot.ownership
      prefetchedRows = new Map(
        [...snapshot.rows].map(([id, row]) => [id, { projectDir: row.projectDir, title: preferredNameOf(row) }]),
      )
    }
    if (needsOwnership && ownership === undefined && !corpusMissing) {
      try {
        const corpus = await deps.host.listSessions()
        if (corpus.available) ownership = corpus.value
      } catch {
        // 归属语料读不出时保持 undefined，由 confirmedMove 按 fail-closed 拒绝。
      }
    }
  } else {
    scan = await scanSessionGroups(deps, wanted)
  }
  return { scan, prefetchedRows, ownership }
}
