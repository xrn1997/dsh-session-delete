/**
 * 客户端用例共用的行夹具：同一份「最安静的行」被多个面板用例各写一遍时，字段一漂就有一边悄悄过期。
 * 只收跨文件逐字相同的夹具；单个文件自己的语义夹具仍留在文件里。
 */
import { createHash } from 'node:crypto'
import type { ArchiveRowWire, OrphanReportWire } from '../../../src/shared/wire.js'
import type { TrashEntryLike } from '../../../src/client/api/remote.js'

export { archiveDetailOf, trashDetailOf } from '../../support/memory-remote.js'

const revisionOf = (id: string) => createHash('sha256').update(id).digest('base64url')
export const undoRevisionOf = (id: string) => revisionOf('undo:' + id)
export const undoGuard = (...ids: string[]) => ({ undoRevisions: ids.map(undoRevisionOf) })

export const EMPTY_ORPHANS: OrphanReportWire = {
  roots: [],
  purgeRevisions: [],
  totalSessions: 0,
  totalBytes: 0,
  missingParents: 0,
  groups: [],
}

/** 同一项目、同一个失踪父下的两条记录。 */
export function orphanReport(roots: readonly string[] = ['session-root'], bytes = 2048): OrphanReportWire {
  return {
    roots,
    purgeRevisions: roots.map(revisionOf),
    totalSessions: 2,
    totalBytes: bytes,
    missingParents: 1,
    groups: [{ projectDir: '--p--', sessions: 2, bytes }],
  }
}

/** 归档清单的一行：默认无标题、无子代理；用例按字段覆盖。 */
export const archiveRow = (sessionId: string, over: Partial<ArchiveRowWire> = {}): ArchiveRowWire => ({
  sessionId,
  projectDir: '--p--',
  title: '',
  subagent: false,
  ...over,
})

/** 回收站清单的一行：默认是「a / 一个会话」；标题等按字段覆盖。 */
export const trashRow = (over: Partial<TrashEntryLike & { purgeRevision: string }> = {}) => ({
  id: 'a',
  sessionId: 'session-a',
  projectDir: '--p--',
  workspaceId: 'ws',
  wasArchived: false,
  deletedAt: 1,
  sizeBytes: 10,
  groupBytes: 10,
  purgeRevision: revisionOf(over.id ?? 'a'),
  title: 'A',
  ...over,
})
