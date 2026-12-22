/**
 * 面板模块的入口：左侧栏那一格（`sidebar.panellist`）的行与面板本体。面板骨架、两档装配线、
 * 清单 DOM 与键盘契约、选择面、两组控制器、详情适配器、拖放与拖入回收站都在这一层的内部实现里
 * （ADR-0060 / ADR-0072）。
 *
 * 外部只 import 本文件——注册处只取行组件与面板组件两颗。边界由 `eslint.config.ts` 的 boundaries 判据钉住。
 */
export { TrashPanelIcon } from './trash-entry.js'
export { TrashPanel } from './trash-panel.js'
export { PurgeToolview } from './purge-toolview.js'
