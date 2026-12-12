/**
 * 维护与可调项模块的入口（住回收站主面板「维护」档）：
 *
 * 外部只 import 本文件——目录内部怎么分（左栏导航 / 维护四项工作区 / 可调项 / 状态机与远程 glue）
 * 是这一层的实现细节；边界由 `eslint.config.ts` 的 boundaries 判据钉住。
 */
export { MaintenanceView } from './maintenance-settings.js'
export { useMaintenancePanel, type MaintenanceDeps } from './use-maintenance.js'
