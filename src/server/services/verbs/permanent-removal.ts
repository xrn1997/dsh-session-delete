/** 永久删除的统一入口。版本、计划、执行和清册作用域各自维护内部实现。 */
export { checkPurgeRevision, purgeChanged, groupRevisions, listRevision } from './removal-revision.js'
export * from './removal-plan.js'
export * from './removal-execute.js'
export * from './removal-scope.js'
