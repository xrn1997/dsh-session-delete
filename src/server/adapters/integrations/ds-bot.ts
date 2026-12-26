import { z } from 'zod'
import { bareSessionId, sessionIdShapes } from '../../services/domain/closure.js'
import {
  type IntegrationGroup,
  type IntegrationMember,
  dedupeSessionIds,
  opaqueId,
  optionalSessionId,
  reference,
  sessionId,
} from './model.js'

// https://github.com/Fei-Craft/DS-Bot/blob/e818174f1d48b06150989ee21239c2ed5bf05e66/ds-bot/src/host/store.js#L1658-L1718
// threads.js 的活动状态和 bot-tasks.js 的终态分开判。未知状态不能降级成历史。
const taskSchema = z.object({
  id: z.string().optional(),
  status: z.enum([
    'running',
    'waiting_work',
    'waiting_approval',
    'done',
    'completed',
    'cancelled',
    'failed',
    'interrupted',
    'stopped',
  ]),
  sessionId: optionalSessionId,
  from: optionalSessionId,
  inheritedSegments: z.array(reference).optional(),
  segments: z.array(reference).optional(),
})
const base = z.object({
  name: z.string().optional(),
  id: sessionId.optional(),
  sessionId: optionalSessionId,
})
const bot = base.extend({
  segments: z.array(reference).optional(),
  openParts: z.array(z.object({ sessionId: optionalSessionId, segments: z.array(reference).optional() })).optional(),
  tasks: z.array(taskSchema).optional(),
  retiredTaskSessions: z.array(sessionId).optional(),
})
const room = base.extend({
  parts: z.array(reference).optional(),
  sessions: z.record(sessionId, optionalSessionId).optional(),
  segments: z.record(sessionId, z.array(reference)).optional(),
  pendingArchiveSessions: z.array(sessionId).optional(),
})
const state = z
  .object({
    version: z.literal(1),
    bots: z.record(sessionId, bot).optional(),
    rooms: z.record(sessionId, room).optional(),
    agents: z.record(sessionId, z.object({ sessions: z.array(sessionId).optional() })).optional(),
    localAgents: z.object({ sessions: z.record(sessionId, z.object({})).optional() }).optional(),
    privateArchives: z.array(z.object({ id: sessionId, sessionIds: z.array(sessionId).optional() })).optional(),
    retiredParts: z.array(reference).optional(),
    retiredTasks: z.array(z.object({ sessionIds: z.array(sessionId) })).optional(),
    pendingHandoffInputs: z
      .array(
        z.object({
          originalSessionId: optionalSessionId,
          recipientSessionId: optionalSessionId,
          visitedSessionIds: z.array(sessionId).optional(),
        }),
      )
      .optional(),
    switching: z.record(sessionId, z.object({ freshId: optionalSessionId, next: optionalSessionId })).optional(),
  })
  // z.object 已剥离其他字段，至少要有一份已知索引。
  .refine((s) => Object.keys(s).some((key) => key !== 'version'))

// 任务状态等字段换代不应让仍可识别的私密会话经别的插件暴露。
export function dsBotPrivacy(value: unknown): IntegrationGroup[] | undefined {
  const parsed = z.object({ version: z.literal(1), privateArchives: state.shape.privateArchives }).safeParse(value)
  if (!parsed.success) return undefined
  return dsBot({ version: 1, privateArchives: parsed.data.privateArchives ?? [] })
}

function label(kind: string, n: number, name?: string): string {
  const fallback = `${kind} #${n}`
  const short = name?.trim()
  if (!short || !/^[\p{L}\p{N} _·-]{1,32}$/u.test(short) || /[a-z0-9_-]{20}|\d{7}/i.test(short)) return fallback
  return `${fallback} · ${short}`
}

type Segment = z.infer<typeof reference>

// 表键和声明身份应一致。两代键并存时无法确认两份记录如何接续，保留关联但不拼接。
function uniqueOwner(keys: ReadonlySet<string>, key: string, id = key) {
  return (
    bareSessionId(id) === bareSessionId(key) && !sessionIdShapes(key).some((alias) => alias !== key && keys.has(alias))
  )
}

// https://github.com/Fei-Craft/DS-Bot/blob/9cd5580869221b85cc0f074723c289fb5d33d397/ds-bot/src/host/parts.js#L953-L1032
// 每个线程按数组从早到晚编号，现段排在末尾。房间和各个成员不共用一个线程。
function thread(identified: boolean, segments: Segment[] = [], current?: string, task?: z.infer<typeof taskSchema>) {
  const members = new Map<string, IntegrationMember>()
  const put = (member: IntegrationMember) => members.set(bareSessionId(member.sessionId), member)
  for (const { sessionId } of task?.inheritedSegments ?? []) put({ sessionId, role: 'shared' })
  if (task?.from) put({ sessionId: task.from, role: 'shared' })
  for (const [index, part] of segments.entries()) {
    if (!members.has(bareSessionId(part.sessionId)))
      put({ sessionId: part.sessionId, role: 'history', order: index + 1 })
  }
  if (current) {
    const active = !task || ['running', 'waiting_work', 'waiting_approval'].includes(task.status)
    const id = bareSessionId(current)
    if (active || members.get(id)?.role !== 'shared') {
      members.delete(id)
      put({ sessionId: current, role: active ? 'current' : 'history', order: segments.length + 1 })
    }
  }
  const group: Omit<IntegrationGroup, 'id' | 'label'> = { members: [...members.values()] }
  // 继承、交接或归属不明会禁用迁移，但不会让已登记的历史段变成可单独移入的会话。
  if (segments.length) group.segmentIds = segments.map((part) => part.sessionId)
  if (
    identified &&
    current &&
    members.size === segments.length + 1 &&
    !task?.from &&
    !task?.inheritedSegments?.length
  ) {
    group.conversation = true
  }
  return group
}

function hiddenReferences(data: z.infer<typeof state>) {
  const { privateArchives, retiredParts, retiredTasks, pendingHandoffInputs, switching } = data
  const ids = new Map<string, string>()
  function protect(id: string) {
    const bare = bareSessionId(id)
    if (!ids.has(bare)) ids.set(bare, id)
  }
  // 私密 Bot 被删除后仍由用户单独解除保护。其他线程引用它时也不能暴露会话或只迁移剩下的段。
  // https://github.com/Fei-Craft/DS-Bot/blob/9cd5580869221b85cc0f074723c289fb5d33d397/ds-bot/src/host/privacy.js#L7267-L7277
  for (const archive of privateArchives ?? []) {
    protect(archive.id)
    for (const id of archive.sessionIds ?? []) protect(id)
  }
  const closed = new Set(ids.keys())
  // 旧版并行段等待 DS-Bot 合并到前台，交接未完时不能只搬主线。
  // https://github.com/Fei-Craft/DS-Bot/blob/9cd5580869221b85cc0f074723c289fb5d33d397/ds-bot/src/host/store.js#L774-L839
  for (const b of Object.values(data.bots ?? {})) {
    for (const part of b.openParts ?? []) {
      if (part.sessionId) protect(part.sessionId)
      for (const segment of part.segments ?? []) protect(segment.sessionId)
    }
  }
  // 删除群聊的中途可能已经把成员段从房间摘下，等待重试归档。
  // https://github.com/Fei-Craft/DS-Bot/blob/9cd5580869221b85cc0f074723c289fb5d33d397/ds-bot/src/host/roster.js#L2280-L2294
  for (const r of Object.values(data.rooms ?? {})) {
    for (const id of r.pendingArchiveSessions ?? []) protect(id)
  }
  // 交接表以原会话为键，同时保留新段和任务后继。退役队列保留尚待迁走的定时任务和待归档会话。
  // https://github.com/Fei-Craft/DS-Bot/blob/9cd5580869221b85cc0f074723c289fb5d33d397/ds-bot/src/host/parts.js#L5724-L5728
  // https://github.com/Fei-Craft/DS-Bot/blob/9cd5580869221b85cc0f074723c289fb5d33d397/ds-bot/src/host/bot-tasks.js#L2064-L2129
  for (const [id, entry] of Object.entries(switching ?? {})) {
    protect(id)
    if (entry.freshId) protect(entry.freshId)
    if (entry.next) protect(entry.next)
  }
  for (const entry of retiredParts ?? []) protect(entry.sessionId)
  for (const task of retiredTasks ?? []) for (const id of task.sessionIds) protect(id)
  // 旧版还会恢复切段途中尚未送达的输入。只收它访问过的会话 ID。
  // https://github.com/Fei-Craft/DS-Bot/blob/5a9dc8d3dc9e2dc22679a97e7028476ace62640c/ds-bot/src/host/bot-tasks.js#L1614-L1622
  for (const entry of pendingHandoffInputs ?? []) {
    if (entry.originalSessionId) protect(entry.originalSessionId)
    if (entry.recipientSessionId) protect(entry.recipientSessionId)
    for (const id of entry.visitedSessionIds ?? []) protect(id)
  }
  return { closed, ids }
}

function markShared(groups: IntegrationGroup[]) {
  // 后台任务可继承前台的整个段或其中一部分。源线程也要标共享，覆盖两代 ID 写法。
  const seen = new Set<string>()
  const shared = new Set<string>()
  for (const group of groups) {
    for (const member of group.members) {
      const id = bareSessionId(member.sessionId)
      if (seen.has(id)) shared.add(id)
      seen.add(id)
    }
  }
  for (const group of groups) {
    for (const member of group.members) {
      if (!shared.has(bareSessionId(member.sessionId))) continue
      delete group.conversation
      if (member.role === 'history') member.role = 'shared'
    }
  }
  return seen
}

export function dsBot(value: unknown): IntegrationGroup[] {
  const data = state.parse(value)
  const { bots, rooms, agents, localAgents } = data
  const { closed, ids } = hiddenReferences(data)
  const groups: IntegrationGroup[] = []
  function add(keys: string[], label: string, group: Omit<IntegrationGroup, 'id' | 'label'>) {
    if (!group.hidden && closed.size) {
      const visible = group.members.filter((member) => !closed.has(bareSessionId(member.sessionId)))
      if (visible.length !== group.members.length) delete group.conversation
      group.members = visible
    }
    if (group.members.length) groups.push({ id: opaqueId(...keys), label, ...group })
  }
  const botKeys = new Set(Object.keys(bots ?? {}))
  for (const [i, [key, b]] of Object.entries(bots ?? {}).entries()) {
    const name = label('Bot', i + 1, b.name)
    const identified = uniqueOwner(botKeys, key, b.id)
    add(['bot', key], name, thread(identified && !b.openParts?.length, b.segments, b.sessionId || b.id || key))
    for (const [n, task] of (b.tasks ?? []).entries()) {
      add(
        ['task', key, String(n), task.id ?? ''],
        `${name} · Task #${n + 1}`,
        thread(identified, task.segments, task.sessionId || undefined, task),
      )
    }
    if (b.retiredTaskSessions?.length) {
      add(['retired', key], `${name} · Retired`, {
        members: dedupeSessionIds(b.retiredTaskSessions).map((sessionId) => ({ sessionId, role: 'history' })),
      })
    }
  }
  const roomKeys = new Set(Object.keys(rooms ?? {}))
  for (const [i, [key, r]] of Object.entries(rooms ?? {}).entries()) {
    const name = label('Room', i + 1, r.name)
    const identified = !r.pendingArchiveSessions?.length && uniqueOwner(roomKeys, key, r.id)
    add(['room', key], name, thread(identified, r.parts, r.sessionId || r.id || key))
    const sessions = new Map(Object.entries(r.sessions ?? {}))
    const segments = new Map(Object.entries(r.segments ?? {}))
    let n = 0
    const members = new Set([...sessions.keys(), ...segments.keys()])
    for (const bot of members) {
      add(
        ['member', key, bot],
        `${name} · Member #${++n}`,
        thread(identified && uniqueOwner(members, bot), segments.get(bot), sessions.get(bot) || undefined),
      )
    }
  }

  // https://github.com/Fei-Craft/DS-Bot/blob/e818174f1d48b06150989ee21239c2ed5bf05e66/ds-bot/src/host/agents.js#L13-L21
  // Agent 可接管普通宿主会话。只有从其 sessions 移除才解除绑定。
  for (const [i, [key, agent]] of Object.entries(agents ?? {}).entries()) {
    add(['agent', key], `Agent #${i + 1}`, {
      members: dedupeSessionIds(agent.sessions ?? []).map((sessionId) => ({ sessionId, role: 'binding' })),
    })
  }
  const hidden = Array.from(ids, ([key, sessionId]) => ({ key, member: { sessionId, role: 'shared' as const } }))
  add(['private'], 'Private', {
    hidden: true,
    private: true,
    members: hidden.filter(({ key }) => closed.has(key)).map(({ member }) => member),
  })
  add(['protected'], 'References', {
    hidden: true,
    members: hidden.filter(({ key }) => !closed.has(key)).map(({ member }) => member),
  })
  const seen = markShared(groups)
  // 本地 CLI 的续接记录可在 Bot 移除后保留。它只是同一宿主会话的映射，不构成第二个对话所有者。
  // https://github.com/Fei-Craft/DS-Bot/blob/9cd5580869221b85cc0f074723c289fb5d33d397/ds-bot/src/host/local-agents/index.js#L1660-L1708
  const bindings: IntegrationMember[] = []
  for (const sessionId of Object.keys(localAgents?.sessions ?? {})) {
    const id = bareSessionId(sessionId)
    if (seen.has(id)) continue
    seen.add(id)
    bindings.push({ sessionId, role: 'binding' })
  }
  add(['local'], 'Local Agent', { members: bindings })
  return groups
}
