import { z } from 'zod'
import { bareSessionId } from '../../services/domain/closure.js'
import { type IntegrationGroup, key, opaqueId, reference, sessionId } from './model.js'

// https://github.com/MJ-CJM/DSH-Bot/blob/e9c77101bc9f17be9e5b2900530ecceb40b9c62b/packages/dsh-bot/src/host/main-session.ts#L25-L60
const mainSessions = z.object({
  unit: z.object({ name: z.literal('dsh_bot_main_session'), version: z.literal(1) }),
  tables: z.object({ bindings: z.record(key, reference.extend({ botId: key, botCreatedAt: z.number() })).optional() }),
})

export function botMainSessions(value: unknown): IntegrationGroup[] {
  const { bindings } = mainSessions.parse(value).tables
  return Object.entries(bindings ?? {}).map(([owner, row], index) => {
    if (owner !== JSON.stringify([row.botId, row.botCreatedAt])) throw new Error()
    return {
      id: opaqueId(owner),
      label: `Bot #${index + 1}`,
      conversation: true,
      members: [{ sessionId: row.sessionId, role: 'binding' }],
    }
  })
}

// https://github.com/MJ-CJM/DSH-Bot/blob/e9c77101bc9f17be9e5b2900530ecceb40b9c62b/packages/dsh-bot/src/host/registry/native-session-removal.ts#L13-L61
const removals = z.object({
  unit: z.object({ name: z.literal('dsh_bot_session_removal'), version: z.literal(1) }),
  tables: z.object({
    tickets: z.record(key, reference.extend({ status: z.enum(['prepared', 'committed', 'removed']) })).optional(),
  }),
})

export function botSessionRemovals(value: unknown): IntegrationGroup[] {
  const { tickets } = removals.parse(value).tables
  const pending: string[] = []
  for (const [id, ticket] of Object.entries(tickets ?? {})) {
    if (id !== ticket.sessionId) throw new Error()
    if (ticket.status !== 'removed') pending.push(id)
  }
  return protectedRefs(pending)
}

function protectedRefs(ids: string[]): IntegrationGroup[] {
  const unique = new Map<string, string>()
  for (const id of ids) {
    const bare = bareSessionId(id)
    if (!unique.has(bare)) unique.set(bare, id)
  }
  if (!unique.size) return []
  return [
    {
      id: 'references',
      label: 'References',
      hidden: true,
      members: Array.from(unique.values(), (sessionId) => ({ sessionId, role: 'shared' })),
    },
  ]
}

// https://github.com/MJ-CJM/DSH-Bot/blob/e9c77101bc9f17be9e5b2900530ecceb40b9c62b/packages/dsh-bot/src/shared/groups.ts#L79-L238
// 群成员表只有 Bot 身份，inputFlowSessionId 可能是派生的 group-context 投影。只收明确的宿主会话。
const groupStore = z.object({
  unit: z.object({ name: z.literal('dsh_bot_groups'), version: z.literal(1) }),
  tables: z.object({
    groups: z
      .record(
        key,
        z.object({
          rootSessionId: sessionId,
          supergroup: z.object({ originSessionId: sessionId }).optional(),
        }),
      )
      .optional(),
    deliveries: z.record(key, z.object({ childSessionId: sessionId.optional() })).optional(),
    // https://github.com/MJ-CJM/DSH-Bot/blob/e9c77101bc9f17be9e5b2900530ecceb40b9c62b/packages/dsh-bot/src/host/groups/deletion.ts#L166-L192
    deletions: z.record(key, z.object({ rootSessionId: sessionId, complete: z.boolean() })).optional(),
  }),
})

export function botGroups(value: unknown): IntegrationGroup[] {
  const { groups, deliveries, deletions } = groupStore.parse(value).tables
  const related: string[] = []
  const result: IntegrationGroup[] = []
  for (const [id, group] of Object.entries(groups ?? {})) {
    if (group.supergroup) related.push(group.supergroup.originSessionId)
    result.push({
      id: opaqueId(id),
      label: `Group #${result.length + 1}`,
      members: [{ sessionId: group.rootSessionId, role: 'binding' }],
    })
  }
  for (const item of Object.values(deliveries ?? {})) {
    if (item.childSessionId) related.push(item.childSessionId)
  }
  for (const receipt of Object.values(deletions ?? {})) {
    if (!receipt.complete) related.push(receipt.rootSessionId)
  }
  return result.concat(protectedRefs(related))
}

// https://github.com/MJ-CJM/DSH-Bot/blob/e9c77101bc9f17be9e5b2900530ecceb40b9c62b/packages/dsh-bot/src/shared/supergroup.ts#L6-L45
const work = z.object({
  originSessionId: sessionId,
  experts: z.array(z.object({ childSessionId: sessionId })),
  collaboration: z
    .object({ operations: z.array(z.object({ childId: sessionId.or(z.literal('')).optional() })) })
    .optional(),
  groupInputs: z.array(z.object({ delivery: z.object({ targetSessionId: sessionId }).optional() })).optional(),
})
const supergroups = z.object({
  unit: z.object({ name: z.literal('dsh_bot_supergroup'), version: z.literal(1) }),
  tables: z.object({ works: z.record(key, work).optional() }),
})

export function botSupergroups(value: unknown): IntegrationGroup[] {
  const { works } = supergroups.parse(value).tables
  const related: string[] = []
  for (const row of Object.values(works ?? {})) {
    related.push(row.originSessionId)
    for (const expert of row.experts) related.push(expert.childSessionId)
    for (const op of row.collaboration?.operations ?? []) if (op.childId) related.push(op.childId)
    for (const input of row.groupInputs ?? []) if (input.delivery) related.push(input.delivery.targetSessionId)
  }
  return protectedRefs(related)
}
