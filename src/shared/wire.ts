/**
 * 跨半 wire 契约的**唯一入口**：两半都从这里 import，内部按信封 / 行形状 / 判形分三份实现。
 * 这里是公开面 re-export，不是业务转发壳；值形状只在 `wire-values.ts` / `apply-values.ts` 声明一次。
 */
export * from './errors.js'
export * from './wire-envelope.js'
export * from './wire-rows.js'
export * from './wire-guards.js'
export * from './agent-values.js'
