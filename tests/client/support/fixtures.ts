/**
 * 客户端用例共用的行夹具：同一份「最安静的行」被多个面板用例各写一遍时，字段一漂就有一边悄悄过期。
 * 只收跨文件逐字相同的夹具；单个文件自己的语义夹具仍留在文件里。
 */
import type { ArchiveRowWire } from '../../../src/shared/wire.js'
import type { TrashEntryLike } from '../../../src/client/api/remote.js'

/** 归档清单的一行：默认无标题、无子代理；用例按字段覆盖。 */
export const archiveRow = (sessionId: string, over: Partial<ArchiveRowWire> = {}): ArchiveRowWire => ({
  sessionId,
  projectDir: '--p--',
  title: '',
  subagent: false,
  ...over,
})

/** 回收站清单的一行：默认是「a / 一个会话」；标题等按字段覆盖。 */
export const trashRow = (over: Partial<TrashEntryLike> = {}): TrashEntryLike => ({
  id: 'a',
  sessionId: 'session-a',
  projectDir: '--p--',
  workspaceId: 'ws',
  wasArchived: false,
  deletedAt: 1,
  sizeBytes: 10,
  groupBytes: 10,
  title: 'A',
  ...over,
})
