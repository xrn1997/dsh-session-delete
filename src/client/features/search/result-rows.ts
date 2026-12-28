import type {
  SearchBodyHitWire,
  SearchPageWire,
  SearchSessionIdHitWire,
  SearchTitleHitWire,
} from '../../../shared/wire.js'

/** 一组一行。组根决定动作范围，组内的具体命中只决定阅读位置。 */
interface GroupMatches {
  readonly key: string
  readonly groupId: string
  readonly title: string
  titleHit: SearchTitleHitWire | null
  readonly idHits: SearchSessionIdHitWire[]
  readonly hits: SearchBodyHitWire[]
}

export type ResultRow = Readonly<GroupMatches>

export function hasChildHit(row: ResultRow): boolean {
  return row.idHits.some((hit) => hit.isChild) || row.hits.some((hit) => hit.isChild)
}

/** 首次出现顺序即展示顺序。标题、ID 在首页给全，续页追加正文不会让已有行换位。 */
export function resultRowsOf(
  page: Pick<SearchPageWire, 'titleHits' | 'sessionIdHits' | 'bodyHits'>,
  titleOf: (groupId: string) => string | null,
): ResultRow[] {
  const groups = new Map<string, GroupMatches>()
  for (const hits of [page.titleHits, page.sessionIdHits, page.bodyHits]) {
    for (const hit of hits) {
      const { groupId } = hit
      let row = groups.get(groupId)
      if (!row) {
        const title = titleOf(groupId)
        if (title === null) continue
        row = { key: hit.kind + ':' + groupId, groupId, title, titleHit: null, idHits: [], hits: [] }
        groups.set(groupId, row)
      }
      if (hit.kind === 'title') row.titleHit = hit
      else if (hit.kind === 'sessionId') row.idHits.push(hit)
      else row.hits.push(hit)
    }
  }
  return [...groups.values()]
}

export interface OpenTarget {
  readonly rowId: string
  readonly messageIndex: number | null
  readonly time: number | null
}

/** ID 命中可能在续页才有正文。只在同一会话内补定位，已有消息位置不随续页改变。 */
export function targetOf(row: ResultRow, hit?: SearchSessionIdHitWire | OpenTarget): OpenTarget {
  if (hit && 'messageIndex' in hit && hit.messageIndex !== null) return hit
  const subject = hit ?? row.titleHit ?? row.idHits[0]
  if (!subject) return row.hits[0] ?? { rowId: row.groupId, messageIndex: null, time: null }
  return row.hits.find((h) => h.rowId === subject.rowId) ?? { rowId: subject.rowId, messageIndex: null, time: null }
}

/** 默认展示前两条摘录。若组内还有其他会话命中，至少为每个会话保留一个入口。 */
export function excerptsOf(row: ResultRow): SearchBodyHitWire[] {
  const shown = new Set<string>()
  return row.hits.filter((hit, i) => {
    if (i >= 2 && shown.has(hit.rowId)) return false
    shown.add(hit.rowId)
    return true
  })
}
