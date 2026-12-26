import { z } from 'zod'
import { bareSessionId } from '../../services/domain/closure.js'
import { type IntegrationGroup, type IntegrationMember, key, opaqueId, sessionId } from './model.js'

// https://github.com/hkkz9522/dsh-session-manager/blob/86090f6cceeaac4a57b5d366500c7156940b8b94/lib/annotation-store.js#L80-L90
const annotationState = z.object({
  version: z.literal(1),
  sessions: z.record(
    sessionId,
    z.strictObject({
      revision: z.int().positive(),
      updatedAt: z.number(),
      favorite: z.boolean(),
      reviewLater: z.boolean(),
      priority: z.int().min(1).max(5).nullable(),
      tags: z.array(z.string().max(32)).max(20),
      note: z.string().max(2000),
    }),
  ),
})

export function annotations(value: unknown): IntegrationGroup[] {
  const { sessions } = annotationState.parse(value)
  const groups: IntegrationGroup[] = []
  const favorites: IntegrationMember[] = []
  const later: IntegrationMember[] = []
  const other: IntegrationMember[] = []
  for (const [sessionId, item] of Object.entries(sessions)) {
    const member: IntegrationMember = { sessionId, role: 'annotation' }
    if (item.favorite) favorites.push(member)
    if (item.reviewLater) later.push(member)
    if (!item.favorite && !item.reviewLater && (item.note || item.tags.length || item.priority !== null))
      other.push(member)
  }
  if (favorites.length) groups.push({ id: 'favorites', label: 'Favorites', members: favorites })
  if (later.length) groups.push({ id: 'later', label: 'Review later', members: later })
  if (other.length) groups.push({ id: 'other', label: 'Annotations', members: other })
  return groups
}

// https://github.com/hkkz9522/dsh-session-manager/blob/5dcc682016802084a3701d19be1e1e6f07a1dd80/lib/workspace-archive-store.js#L19-L53
// 解除归档后仍可能保留会话和待处理项。按工作区标注，宿主归档态另行核实。
const workspaceState = z.object({
  version: z.literal(1),
  workspaces: z.record(
    key.refine((id) => id.trim() !== '' && !id.includes('\0') && !id.includes('..')),
    z.object({
      sessionIds: z.array(sessionId).optional(),
      pending: z.array(sessionId).optional(),
    }),
  ),
})

function annotationMembers(ids: string[]): IntegrationMember[] {
  const members = new Map<string, IntegrationMember>()
  for (const sessionId of ids) {
    const id = bareSessionId(sessionId)
    if (!members.has(id)) members.set(id, { sessionId, role: 'annotation' })
  }
  return [...members.values()]
}

export function workspaceArchives(value: unknown): IntegrationGroup[] {
  const { workspaces } = workspaceState.parse(value)
  const groups: IntegrationGroup[] = []
  for (const [workspace, item] of Object.entries(workspaces)) {
    const members = annotationMembers([...(item.sessionIds ?? []), ...(item.pending ?? [])])
    if (members.length) groups.push({ id: opaqueId(workspace), label: `Workspace #${groups.length + 1}`, members })
  }
  return groups
}

// https://github.com/Nwflower/dsh-chat-import/blob/824aaa05180c1d8727f4ed4b553532fc574113f0/lib/imports.mjs#L103-L146
// 一份源文件可容纳多段不同对话。子表和子键共同限定重导副本的归属，绝不打开原始文件。
const imported = z.object({ dshId: sessionId, copies: z.array(z.object({ dshId: sessionId })).optional() })
const table = z.record(key, imported).optional()
const record = z.union([
  sessionId,
  imported.extend({ kind: z.literal('single').optional() }),
  z
    .object({ kind: z.literal('multi'), conversations: table, sessions: table })
    .refine((item) => item.conversations !== undefined || item.sessions !== undefined),
])
const registry = z.object({ version: z.literal(1), imports: z.record(key, record) })

export function chatImports(value: unknown): IntegrationGroup[] {
  const { imports } = registry.parse(value)
  const groups: IntegrationGroup[] = []
  const owners = new Map<string, IntegrationGroup>()
  function add(item: z.infer<typeof imported>, ...source: string[]) {
    // 重导会另铸副本，原件可能已经由用户独立续聊，两者不能联动。
    // https://github.com/Nwflower/dsh-chat-import/blob/824aaa05180c1d8727f4ed4b553532fc574113f0/lib/purge.mjs#L152-L157
    for (const member of annotationMembers([item.dshId, ...(item.copies ?? []).map((copy) => copy.dshId)])) {
      const id = bareSessionId(member.sessionId)
      const group: IntegrationGroup = {
        id: opaqueId(...source, id),
        label: `Import #${groups.length + 1}`,
        conversation: true,
        members: [member],
      }
      // 跨来源重复登记同一 ID 时不能推断哪一份仍然有效。
      const previous = owners.get(id)
      if (previous) {
        delete previous.conversation
        delete group.conversation
      } else owners.set(id, group)
      groups.push(group)
    }
  }
  for (const [path, entry] of Object.entries(imports)) {
    if (typeof entry === 'string') add({ dshId: entry }, path)
    else if (entry.kind === 'multi') {
      for (const table of ['conversations', 'sessions'] as const) {
        for (const [subKey, item] of Object.entries(entry[table] ?? {})) add(item, path, table, subKey)
      }
    } else add(entry, path)
  }
  return groups
}
