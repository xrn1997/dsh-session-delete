import { z } from 'zod'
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

// https://github.com/Nwflower/dsh-chat-import/blob/824aaa05180c1d8727f4ed4b553532fc574113f0/lib/imports.mjs#L103-L146
// 同源多会话、重导副本和早期纯字符串记录都只表明导入来源，绝不打开原始文件。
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
  for (const [path, entry] of Object.entries(imports)) {
    const ids = new Set<string>()
    if (typeof entry === 'string') ids.add(entry)
    else {
      const records =
        entry.kind === 'multi'
          ? [...Object.values(entry.conversations ?? {}), ...Object.values(entry.sessions ?? {})]
          : [entry]
      for (const item of records) {
        ids.add(item.dshId)
        for (const copy of item.copies ?? []) ids.add(copy.dshId)
      }
    }
    if (ids.size)
      groups.push({
        id: opaqueId(path),
        label: `Import #${groups.length + 1}`,
        members: Array.from(ids, (sessionId) => ({ sessionId, role: 'annotation' })),
      })
  }
  return groups
}
