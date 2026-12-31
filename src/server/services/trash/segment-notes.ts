/** DS-Bot 的交接摘要独立于会话目录。只投影计数和确认版本，文件身份只在服务端保留。 */
import { createHash } from 'node:crypto'
import { TRASH_DIR_NAME, type IntegrationSourceWire, type SegmentNotesWire } from '../../../shared/wire.js'
import { readSegmentNotes, type SegmentNote } from '../../adapters/integrations/index.js'
import { bareSessionId } from '../domain/closure.js'
import { sessionIdCandidatesOfTrashDirName } from './entry.js'
import { HOST_ENTRY_LIMIT, SafeSnapshot } from '../../adapters/ports/safe-snapshot.js'
import { hostSessionFolders } from './external-sessions.js'
import type { Source } from './integration-groups.js'

export interface NotePlan {
  preview: SegmentNotesWire
  members: string[]
  files: SegmentNote[]
  verifyLocal: () => Promise<void>
}

// 宿主清册可能尚未收录刚恢复的目录，也可能跳过了损坏的日志。连目录都不在才允许清理摘要。
// 外层会话目录或任意项目下有增删时，后续写入必须重新确认。
async function localSessions(home: string, signal?: AbortSignal) {
  const files = new SafeSnapshot(signal)
  const present = await hostSessionFolders(home, files)
  const trash = await files.root(home, TRASH_DIR_NAME)
  if (trash) {
    for await (const entry of files.children(trash, HOST_ENTRY_LIMIT)) {
      if (entry.name.startsWith('.')) continue
      for (const id of sessionIdCandidatesOfTrashDirName(entry.name)) present.add(bareSessionId(id).toLowerCase())
    }
  }
  await files.verify()
  return { present, verifyLocal: () => files.verify() }
}

export async function segmentNotePlans(
  home: string,
  sources: readonly Source[],
  rows: readonly IntegrationSourceWire[],
  stamp: string,
  signal?: AbortSignal,
) {
  const plans = new Map<string, NotePlan>()
  const bot = sources.find((s) => s.provider === 'ds-bot' && s.status === 'ok')
  if (!bot) return plans
  const segments = new Map<string, string[]>()
  for (const group of bot.groups)
    if (group.conversation && !group.hidden && group.segmentIds) segments.set(group.id, group.segmentIds)
  const notes = await readSegmentNotes(home, [...segments.values()].flat(), signal)
  if (!notes.size) return plans
  const source = rows.find((s) => s.id === bot.id)
  if (!source) return plans
  let local: Awaited<ReturnType<typeof localSessions>> | undefined
  for (const group of source.groups) {
    const ids = segments.get(group.id)
    if (!ids) continue
    // thread 保留索引原始段序；行上的 sessionId 可能已替换为宿主实际使用的另一代拼写。
    const files: SegmentNote[] = []
    for (const [i, id] of ids.entries()) {
      const note = notes.get(id)
      const member = group.members[i]
      if (note && member) {
        member.hasSegmentNote = true
        files.push(note)
      }
    }
    if (
      !files.length ||
      source.installation !== 'uninstalled' ||
      group.blocked !== 'empty' ||
      group.members.some((row) => row.location !== 'missing') ||
      ids.some((id) => notes.get(id) === null)
    )
      continue
    if (!local) {
      try {
        local = await localSessions(home, signal)
      } catch {
        signal?.throwIfAborted()
        return plans
      }
    }
    const members = group.members.map((row) => row.sessionId)
    const { present, verifyLocal } = local
    if (members.some((id) => present.has(bareSessionId(id).toLowerCase()))) continue
    const revision = createHash('sha256')
      .update(JSON.stringify([stamp, group.id, members, files.map((file) => [file.id, file.stamp])]))
      .digest('hex')
    const preview = {
      groupId: group.id,
      label: group.label,
      revision,
      count: files.length,
      bytes: files.reduce((sum, file) => sum + file.size, 0),
    }
    group.segmentNotes = preview
    plans.set(group.id, { preview, members, files, verifyLocal })
  }
  return plans
}
