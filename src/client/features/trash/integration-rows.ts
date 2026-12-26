/** 第三方来源只提供关联。同一会话可在多组出现，筛选保留所有关联，勾选与计数按会话去重。 */
import { INTEGRATION_CATALOG } from '../../../shared/integration-catalog.js'
import type { ProjectGroup } from '../../ui/trash-view.js'
import type { IntegrationRowWire, IntegrationSourceWire } from '../../../shared/wire.js'
import type { CopyKey } from '../../lib/copy.js'

export const STATUS_FILTERS = {
  movable: 'integrations.movable',
  protected: 'integrations.protected',
  session: 'integrations.location.session',
  trash: 'trash.title',
  external: 'integrations.location.external',
  missing: 'integrations.location.missing',
  conflict: 'integrations.location.conflict',
} satisfies Record<IntegrationRowWire['location'] | 'movable' | 'protected', CopyKey>

export const CLEAR_FILTERS = { source: '', group: '', status: '', query: '', exact: false }

export function integrationGroups(sources: readonly IntegrationSourceWire[]) {
  return sources.flatMap((source) =>
    source.groups.map((group) => ({
      ...group,
      plugin: source.provider ?? source.id,
      pluginLabel: source.provider ? INTEGRATION_CATALOG[source.provider].label : source.label,
      source: source.id,
      sourceLabel: source.label,
      key: JSON.stringify([source.id, group.id]),
    })),
  )
}

export type Group = ReturnType<typeof integrationGroups>[number]

/** 过滤到单个来源时仍能从保护原因回看同一会话的其他关联。 */
export function associationCounts(groups: Group[]) {
  const counts = new Map<string, number>()
  for (const group of groups) {
    for (const { sessionId } of group.members) counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1)
  }
  return counts
}

export function canMove(row: IntegrationRowWire) {
  return row.movable && row.role === 'history' && row.location === 'session' && row.archived && !row.reason
}

/** 插件内同一会话的关联只占一行，独立的日志副本分行，保留每个来源、对话与分段。导航键区分插件，勾选键只认会话。 */
export interface IntegrationItem {
  id: string
  row: IntegrationRowWire
  links: { group: Group; member: IntegrationRowWire }[]
}

export const itemId = (item: IntegrationItem) => item.id
export const moveId = ({ row }: IntegrationItem) => (canMove(row) ? row.sessionId : null)

/** 列表已有的标题优先。日志标题只来自用户打开过的那份正文，同 ID 的其他副本不能借用。 */
export function integrationTitle(row: IntegrationRowWire, titles?: ReadonlyMap<string, string>): string {
  return row.title || (row.readKey && titles?.get(row.readKey)) || ''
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
        ].some((field) => field?.toLowerCase().includes(query))
      )
        continue
      if (
        filters.status === 'movable'
          ? !canMove(row)
          : filters.status === 'protected'
            ? row.reason !== 'protected'
            : filters.status && filters.status !== row.location
      )
        continue
      matches = true
      if (filters.group && !selected) break
      ids.add(row.sessionId)
      let plugin = plugins.get(group.plugin)
      if (!plugin) {
        plugin = { label: group.pluginLabel, items: new Map() }
        plugins.set(group.plugin, plugin)
      }
      const id = JSON.stringify([group.plugin, row.sessionId, row.role === 'external' ? row.readKey : null])
      let item = plugin.items.get(id)
      if (!item) {
        item = { id, row, links: [] }
        plugin.items.set(id, item)
      }
      item.links.push({ group, member: row })
      // 一次历史归档也可能带其他标注。只使用服务端明确允许移入的那条关联。
      if (canMove(row)) item.row = row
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
