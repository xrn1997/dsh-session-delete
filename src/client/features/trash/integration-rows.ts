/** 按插件浏览，按会话计数。迁移以服务端标识的整段对话为单位，筛选和分页只影响显示。 */
import { INTEGRATION_CATALOG } from '../../../shared/integration-catalog.js'
import type { ProjectGroup } from '../../ui/trash-view.js'
import type { IntegrationRowWire, IntegrationSourceWire, TrashRowWire } from '../../../shared/wire.js'
import type { CopyKey, Translate } from '../../lib/copy.js'

export const STATUS_FILTERS = {
  movable: 'integrations.movable',
  protected: 'integrations.protected',
  installed: 'integrations.installation.installed',
  unknown: 'integrations.installation.unknown',
  uninstalled: 'integrations.installation.uninstalled',
  session: 'integrations.location.session',
  trash: 'trash.title',
  external: 'integrations.location.external',
  missing: 'integrations.location.missing',
  conflict: 'integrations.location.conflict',
} satisfies Record<
  IntegrationRowWire['location'] | IntegrationSourceWire['installation'] | 'movable' | 'protected',
  CopyKey
>

export const CLEAR_FILTERS = { source: '', group: '', status: '', query: '', exact: false }

export function integrationGroups(sources: readonly IntegrationSourceWire[]) {
  return sources.flatMap((source) =>
    source.groups.map((group) => {
      // 同一对话内重复关联只迁移一次；跨对话的归属冲突交给写队列判定。
      const targets = [
        ...new Map(group.members.filter((row) => row.movable).map((row) => [row.sessionId, row])).values(),
      ]
      const uninstalled = source.status === 'ok' && source.installation === 'uninstalled'
      const project = source.provider && INTEGRATION_CATALOG[source.provider]
      return {
        ...group,
        targets,
        plugin: source.provider ?? source.id,
        pluginLabel: project?.label ?? source.label,
        pluginOwner: project?.owner,
        source: source.id,
        sourceLabel: source.label,
        installation: source.installation,
        noteCount: group.members.filter((row) => row.hasSegmentNote).length,
        segmentNotes:
          uninstalled &&
          source.provider === 'ds-bot' &&
          group.blocked === 'empty' &&
          !group.trashEntryIds?.length &&
          group.members.every((row) => row.location === 'missing') &&
          group.segmentNotes?.groupId === group.id
            ? group.segmentNotes
            : undefined,
        canMove: uninstalled && !group.blocked && targets.length > 0,
        trashEntryIds:
          uninstalled && !targets.length && (!group.blocked || group.blocked === 'empty')
            ? [...new Set(group.trashEntryIds)]
            : [],
        key: JSON.stringify([source.id, group.id]),
      }
    }),
  )
}

export type Group = ReturnType<typeof integrationGroups>[number]

/** 只核对服务端给出的独立条目；关联线索、重名会话及后来加入的孩子一律不扩进勾选。 */
export function matchTrashGroup(group: Group, rows: readonly TrashRowWire[]) {
  const expected = new Map(
    group.members.filter((row) => row.location === 'trash').map((row) => [row.entryId, row.sessionId]),
  )
  const ids = group.trashEntryIds
  const byId = new Map(rows.map((row) => [row.id, row]))
  const parents = new Set(rows.map((row) => row.parentEntryId))
  for (const id of ids) {
    const entry = byId.get(id)
    if (
      !entry ||
      entry.sessionId !== expected.get(id) ||
      entry.parentEntryId !== undefined ||
      entry.subagentCount ||
      entry.strandedSubagents ||
      parents.has(id)
    )
      return null
  }
  const first = ids[0] && byId.get(ids[0])
  return first ? { ids, first } : null
}

/** 过滤到单个来源时仍能从保护原因回看同一会话的其他关联。 */
export function associationCounts(groups: Group[]) {
  const counts = new Map<string, number>()
  for (const group of groups) {
    for (const { sessionId } of group.members) counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1)
  }
  return counts
}

/** 插件内同一会话的只读关联只占一行，独立的日志副本分行，保留每个来源、对话与分段。 */
export interface IntegrationItem {
  id: string
  row: IntegrationRowWire
  group: Group
  links: { group: Group; member: IntegrationRowWire }[]
}

export const itemId = (item: IntegrationItem) => item.id
export const moveId = ({ group, row }: IntegrationItem) => (group.canMove && row.movable ? group.id : null)

/** 同为 annotation，导入记录、旧绑定与收藏有不同含义。 */
export function integrationRole(group: Group, row: IntegrationRowWire, t: Translate) {
  if (row.role === 'annotation' && group.plugin === 'dsh-chat-import') return t('integrations.role.imported')
  if (row.role === 'annotation' && group.plugin === 'dsh-aurabot') return t('integrations.role.previous')
  if (row.role === 'binding' && row.modes?.length)
    return t('integrations.role.binding') + ' · ' + row.modes.map((mode) => t(`integrations.mode.${mode}`)).join(' / ')
  return t(`integrations.role.${row.role}`) + (row.order === undefined ? '' : ` #${row.order}`)
}

/** 列表已有的标题优先。日志标题只来自用户打开过的那份正文，同 ID 的其他副本不能借用。 */
export function integrationTitle(row: IntegrationRowWire, titles?: ReadonlyMap<string, string>): string {
  return row.title || (row.readKey && titles?.get(row.readKey)) || ''
}

function matchesStatus(status: string, group: Group, row: IntegrationRowWire) {
  if (status === 'movable') return group.canMove && row.movable
  // 安装状态约束整段迁移。单条是否受保护由服务端跨来源核实，旧绑定本身不锁定会话。
  if (status === 'protected') return row.reason === 'protected'
  return !status || status === row.location || status === group.installation
}

export function visibleGroups(groups: Group[], filters: typeof CLEAR_FILTERS, titles?: ReadonlyMap<string, string>) {
  const query = filters.query.trim().toLowerCase()
  const ids = new Set<string>()
  const plugins = new Map<string, { label: string; items: Map<string, IntegrationItem> }>()
  const options: Group[] = []
  for (const group of groups) {
    if (filters.source && filters.source !== group.source) continue
    const selected = filters.group === group.key
    let matches = false
    for (const row of group.members) {
      if (filters.exact && row.sessionId !== filters.query) continue
      if (
        !filters.exact &&
        query &&
        ![
          integrationTitle(row, titles),
          row.sessionId,
          row.entryId,
          group.label,
          group.sourceLabel,
          group.pluginLabel,
          group.pluginOwner,
        ].some((field) => field?.toLowerCase().includes(query))
      )
        continue
      if (!matchesStatus(filters.status, group, row)) continue
      matches = true
      if (filters.group && !selected) break
      ids.add(row.sessionId)
      let plugin = plugins.get(group.plugin)
      if (!plugin) {
        plugin = { label: group.pluginLabel, items: new Map() }
        plugins.set(group.plugin, plugin)
      }
      const id = JSON.stringify([
        group.plugin,
        group.canMove || group.trashEntryIds.length || group.segmentNotes ? group.id : null,
        row.sessionId,
        row.role === 'external' ? row.readKey : null,
      ])
      let item = plugin.items.get(id)
      if (!item) {
        item = { id, group, row, links: [] }
        plugin.items.set(id, item)
      } else if ((row.movable && !item.row.movable) || (item.row.role === 'annotation' && row.role !== 'annotation')) {
        // 升为当前绑定时跟随新对话的顺序，避免旧标记把同一对话的标题隔开。
        plugin.items.delete(id)
        plugin.items.set(id, item)
        item.row = row
        item.group = group
      }
      item.links.push({ group, member: row })
    }
    if (matches || selected) options.push(group)
  }
  const visible: ProjectGroup<IntegrationItem>[] = Array.from(plugins, ([projectDir, { label, items }]) => ({
    projectDir,
    label,
    title: label,
    ungrouped: false,
    rows: [...items.values()],
  }))
  return { visible, rows: visible.flatMap((group) => group.rows), unique: ids.size, options }
}
