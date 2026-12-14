/**
 * 宿主 `isNativeConfigSchema` 的本地窄镜像（`@deepseek-ai/dsh-app-boot` 的原文）：
 * `Symbol.for('schemastery') === true` + `type` 是字符串 + `meta` 是非 null 对象。
 *
 * 包形门（`check-package`）看源码导出，打包门（`verify-pack`）看构建产物；两处必须是同一把尺——
 * 各写一份时，一边宽一边严会让「有 Config」的产物在宿主投影里回 `unsupported`。
 */
export function isNativeConfig(value: unknown): boolean {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false
  const meta = Reflect.get(value, 'meta')
  return (
    Reflect.get(value, Symbol.for('schemastery')) === true &&
    typeof Reflect.get(value, 'type') === 'string' &&
    meta !== null &&
    typeof meta === 'object'
  )
}
