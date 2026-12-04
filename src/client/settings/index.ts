/**
 * 插件设置页模块的入口：`plugins.bundle.config` 那一格的两张卡（上「可调项」、下「维护」，ADR-0043 决定 4）。
 *
 * 外部只 import 本文件——目录内部怎么分（卡片壳 / 两张卡的呈现 / 维护状态机与远程 glue）是这一层的
 * 实现细节；边界由 `tests/dependency-direction.test.ts` 钉住。槽位视图守卫（`summary` 不画）也跟着
 * 主体走，不留给注册处再判一次。
 */
export { SettingsCards } from './settings-cards.js'
