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

// https://github.com/aureth-labs/dsh-aurabot/blob/814e1bb426d0d44f4ba48af6e57c6e22ccc9720c/packages/modules/chat/session/ownership.ts#L39-L60
// 这份映射无版本字段。chats 中每种模式可并行使用一个会话，bindings 另记曾经的映射。
const auraState = z.object({
  version: z.never().optional(),
  chats: z.record(key, z.object({ sessionId: sessionId.optional(), sessions: z.record(key, sessionId).optional() })),
  bindings: z.record(key, reference.extend({ chatId: key })).optional(),
})

function conversations() {
  const chats = new Map<string, Map<string, IntegrationMember>>()
  return {
    add(chat: string, sessionId: string, role: 'binding' | 'shared') {
      const ids = chats.get(chat) ?? new Map<string, IntegrationMember>()
      const id = bareSessionId(sessionId)
      if (!ids.has(id) || role === 'binding') ids.set(id, { sessionId, role })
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

export function auraBot(value: unknown): IntegrationGroup[] {
  const state = auraState.parse(value)
  const chats = conversations()
  for (const [chat, entry] of Object.entries(state.chats)) {
    if (entry.sessionId) chats.add(chat, entry.sessionId, 'binding')
    for (const id of Object.values(entry.sessions ?? {})) chats.add(chat, id, 'binding')
  }
  for (const entry of Object.values(state.bindings ?? {})) chats.add(entry.chatId, entry.sessionId, 'shared')
  return chats.groups()
}
