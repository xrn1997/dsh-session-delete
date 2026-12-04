/**
 * 浏览器半的**层清单与层序**（唯一机器源）：目录名 → 形态（模块 / 库）+ 层序。
 *
 * 两个消费者：`tests/dependency-direction.test.ts` 拿它当判据，`tests/docs-liveness.test.ts` 拿它
 * 对账 `docs/architecture.md` §3 的目录表（文档与门不许各说各话）。新开目录改这里一处，两处同时响。
 */

/** 形态：`module` 外部只许 import 它的 `index.ts`；`library` 逐个文件可用。 */
export const CLIENT_DIRS: Record<string, 'module' | 'library'> = {
  batch: 'module',
  detail: 'module',
  host: 'module',
  panel: 'module',
  search: 'module',
  settings: 'module',
  write: 'module',
  core: 'library',
  state: 'library',
  ui: 'library',
  widgets: 'library',
}

/**
 * 层序（下→上）：值 import 只许向下，同层不横连。`panel` 是唯一汇点；`detail` / `search` / `settings`
 * 同级（三个界面模块互不 import）。顺序即 `docs/architecture.md` §3 目录表的行序。
 */
export const CLIENT_TIERS: Record<string, number> = {
  ui: 0,
  core: 1,
  widgets: 2,
  state: 3,
  write: 4,
  batch: 5,
  host: 6,
  detail: 7,
  search: 7,
  settings: 7,
  panel: 8,
}

/** 目录按层序排好的名字（文档表要对的就是这个顺序）。 */
export const CLIENT_DIR_ORDER: readonly string[] = Object.keys(CLIENT_TIERS)
