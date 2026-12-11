/**
 * 浏览器半的**层清单与层序**（唯一机器源）：目录名 → 形态（模块 / 库）+ 层序。
 *
 * 消费者是 `eslint.config.ts` 与 `scripts/check-layers.ts`；`ARCHITECTURE.md` §3 的目录表靠改这里时手工跟着改
 * （文档门已删，见 `ADR-0103`）。新开目录改这里一处，那份表要同批跟上。
 */

/** 形态：`module` 外部只许 import 它的 `index.ts`；`library` 逐个文件可用。 */
export const CLIENT_DIRS: Record<string, 'module' | 'library'> = {
  api: 'library',
  lib: 'library',
  ui: 'library',
  state: 'library',
  'features/batch': 'module',
  'features/detail': 'module',
  'features/host': 'module',
  'features/search': 'module',
  'features/settings': 'module',
  'features/trash': 'module',
  'features/write': 'module',
}

/**
 * 层序（下→上）：值 import 只许向下，同层不横连。`features/trash`（面板）是唯一汇点；`detail` / `search` / `settings`
 * 同级（三个界面模块互不 import）。顺序即 `ARCHITECTURE.md` §3 目录表的行序。
 */
export const CLIENT_TIERS: Record<string, number> = {
  lib: 0,
  api: 1,
  ui: 2,
  state: 3,
  'features/write': 4,
  'features/batch': 5,
  'features/host': 6,
  'features/detail': 7,
  'features/search': 7,
  'features/settings': 7,
  'features/trash': 8,
}

/** 目录按层序排好的名字（文档表要对的就是这个顺序）。 */
export const CLIENT_DIR_ORDER: readonly string[] = Object.keys(CLIENT_TIERS)
