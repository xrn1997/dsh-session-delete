/**
 * 面板读的行投影与确认测量：`/list` 行、`/archive-list` 行、`/row-titles` 窗口补读、`/release-preview`
 * 确认框现测，以及两档共用的工作区顺序表。这一层只装配读模型，不写清册、不量盘（除确认预览的显式测量）。
 */
import type { CoreDeps } from '../deps.js'
import type { HostIdentityPort } from '../adapters/ports/host-port.js'
import { routeError } from '../errors.js'
import { isWorkspaceMissing } from '../services/verbs/restore-session.js'
import { measureGroups, planGroups } from '../services/verbs/permanent-removal.js'
import { entryWire, type TrashEntry } from '../services/trash/entry.js'
import { visibleGroups } from '../services/trash/groups.js'
import {
  cachedRowToFact,
  coldFillProjectionRows,
  projectSessionRows,
  sizeTotals,
  type SessionRowFact,
} from '../services/trash/session-rows.js'
import { BODY_SCHEMAS } from '../../shared/routes.js'
import type { z } from 'zod'
import {
  ROW_TITLES_MAX_IDS,
  type ArchiveListWire,
  type ArchiveRowWire,
  type ReleasePreviewWire,
  type RowTitlesWire,
  type TrashRowWire,
} from '../../shared/wire.js'

/* ---------------- GET /list 行投影 ---------------- */
/** 行投影的只读数容器：`groupBytes` 必填；其余缺席 = 这次没算，不是 0。 */
type TrashRowReadouts = { readonly groupBytes: number } & Partial<
  Pick<TrashRowWire, 'subagentCount' | 'strandedSubagents' | 'workspaceMissing' | 'projectRank'>
>

/** 清册行 → 线上行：清册字段走 `entryWire`（多一个必填字段会编译错），这里只补 `/list` 只读数。 */
export function toWire(row: TrashEntry, readouts: TrashRowReadouts): TrashRowWire {
  return {
    ...entryWire(row),
    // 组合计由只读计划按清册快照算好递进来；这里只搬运，不碰盘。
    groupBytes: readouts.groupBytes,
    // 只读数逐格显式列出（不 `...readouts`）：缺席 = 这次没算，不是 0，也不许被一个宽 spread 带进来。
    ...(readouts.subagentCount === undefined ? {} : { subagentCount: readouts.subagentCount }),
    ...(readouts.strandedSubagents === undefined ? {} : { strandedSubagents: readouts.strandedSubagents }),
    ...(readouts.workspaceMissing === undefined ? {} : { workspaceMissing: readouts.workspaceMissing }),
    ...(readouts.projectRank === undefined ? {} : { projectRank: readouts.projectRank }),
  }
}

/** 装配成「一行 = 一组」：孩子折进父行，父行不在时孩子自己占一行（否则看不见也清不掉）。
 *  派生值只加在这次回信上、不落清册；取数失败照抛。字节与计数只由 `planGroups` 一处算。 */
export async function assembleTrashRows(deps: CoreDeps, rows: readonly TrashEntry[]): Promise<TrashRowWire[]> {
  // 「折进谁」与「谁露面」由 `trash/groups.ts` 算出（ADR-0001）：**接得住孩子的只有根行**。
  const groups = visibleGroups(rows)
  // 三个取数面可并行：`planGroups` 只算计数与快照合计、`isWorkspaceMissing` 按**工作区**去重后只读、顺序位表一次读；
  // 同一工作区的多组行问一次就够（工作区缺失是工作区的属性，不是行的）。按工作区键控，不靠下标。
  const workspaces = new Map(groups.map(({ root }) => [root.workspaceId, root]))
  const [planned, missingByWorkspace, ranks] = await Promise.all([
    planGroups(deps, rows, groups),
    Promise.all(
      Array.from(
        workspaces,
        async ([workspaceId, row]) => [workspaceId, await isWorkspaceMissing(deps.host, row)] as const,
      ),
    ),
    projectRankTableOf(deps.host),
  ])
  const gone = new Map(missingByWorkspace)

  return planned.map(({ root, groupBytes, subagentCount, strandedCount }) => {
    // 项目不在账本里 ⇒ 没有序位，这一格不落键（不是 0）。
    const projectRank = ranks.get(root.projectDir)
    return toWire(root, {
      groupBytes,
      ...(projectRank === undefined ? {} : { projectRank }),
      ...(subagentCount === 0 ? {} : { subagentCount }),
      ...(strandedCount === 0 ? {} : { strandedSubagents: strandedCount }),
      ...(gone.get(root.workspaceId) === true ? { workspaceMissing: true } : {}),
    })
  })
}

/* ---------------- GET /archive-list 行投影 ---------------- */
export async function assembleArchiveRows(deps: CoreDeps): Promise<ArchiveListWire> {
  const archived = await deps.host.archivedSessionIds()
  const [cached, ranks] = await Promise.all([
    deps.host.cachedSessionRows(archived, { sizeFailure: 'throw' }),
    projectRankTableOf(deps.host),
  ])
  if (cached.status === 'corpus-missing') return { available: false }

  let identities: readonly {
    readonly sessionId: string
    readonly projectDir: string
    readonly subagent: boolean
    readonly cold?: true
  }[]
  let facts: readonly SessionRowFact[]
  if (cached.status === 'ready') {
    identities = cached.rows
    facts = cached.rows.map(cachedRowToFact)
  } else {
    const corpus = await deps.host.listSessions()
    if (!corpus.available) return { available: false }
    const archivedSet = new Set(archived)
    const matched = corpus.value.filter((row) => archivedSet.has(row.sessionId))
    identities = matched
    // 创建时间是可选事实：缺席或非正数就不进目标，不拿 0 冒充「1970 年创建」。
    facts = await projectSessionRows(
      deps,
      matched.map((identity) => ({
        sessionId: identity.sessionId,
        ...(identity.createdAt === undefined || identity.createdAt <= 0 ? {} : { createdAt: identity.createdAt }),
        wantsLabel: identity.subagent,
      })),
      { sizeFailure: 'throw' },
    )
  }

  const { totalBytes, missingSizeCount } = sizeTotals(facts)

  // 输出与 `identities` 同序同长；判空写出来只为让类型面说真话，不是第二种行为分支。
  const rows: ArchiveRowWire[] = facts.flatMap((fact, index): ArchiveRowWire[] => {
    const identity = identities[index]
    if (identity === undefined) return []
    const projectRank = ranks.get(identity.projectDir)
    return [
      {
        sessionId: identity.sessionId,
        projectDir: identity.projectDir,
        title: fact.title,
        // 空串在 `projectSessionRows` 里就不落键了，这里只管「要不要落」。
        ...(fact.label === undefined ? {} : { label: fact.label }),
        ...(fact.updatedAt === undefined ? {} : { updatedAt: fact.updatedAt }),
        ...(fact.updatedAtSource === undefined ? {} : { updatedAtSource: fact.updatedAtSource }),
        ...(fact.sizeBytes === undefined ? {} : { sizeBytes: fact.sizeBytes }),
        ...(projectRank === undefined ? {} : { projectRank }),
        ...(identity.cold === undefined ? {} : { cold: true }),
        subagent: identity.subagent,
      },
    ]
  })
  return { available: true, rows, totalBytes, missingSizeCount }
}

/* ---------------- 工作区顺序表（两档共用） ---------------- */
export async function projectRankTableOf(
  host: Pick<HostIdentityPort, 'projectOrder'>,
): Promise<ReadonlyMap<string, number>> {
  const order = await host.projectOrder()
  const ranks = new Map<string, number>()
  order.forEach((projectDir, index) => {
    // 编码有损，理论可撞：撞了取靠前那个位置，顺序必须仍然是确定的。
    if (!ranks.has(projectDir)) ranks.set(projectDir, index)
  })
  return ranks
}

/* ---------------- POST /row-titles 窗口补读 ---------------- */
/** 请求面：去重去空保序；空集与超上限都回 400（请求本身不对，不静默截断）。 */
export function rowTitlesBodyOf(fields: z.infer<typeof BODY_SCHEMAS.rowTitles>): readonly string[] {
  const ids = [...new Set(fields.ids.map((id) => id.trim()).filter((id) => id !== ''))]
  if (ids.length === 0) throw routeError('bad-request', 400, 'row-titles 需要至少一个会话 id')
  if (ids.length > ROW_TITLES_MAX_IDS) {
    throw routeError('bad-request', 400, `row-titles 一次最多 ${ROW_TITLES_MAX_IDS} 个会话 id`)
  }
  return ids
}

/** 一次窗口补读：只为这几行付钱；失败行与「空标题且无 label」的行都不进 `rows`。 */
export async function readRowTitles(deps: CoreDeps, ids: readonly string[]): Promise<RowTitlesWire> {
  const batch = await coldFillProjectionRows(deps, ids)
  if (batch.unavailable) return { available: false }
  const rows = [...batch.values].flatMap(([sessionId, fact]) =>
    fact.title === '' && fact.label === undefined
      ? []
      : [{ sessionId, title: fact.title, ...(fact.label === undefined ? {} : { label: fact.label }) }],
  )
  return { available: true, rows }
}

/* ---------------- POST /release-preview 确认测量 ---------------- */
export async function loadReleasePreview(
  deps: CoreDeps,
  rows: readonly TrashEntry[],
  ids: readonly string[],
  signal?: AbortSignal,
): Promise<ReleasePreviewWire> {
  if (signal?.aborted) return { groups: [] }
  const groups = visibleGroups(rows)
  const measured = await measureGroups(deps, rows, groups, ids)
  return { groups: measured.map((group) => ({ id: group.root.id, bytes: group.releaseBytes })) }
}
