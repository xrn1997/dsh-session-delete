/**
 * 批量模块的入口：多选态的呈现件（浮条 / 勾选控件）。选中集本身是场景现场
 * （`state/batch-selection-store.ts`），这一层只管呈现与触发。
 *
 * 外部只 import 本文件；边界由 `eslint.config.ts` 的 boundaries 判据钉住。
 */
export { BatchBar } from './batch-bar.js'
export { BatchPickButton, BatchPickCheckbox } from './batch-select.js'
