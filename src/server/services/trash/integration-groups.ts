/** 归并各来源的对话与物理副本。登记位置只能补充归属信息，不能拆分已有对话。 */
import type { IntegrationSourceWire } from '../../../shared/wire.js'
import type {
  Installations,
  IntegrationGroup,
  IntegrationMember,
  IntegrationSource,
} from '../../adapters/integrations/index.js'
import { bareSessionId } from '../domain/closure.js'
import type { ExternalLog } from './external-log.js'
import type { ExternalSource } from './external-sessions.js'

export function protectedSessions(sources: IntegrationSource[], profiles: Installations): Set<string> {
  const ids = new Set<string>()
  for (const source of sources) {
    const retained = profiles.status(source.provider) !== 'uninstalled'
    for (const group of source.groups)
      for (const member of group.members) {
        if (group.private || (retained && belongs(source, member))) ids.add(bareSessionId(member.sessionId))
      }
  }
  return ids
}

// 旧绑定、收藏等标记不拥有会话。导入表本身登记会话，不能只凭 annotation 这个展示角色判断。
export function belongs(source: Pick<IntegrationSourceWire, 'provider'>, member: Pick<Link, 'role'>) {
  return member.role !== 'receipt' && (member.role !== 'annotation' || source.provider === 'dsh-chat-import')
}

export function byIdentity<T extends { sessionId: string }>(
  items: readonly T[],
  wanted?: Pick<ReadonlySet<string>, 'has'>,
) {
  const rows = new Map<string, T[]>()
  for (const item of items) {
    const id = bareSessionId(item.sessionId)
    if (wanted && !wanted.has(id)) continue
    const group = rows.get(id)
    if (group) group.push(item)
    else rows.set(id, [item])
  }
  return rows
}

export type Link = IntegrationMember | { sessionId: string; role: 'external'; log: ExternalLog; order?: number }
export type Group = Omit<IntegrationGroup, 'members'> & { members: Link[] }
export type Source = Omit<IntegrationSource, 'groups'> & { groups: Group[] }
function externalMembers(logs: readonly ExternalLog[]): Extract<Link, { role: 'external' }>[] {
  let ordinal = 0
  return logs.map((log, i) => {
    const { sessionId } = log
    ordinal = logs[i - 1]?.sessionId === sessionId ? ordinal + 1 : 1
    const numbered = ordinal > 1 || logs[i + 1]?.sessionId === sessionId
    return { sessionId, role: 'external', log, ...(numbered ? { order: ordinal } : {}) }
  })
}

export function integrationGroups(sources: IntegrationSource[], external: ExternalSource[]) {
  const copies = byIdentity(external.flatMap((source) => source.logs))
  const titles = new Map<ExternalLog, string>()
  const actual = new Map(external.map((source) => [source.id, new Set(source.logs)]))
  // 物理目录和登记表描述同一份副本时只投影一次。登记表仍单独参与安装保护和版本核对。
  const indexed = sources.map((source) => ({
    ...source,
    groups: source.groups.filter(({ archive, members }) => {
      const record = members[0]
      if (!archive || !record) return true
      const logs = copies.get(bareSessionId(record.sessionId))
      const log = logs?.[0]
      if (!log || logs.length !== 1 || !actual.get(source.provider)?.has(log)) return true
      if (archive.projectDir !== log.projectDir) return true
      if (archive.title) titles.set(log, archive.title)
      return false
    }),
  }))
  const projected: Source[] = [
    ...indexed.filter((source) => source.status !== 'ok' || source.groups.length || !actual.has(source.provider)),
    ...external.map(({ id, label, status, logs }) => ({
      id,
      provider: id,
      label,
      status,
      groups: externalMembers(logs).map((link) => ({
        id: id + '-' + link.log.readKey,
        label: link.sessionId,
        conversation: true,
        members: [link],
      })),
    })),
  ]
  // 私密归档也可能出现在导入表、标注或其他文件夹中。既不露出日志，亦不以剩余部分冒充整段。
  const closed = new Set(
    sources.flatMap((source) =>
      source.groups
        .filter((group) => group.private)
        .flatMap((group) => group.members.map((member) => bareSessionId(member.sessionId))),
    ),
  )
  const all = sources.some((source) => source.privacyUnknown)
    ? projected.map((source) => ({ ...source, groups: [] }))
    : !closed.size
      ? projected
      : projected.map((source) => ({
          ...source,
          groups: source.groups.flatMap((group) => {
            const members = group.members.filter((member) => !closed.has(bareSessionId(member.sessionId)))
            if (members.length === group.members.length) return [group]
            return members.length ? [{ ...group, members, conversation: false }] : []
          }),
        }))
  const secondary = new Map<string, Set<string>>()
  const claims = new Map<string, Set<string>>()
  const wanted = new Map<string, Link>()
  for (const source of all)
    for (const group of source.groups)
      for (const member of group.members) {
        const key = bareSessionId(member.sessionId)
        if (!wanted.has(key) || member.role !== 'external') wanted.set(key, member)
        if (member.role === 'external' || !belongs(source, member)) continue
        const index = group.archive ? secondary : claims
        const owners = index.get(key) ?? new Set<string>()
        owners.add(group.id)
        index.set(key, owners)
      }

  // 搬走外部目录后，两份登记表仍会同时指向新清册行。原对话优先，外部清册只在没有对话时独立定位。
  for (const [key, owners] of secondary) if (!claims.has(key)) claims.set(key, owners)
  return { copies, titles, all, claims, wanted }
}
