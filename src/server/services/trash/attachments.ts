/**
 * 附件的**唯一入口**：引用 / 路径（`attachment-refs.ts`）、对象与别名（`attachment-store.ts`）、
 * 扫描（`attachment-scan.ts`）、独占计划与执行（`attachment-removal.ts`）、孤儿清理（`attachment-orphans.ts`）、
 * 请求图片缓存（`attachment-cache.ts`）在这里再导出。
 * 两条红线不变：只删 `.dsh` 附件库内证明独占的图片 / 普通文件副本；剩余引用源读不出就整体跳过。
 */
export * from './attachment-refs.js'
export * from './attachment-scan.js'
export * from './attachment-removal.js'
export * from './attachment-orphans.js'
export * from './attachment-cache.js'
