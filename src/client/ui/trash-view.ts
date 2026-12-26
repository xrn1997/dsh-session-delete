/**
 * 回收站界面共用的**视图词汇**：卡片配方、清单行、危险红、项目名与分组的念法（面板与两个确认框共用）。
 * **配色与圆角一律走 token，字号是字面量 px**：卡片用宿主设置面的底层 token，清单行不铺底不描边。
 */
import type { CSSProperties } from 'react'
import { preferredNameOf } from '../../shared/display-name.js'
import { NO_CWD_PROJECT_DIR, unescapeProjectKey } from '../../shared/project-key.js'
import type { Translate } from '../lib/copy.js'

/** 卡片配方：宿主设置面的 fill/stroke 底层 token + 官方 `lg` 圆角。 */
export const CARD: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 14,
  minWidth: 0,
  padding: '9px 14px',
  background: 'var(--dsw-alias-bg-layer-2)',
  border: '0.5px solid var(--sd-border-l4)',
  borderRadius: 'var(--sd-radius-lg)',
}

/** 清单条目行：透明描边预留给选中卡片，行内动作绝对定位在右缘浮出。右留白归 `.sd-session-row`
 *  （桌面 36px、触屏横排动作加宽到 68px）；搜索结果覆盖自己的右留白。 */
export const ROW: CSSProperties = {
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  minWidth: 0,
  paddingTop: 8,
  paddingBottom: 8,
  paddingLeft: 25,
  border: '1px solid transparent',
  borderRadius: 9,
  margin: '2px 1px',
  boxSizing: 'border-box',
}

/** 整页唯一那块实心红：`variant="primary"` + 在元素上覆盖 primary 那对填充 token（宿主
 *  `@deepseek-ai/dsh-client-ui-plugin-manager` 的 `.dangerButton` 同写法，所以 hover 仍走 `.primary:hover`）。
 *  覆盖的是**本插件别名层**（`--sd-*`）：别名在 `body` 上已把 `var(--dsw-…)` 算完，元素上再覆盖
 *  底层私有 token 传不进继承值。 */
export const BULK_DANGER = {
  '--sd-button-primary-fill': 'var(--dsw-alias-state-error-primary)',
  '--sd-button-primary-hover': 'var(--dsw-alias-state-error-primary)',
} as CSSProperties

/** 项目名怎么念：宿主 `projectKey` 把分隔符折成一个 `-`（有损），非分隔符部分可逆（`~XXXX` 码元）。
 *  摘掉 `--…--` 裹边并还原转义；还原走 `src/shared/project-key.ts` 的 `unescapeProjectKey`，无 cwd
 *  也认同一个共享字面量 `NO_CWD_PROJECT_DIR`，不在浏览器半另写一份。 */
export function projectLabel(projectDir: string, t: Translate): string {
  const bare = unescapeProjectKey(projectDir.replace(/^--/, '').replace(/--$/, ''))
  return bare === '' || bare === NO_CWD_PROJECT_DIR ? t('trash.project.unknown') : bare
}

/** 清单上的一个项目组（组头 + 组内的行，组内按时间键倒序）。两档共用：行类型是参数。 */
export interface ProjectGroup<R> {
  projectDir: string
  label: string
  /** 组头悬停的全文：未分组组用组名，其余用有损的原始 `projectDir`。 */
  title: string
  /** 「未分组」组：只有回收站档有（工作区已不在账本里的条目）；归档档不传 `ungroupedOf` ⇒ 恒 false。 */
  ungrouped: boolean
  /** 平铺组（按时间排序）：唯一的组，不画组头，折叠与组勾选都不适用。 */
  flat?: boolean
  rows: readonly R[]
}

/** 「未分组」组的键：工作区已删（`workspaceMissing`）的条目归这里；哨兵不与真实 `projectDir` 同形
 *  （空 cwd 念「未记录项目」，两者不能撞键）。 */
export const UNGROUPED_PROJECT_DIR = '__dsh-session-delete__ungrouped'

/** 平铺组的键：按时间排序时只有一个组，但不能复用「未分组」的键——否则文件夹方式下折起那一组的
 *  状态会跨方式生效，切到平铺就把整列收没了。 */
export const FLAT_GROUP_KEY = '__dsh-session-delete__flat'

/** 清单排序方式：按文件夹分组（默认），或按时间平铺（倒序 / 正序）。两档各记一份，随档位常驻。 */
export type ListSortMode = 'folder' | 'time-desc' | 'time-asc'

/** 排序开关的循环序：文件夹 → 时间倒序 → 时间正序 → 文件夹。 */
export function nextListSortMode(mode: ListSortMode): ListSortMode {
  return mode === 'folder' ? 'time-desc' : mode === 'time-desc' ? 'time-asc' : 'folder'
}

/** 「全部折叠」的置灰判据：只有按文件夹才有组头与折叠；两个按时间的平铺方式没有组可折叠。 */
export function groupsCollapsible(mode: ListSortMode): boolean {
  return mode === 'folder'
}

/** 分组键：回收站传移入回收站时间 + workspaceMissing⇒未分组；归档传 `updatedAt`、不传 `ungroupedOf`。 */
export interface GroupKeys<R> {
  /** 时间键（trash: `deletedAt`；archive: `updatedAt`）：文件夹方式组内按它倒序，时间方式的方向另外给。 */
  timeOf: (row: R) => number
  projectDirOf: (row: R) => string
  /** 组**间**第一判据：宿主工作区显示顺序里的位置（0 起）；缺席 = 项目当前不在账本里。 */
  rankOf?: (row: R) => number | undefined
  /** 只有回收站档传：命中 ⇒ 归「未分组」组（永远沉底）。 */
  ungroupedOf?: (row: R) => boolean
}

/** 组的序位：有 rank 用它；无 rank 的组排在所有有序组之后（哨兵不落到真实序位）。 */
function groupRankOf<R>(group: ProjectGroup<R>, keys: GroupKeys<R>): number {
  const first = group.rows[0]
  return (first === undefined ? undefined : keys.rankOf?.(first)) ?? Number.MAX_SAFE_INTEGER
}

/** 按项目分组：组内按时间键倒序；组间按宿主工作区顺序（无位组排在其后、按 `projectDir` 码点兜底），
 *  「未分组」组（若有）永远沉底。按最新条目排组会在恢复该条后让整组换位，按项目名排又与宿主侧栏不一致。 */
export function groupByProject<R>(rows: readonly R[], t: Translate, keys: GroupKeys<R>): ProjectGroup<R>[] {
  const byProject = new Map<string, R[]>()
  for (const row of [...rows].sort((a, b) => keys.timeOf(b) - keys.timeOf(a))) {
    const key = keys.ungroupedOf?.(row) === true ? UNGROUPED_PROJECT_DIR : keys.projectDirOf(row)
    const list = byProject.get(key)
    if (list === undefined) byProject.set(key, [row])
    else list.push(row)
  }
  return (
    [...byProject]
      // 进循环前整体按时间键倒序、每组只由 push 建出来 ⇒ 每组第一条必在；显式判空而不是非空断言，
      // 真缺了就不产生这一组，不伪造读数。
      .flatMap(([projectDir, list]) => {
        const first = list[0]
        if (first === undefined) return []
        const ungrouped = projectDir === UNGROUPED_PROJECT_DIR
        const label = ungrouped ? t('list.group.ungrouped') : projectLabel(projectDir, t)
        return [
          {
            projectDir,
            label,
            title: ungrouped ? label : projectDir,
            ungrouped,
            rows: list,
          },
        ]
      })
      .sort((a, b) => {
        if (a.ungrouped !== b.ungrouped) return a.ungrouped ? 1 : -1
        const rankA = groupRankOf(a, keys)
        const rankB = groupRankOf(b, keys)
        if (rankA !== rankB) return rankA - rankB
        return a.projectDir < b.projectDir ? -1 : a.projectDir > b.projectDir ? 1 : 0
      })
  )
}

/** 按时间平铺：全部条目一条时间序（`direction` 倒序 / 正序），不分组、不画组头。
 *  空清单仍交空数组（不伪造一个空组）。 */
export function groupByTime<R>(
  rows: readonly R[],
  keys: Pick<GroupKeys<R>, 'timeOf'>,
  direction: 'desc' | 'asc' = 'desc',
): ProjectGroup<R>[] {
  if (rows.length === 0) return []
  const sign = direction === 'desc' ? -1 : 1
  return [
    {
      projectDir: FLAT_GROUP_KEY,
      label: '',
      title: '',
      ungrouped: false,
      flat: true,
      rows: [...rows].sort((a, b) => sign * (keys.timeOf(a) - keys.timeOf(b))),
    },
  ]
}

/** 清单的组投影：`folder` 走工作区分组，两个 `time-*` 走全量时间平铺。两档 adapter 只交各自的分组键。 */
export function groupRows<R>(
  rows: readonly R[],
  t: Translate,
  keys: GroupKeys<R>,
  mode: ListSortMode = 'folder',
): ProjectGroup<R>[] {
  if (mode === 'folder') return groupByProject(rows, t, keys)
  return groupByTime(rows, keys, mode === 'time-asc' ? 'asc' : 'desc')
}

/** 按「命中的根行 id」过滤分组：多的组直接消失，组内保留命中的行。多选态里检索结果收成清单时共用这一份。 */
export function filterGroups<R>(
  groups: readonly ProjectGroup<R>[],
  idOf: (row: R) => string,
  ids: ReadonlySet<string>,
): ProjectGroup<R>[] {
  return groups.flatMap((group) => {
    const rows = group.rows.filter((row) => ids.has(idOf(row)))
    return rows.length === 0 ? [] : [{ ...group, rows }]
  })
}

/** 归档行显示名：都空回落「未命名 · <短 id>」；清单行、详情标题与撤销提示共用这一条。 */
export function displayNameOf(
  row: { label?: string | undefined; title: string; sessionId: string },
  t: Translate,
): string {
  const name = preferredNameOf(row)
  if (name !== '') return name
  // 部分宿主的公共前缀正好占满八位。只在短名中略去前缀，定位和写请求仍使用原 id。
  const id = row.sessionId.replace(/^session-/, '') || row.sessionId
  return t('archive.unnamed', { id: id.slice(0, 8) })
}

/** 详情标题排的显示名次序（两档共用）：行 label → 详情 label → 行标题 → 日志标题 → 调用方兜底；
 *  详情 label 补的是没有父行可兜的独立子会话。次序只住这里。 */
export function detailNameOf(
  row: { readonly label?: string | undefined; readonly title: string },
  detail: { readonly label?: string | undefined; readonly logTitle: string } | undefined,
  fallback: string,
): string {
  if (row.label !== undefined && row.label !== '') return row.label
  if (detail !== undefined && detail.label !== undefined && detail.label !== '') return detail.label
  if (row.title !== '') return row.title
  if (detail !== undefined && detail.logTitle !== '') return detail.logTitle
  return fallback
}

/** 确认框里那份可滚的逐条清单（两张确认框共用一份）：长清单在框内滚，标题与动作行留在框里。 */
export const CARD_LIST: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  maxHeight: 280,
  overflow: 'auto',
  marginBlockEnd: 10,
}
