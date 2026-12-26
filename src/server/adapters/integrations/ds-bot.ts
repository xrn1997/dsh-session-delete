import { z } from 'zod'
import { bareSessionId } from '../../services/domain/closure.js'
import { type IntegrationGroup, type IntegrationMember, opaqueId, reference, sessionId } from './model.js'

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
  sessionId: sessionId.optional(),
  from: sessionId.optional(),
  inheritedSegments: z.array(reference).optional(),
  segments: z.array(reference).optional(),
})
const base = z.object({
  name: z.string().optional(),
  id: sessionId.optional(),
  sessionId: sessionId.or(z.literal('')).nullish(),
})
const bot = base.extend({
  segments: z.array(reference).optional(),
  tasks: z.array(taskSchema).optional(),
  retiredTaskSessions: z.array(sessionId).optional(),
})
const room = base.extend({
  parts: z.array(reference).optional(),
  sessions: z.record(sessionId, sessionId).optional(),
  segments: z.record(sessionId, z.array(reference)).optional(),
})
const state = z
  .object({
    version: z.literal(1),
    bots: z.record(sessionId, bot).optional(),
    rooms: z.record(sessionId, room).optional(),
    agents: z.record(sessionId, z.object({ sessions: z.array(sessionId).optional() })).optional(),
  })
  .refine((s) => s.bots !== undefined || s.rooms !== undefined || s.agents !== undefined)

function label(kind: string, n: number, name?: string): string {
  const fallback = `${kind} #${n}`
  const short = name?.trim()
  if (!short || !/^[\p{L}\p{N} _·-]{1,32}$/u.test(short) || /[a-z0-9_-]{20}|\d{7}/i.test(short)) return fallback
  return `${fallback} · ${short}`
}

type Segment = z.infer<typeof reference>

function thread(segments: Segment[] = [], current?: string, task?: z.infer<typeof taskSchema>): IntegrationMember[] {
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
    if (active || !members.has(bareSessionId(current))) {
      put({ sessionId: current, role: active ? 'current' : 'history', order: segments.length + 1 })
    }
  }
  return [...members.values()]
}

export function dsBot(value: unknown): IntegrationGroup[] {
  const { bots, rooms, agents } = state.parse(value)
  const groups: IntegrationGroup[] = []
  function add(keys: string[], label: string, members: IntegrationMember[]) {
    if (members.length) groups.push({ id: opaqueId(...keys), label, members })
  }
  for (const [i, [key, b]] of Object.entries(bots ?? {}).entries()) {
    const name = label('Bot', i + 1, b.name)
    add(['bot', key], name, thread(b.segments, b.sessionId || b.id || key))
    for (const [n, task] of (b.tasks ?? []).entries()) {
      add(['task', key, task.id ?? String(n)], `${name} · Task #${n + 1}`, thread(task.segments, task.sessionId, task))
    }
    if (b.retiredTaskSessions?.length) {
      add(
        ['retired', key],
        `${name} · Retired`,
        b.retiredTaskSessions.map((sessionId) => ({ sessionId, role: 'history' })),
      )
    }
  }
  for (const [i, [key, r]] of Object.entries(rooms ?? {}).entries()) {
    const name = label('Room', i + 1, r.name)
    add(['room', key], name, thread(r.parts, r.sessionId || r.id || key))
    const sessions = new Map(Object.entries(r.sessions ?? {}))
    const segments = new Map(Object.entries(r.segments ?? {}))
    let n = 0
    for (const bot of new Set([...sessions.keys(), ...segments.keys()])) {
      add(['member', key, bot], `${name} · Member #${++n}`, thread(segments.get(bot), sessions.get(bot)))
    }
  }

  // https://github.com/Fei-Craft/DS-Bot/blob/e818174f1d48b06150989ee21239c2ed5bf05e66/ds-bot/src/host/agents.js#L13-L21
  // Agent 可接管普通宿主会话。只有从其 sessions 移除才解除绑定。
  for (const [i, [key, agent]] of Object.entries(agents ?? {}).entries()) {
    add(
      ['agent', key],
      `Agent #${i + 1}`,
      (agent.sessions ?? []).map((sessionId) => ({ sessionId, role: 'binding' })),
    )
  }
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
      if (member.role === 'history' && shared.has(bareSessionId(member.sessionId))) member.role = 'shared'
    }
  }
  return groups
}
