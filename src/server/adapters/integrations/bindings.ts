import { z } from 'zod'
import { bareSessionId } from '../../services/domain/closure.js'
import { type IntegrationGroup, type IntegrationMember, key, opaqueId, reference, sessionId } from './model.js'

// https://github.com/xmanrui/dsh-im/blob/608e46cfd8706754b518f9452ab912c60b88abae/src/channels/qq/state-store.mjs#L72-L103
// 会话导航、待投递及飞书同步引用依然可能使用宿主会话。它们都不证明存在历史分段。
const perChat = z.record(key, z.array(reference)).optional()
const imState = z.object({
  version: z.literal(1),
  sessions: z.record(key, sessionId),
  rings: z.record(key, z.object({ entries: z.array(reference) })).optional(),
  deferred: perChat,
  watches: perChat,
  mirrors: z.record(sessionId, z.object({})).optional(),
})

const optionalSessionId = sessionId.or(z.literal('')).nullish()

// https://github.com/aureth-labs/dsh-aurabot/blob/2fc73247b8469646faa16d285fd68dad14b19d93/packages/modules/chat/session/ownership.ts#L39-L60
// V2 与 Canvas 的映射均无版本字段。chats 包含各模式可复用的会话，单独留在 bindings 的旧 ID 仅作标记。
const auraState = z.object({
  version: z.never().optional(),
  accountRooms: z.boolean().optional().catch(false),
  chats: z.record(
    key,
    z.object({
      sessionId: optionalSessionId,
      mode: z.string().optional().catch(undefined),
      sessions: z.record(key, optionalSessionId).optional(),
    }),
  ),
  // 历史条目只作标记，局部损坏不能使当前聊天丢掉保护。
  bindings: z
    .record(key, reference.extend({ chatId: key }).optional().catch(undefined))
    .optional()
    .catch(undefined),
})

function conversations() {
  const chats = new Map<string, Map<string, IntegrationMember>>()
  return {
    add(chat: string, sessionId: string, role: 'binding' | 'shared' | 'annotation', mode?: string) {
      const ids = chats.get(chat) ?? new Map<string, IntegrationMember>()
      const id = bareSessionId(sessionId)
      const previous = ids.get(id)
      const member: IntegrationMember =
        previous && (role !== 'binding' || previous.role === 'binding') ? previous : { sessionId, role }
      if (role === 'binding' && (mode === 'live' || mode === 'debug')) {
        const modes = (member.modes ??= [])
        if (!modes.includes(mode)) modes.push(mode)
      }
      ids.set(id, member)
      chats.set(chat, ids)
    },
    groups(): IntegrationGroup[] {
      return Array.from(chats, ([chat, ids], i) => ({
        id: opaqueId(chat),
        label: `Chat #${i + 1}`,
        members: [...ids.values()],
      }))
    },
  }
}

// https://github.com/aureth-labs/dsh-aurabot/blob/814e1bb426d0d44f4ba48af6e57c6e22ccc9720c/packages/modules/chat/session/ownership.ts#L115-L157
// 回执只证明某次创建，可能来自子代理、绑定失败或先前已解绑的会话。绝不据此认领一段对话。
export function auraReceipts(value: unknown): IntegrationGroup[] {
  const text = z.string().parse(value)
  const ids = new Map<string, string>()
  let remaining = 150_000
  for (const [raw] of text.matchAll(/[^\n]+/gu)) {
    const line = raw.trim()
    if (!line) continue
    if (--remaining < 0 || line.length > 1538 || !line.startsWith('"')) throw new Error()
    const id = sessionId.parse(JSON.parse(line))
    const bare = bareSessionId(id)
    if (!ids.has(bare)) ids.set(bare, id)
  }
  return [
    {
      id: 'receipts',
      label: 'AuraBot',
      members: Array.from(ids.values(), (sessionId) => ({ sessionId, role: 'receipt' })),
    },
  ]
}

export function dshIm(value: unknown): IntegrationGroup[] {
  const state = imState.parse(value)
  const chats = conversations()
  for (const [chat, id] of Object.entries(state.sessions)) chats.add(chat, id, 'binding')
  for (const [chat, ring] of Object.entries(state.rings ?? {})) {
    for (const { sessionId } of ring.entries) chats.add(chat, sessionId, 'shared')
  }
  for (const table of [state.watches, state.deferred]) {
    for (const [chat, entries] of Object.entries(table ?? {})) {
      for (const { sessionId } of entries) chats.add(chat, sessionId, 'shared')
    }
  }
  const groups = chats.groups()
  const mirrors = Object.keys(state.mirrors ?? {})
  if (mirrors.length)
    groups.push({
      id: 'mirrors',
      label: 'Mirrors',
      members: mirrors.map((sessionId) => ({ sessionId, role: 'shared' })),
    })
  return groups
}

function auraGroups(state: z.infer<typeof auraState>, role: 'binding' | 'annotation'): IntegrationGroup[] {
  const chats = conversations()
  for (const [chat, entry] of Object.entries(state.chats)) {
    if (entry.sessionId) chats.add(chat, entry.sessionId, role, entry.mode)
    for (const [mode, id] of Object.entries(entry.sessions ?? {})) if (id) chats.add(chat, id, role, mode)
  }
  for (const entry of Object.values(state.bindings ?? {}))
    if (entry) chats.add(entry.chatId, entry.sessionId, 'annotation')
  const groups = chats.groups()
  for (const group of groups) {
    if (group.members.some((member) => member.role === 'binding')) group.conversation = true
  }
  return groups
}

export function auraBot(value: unknown): IntegrationGroup[] {
  return auraGroups(auraState.parse(value), 'binding')
}

// https://github.com/aureth-labs/dsh-aurabot/blob/2fc73247b8469646faa16d285fd68dad14b19d93/packages/modules/chat/store/sessions.ts#L48-L116
// V2 和 Canvas 首次合并后只从主映射复用会话。每趟先读主映射，缺失或无法确认已迁移时仍保护人格绑定。
export function createAuraBotReader() {
  let migrated = false
  return {
    main: (value: unknown) => {
      const state = auraState.parse(value)
      migrated = state.accountRooms === true
      return auraGroups(state, 'binding')
    },
    persona: (value: unknown) => auraGroups(auraState.parse(value), migrated ? 'annotation' : 'binding'),
  }
}
