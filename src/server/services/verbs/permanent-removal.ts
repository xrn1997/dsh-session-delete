/** 永久删除的统一入口。版本与计划住 removal-plan，执行住 removal-execute，清空与批驱动住 batch-purge。 */
export * from './removal-plan.js'
export * from './removal-execute.js'
export { runEmptyBatch, type EmptyBatchResult } from './batch-purge.js'
