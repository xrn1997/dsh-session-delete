/** `GET /list` 那一行的装配：清册行 → 线上行，外加组视图只读数；折进判据住 `trash/groups.ts`（ADR-0001）。 */
import type { CoreDeps } from '../deps.js'
import { isWorkspaceMissing } from '../verbs/restore-session.js'
import { planVisibleTrash } from '../verbs/permanent-removal.js'
import { entryWire, type TrashEntry } from '../trash/entry.js'
import { visibleGroups } from '../trash/groups.js'
import type { TrashRowWire } from '../shared/wire.js'
import { projectRankTableOf } from './project-ranks.js'

/** 行投影的只读数容器：`releaseBytes` 必填；其余缺席 = 这次没算，不是 0。 */
type TrashRowReadouts = { readonly releaseBytes: number } & Partial<
  Pick<TrashRowWire, 'subagentCount' | 'subagentBytes' | 'strandedSubagents' | 'strandedBytes' | 'workspaceMissing' | 'projectRank'>
>
/** 清册行 → 线上行：清册字段走 `entryWire`（多一个必填字段会编译错），这里只补 `/list` 只读数。 */
export function toWire(row: TrashEntry, readouts: TrashRowReadouts): TrashRowWire {
  return {
    ...entryWire(row),
    // 释放字节由只读计划量好递进来（与 purge 同口径），这里只搬运。
    releaseBytes: readouts.releaseBytes,
    // 只读数逐格显式列出（不 `...readouts`）：缺席 = 这次没算，不是 0，也不许被一个宽 spread 带进来。
    ...(readouts.subagentCount === undefined ? {} : { subagentCount: readouts.subagentCount }),
    ...(readouts.subagentBytes === undefined ? {} : { subagentBytes: readouts.subagentBytes }),
    ...(readouts.strandedSubagents === undefined ? {} : { strandedSubagents: readouts.strandedSubagents }),
    ...(readouts.strandedBytes === undefined ? {} : { strandedBytes: readouts.strandedBytes }),
    ...(readouts.workspaceMissing === undefined ? {} : { workspaceMissing: readouts.workspaceMissing }),
    ...(readouts.projectRank === undefined ? {} : { projectRank: readouts.projectRank }),
  }
}

/** 装配成「一行 = 一组」：孩子折进父行，父行不在时孩子自己占一行（否则看不见也清不掉）。
 *  派生值只加在这次回信上、不落清册；取数失败照抛。
 *  组释放量与盘上剩余只由 `planVisibleTrash` 一处算，不碰 `isLive`。 */
export async function assembleTrashRows(deps: CoreDeps, rows: readonly TrashEntry[]): Promise<TrashRowWire[]> {
  // 「折进谁」与「谁露面」由 `trash/groups.ts` 算出（ADR-0001）：**接得住孩子的只有根行**。
  const groups = visibleGroups(rows)
  // 三个取数面可并行：`planVisibleTrash` 量盘、`isWorkspaceMissing` 按**工作区**去重后只读、顺序位表一次读；
  // 同一工作区的多组行问一次就够（工作区缺失是工作区的属性，不是行的）。按工作区键控，不靠下标。
  const workspaces = new Map(groups.map(({ root }) => [root.workspaceId, root]))
  const [planned, missingByWorkspace, ranks] = await Promise.all([
    planVisibleTrash(deps, rows, groups),
    Promise.all(Array.from(workspaces, async ([workspaceId, row]) => [
      workspaceId,
      await isWorkspaceMissing(deps.host, row),
    ] as const)),
    projectRankTableOf(deps.host),
  ])
  const gone = new Map(missingByWorkspace)

  return planned.map(({ root, kids, releaseBytes, subagentBytes, strandedCount, strandedBytes }) => {
    // 项目不在账本里 ⇒ 没有序位，这一格不落键（不是 0）。
    const projectRank = ranks.get(root.projectDir)
    return toWire(root, {
      releaseBytes,
      ...(projectRank === undefined ? {} : { projectRank }),
      ...(kids.length === 0 ? {} : { subagentCount: kids.length, subagentBytes }),
      ...(strandedCount === 0 ? {} : { strandedSubagents: strandedCount, strandedBytes }),
      ...(gone.get(root.workspaceId) === true ? { workspaceMissing: true } : {}),
    })
  })
}
