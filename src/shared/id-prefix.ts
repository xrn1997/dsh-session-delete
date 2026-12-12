/**
 * 会话 ID 前缀筛选的解析规则（两半共用）：逗号 / 中文逗号 / 换行分隔，剥末尾 `*`，去空保序去重。
 * Node 半拿它算命中，浏览器半只用 {@link hasUsableIdPrefix} 判筛选按钮是否有有效条件。
 */
export function parseIdPrefixes(raw: string | undefined): string[] {
  if (raw === undefined) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,，\r\n]+/)) {
    const cleaned = part.trim().replace(/\*+$/, '').trim()
    if (cleaned === '' || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
  }
  return out
}

/** 这段输入是否含至少一个有效前缀。 */
export function hasUsableIdPrefix(raw: string | undefined): boolean {
  return parseIdPrefixes(raw).length > 0
}
