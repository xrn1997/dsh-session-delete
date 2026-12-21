/** 属性选择器里安全嵌入一个值：优先原生 `CSS.escape`，缺席环境（jsdom）按引号 / 反斜杠兜底。 */
export function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value)
  return value.replace(/["\\]/gu, '\\$&')
}
