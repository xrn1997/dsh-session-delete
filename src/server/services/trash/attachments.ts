/**
 * 附件的**唯一入口**：引用 / 路径（`attachment-refs.ts`）、扫描（`attachment-scan.ts`）、
 * 独占计划与执行（`attachment-removal.ts`）、孤儿清理（`attachment-orphans.ts`）在这里再导出。
 * 两条红线不变：只删 `.dsh/attachments/v1/objects` 下的图片副本；剩余引用源读不出就整体跳过。
 */
export * from './attachment-refs.js'
export * from './attachment-scan.js'
export * from './attachment-removal.js'
export * from './attachment-orphans.js'
