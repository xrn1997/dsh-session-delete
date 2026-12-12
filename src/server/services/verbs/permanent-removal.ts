/**
 * 永久删除的**唯一入口**：计划（`removal-plan.ts`）、执行（`removal-execute.ts`）与清册作用域
 * （`removal-scope.ts`）在这里再导出，调用方只 import 本文件。
 */
export * from './removal-plan.js'
export * from './removal-execute.js'
export * from './removal-scope.js'
