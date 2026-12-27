/**
 * 检索的**纯函数层**：查询归一、区间查找、开窗/摘要、游标编解码。零 I/O、不碰 deps——编排在 `src/server/services/verbs/search.ts`。
 *
 * 三条口径都不是口味：
 * ① **字面子串，不解析正则**：用户输入 `.*` 就该找那两个字面字符，不能变成模式（也不用正则去实现，省得转义漏一处就成漏洞）。
 * ② **不重叠**：`aaaa` 里找 `aa` 是两处，不是三处——重叠区段会让高亮切出互相吞并的片段，且「N 处」失去基数。
 * ③ **开窗按码点、高亮区间按 UTF-16 码元**：切窗不能切坏代理对（emoji），而 `ranges` 的坐标要在**切好的那一串**上重算，
 *    两套坐标混用就是高亮错位——所以这里从不搬运下标，只重算。
 */
/** 检索范围唯一名单住无 zod 依赖的叶子（worker 入口也吃这一格，不把整层契约拖进线程）。 */
import { SEARCH_SCOPES, type SearchScopeWire } from '../../../shared/search-scope.js'
import { bareSessionId } from '../domain/closure.js'

/** 一处命中：`[start, end)`，UTF-16 码元下标（JS 字符串下标，客户端可直接 `slice`）。 */
export type SearchRange = readonly [start: number, end: number]

/** 一段被切过的文本：内容、在**这段内容上**重算的高亮区间、以及「有没有被切」。 */
export interface SlicedText {
  readonly text: string
  readonly ranges: readonly SearchRange[]
  readonly truncated: boolean
}

/** 归一查询串：`trim` 后小写。空串（含全空白）回 `undefined`——那不是一次检索。 */
export function normalizeQuery(raw: string): string | undefined {
  const normalized = raw.trim().toLowerCase()
  return normalized === '' ? undefined : normalized
}

/** 会话 id 片段检索的有效长度下限（按 bare 形状）：1 个十六进制字符会横扫整个回收站。 */
const SESSION_ID_QUERY_MIN = 4

/**
 * 会话 id 的命中判定：返回要在 id 上高亮的针（不一定等于查询串），无命中回 `undefined`。
 *
 * 宿主会话 id 有两种写法（普通会话的 `session-<uuid>`、子代理的裸 `<uuid>`）：直接在整串上做子串匹配
 * 会让 `session`、`s` 命中每一条会话，检索结果被 id 命中淹没。所以两边都按 `bareSessionId` 归一后再比，
 * 并要求有效针不少于 {@link SESSION_ID_QUERY_MIN} 个字符；完整 id 相等（归一等后）不受下限约束。
 */
export function sessionIdNeedleOf(sessionId: string, query: string): string | undefined {
  const normalized = query.toLowerCase()
  const needle = bareSessionId(normalized)
  if (needle === '') return undefined
  const haystack = sessionId.toLowerCase()
  const core = bareSessionId(haystack)
  if (!core.includes(needle)) return undefined
  if (needle !== core && needle.length < SESSION_ID_QUERY_MIN) return undefined
  // 原文里能直接找到查询串就高亮整串；否则（查询带 `session-`、id 没有）只高亮有效针。
  return haystack.includes(normalized) ? normalized : needle
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function splitsSurrogatePair(text: string, start: number, end: number): boolean {
  if (start > 0 && isHighSurrogate(text.charCodeAt(start - 1)) && isLowSurrogate(text.charCodeAt(start))) {
    return true
  }
  if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    return true
  }
  return false
}

function slowFirstOrAllRanges(text: string, needle: string, haystack: string, firstOnly: boolean): SearchRange[] {
  // 零命中先于逐码点建映射数组短路：99%+ 不命中的带 'İ' 消息零额外数组分配。
  if (haystack.indexOf(needle) < 0) return []
  const unitStart: number[] = []
  const unitEnd: number[] = []
  const parts: string[] = []
  let origPos = 0
  for (const cp of text) {
    const nextOrig = origPos + cp.length
    const lowered = cp.toLowerCase()
    parts.push(lowered)
    for (let i = 0; i < lowered.length; i += 1) {
      unitStart.push(origPos)
      unitEnd.push(nextOrig)
    }
    origPos = nextOrig
  }
  const mappedHaystack = haystack.length === unitStart.length ? haystack : parts.join('')
  const ranges: SearchRange[] = []
  let from = 0
  for (;;) {
    const at = mappedHaystack.indexOf(needle, from)
    if (at < 0) return ranges
    const endAt = at + needle.length - 1
    const startOffset = unitStart[at]
    const endOffset = unitEnd[endAt]
    const startsAtBoundary = at === 0 || startOffset !== unitStart[at - 1]
    const endsAtBoundary = endAt + 1 === mappedHaystack.length || unitStart[endAt + 1] !== unitStart[endAt]
    if (startsAtBoundary && endsAtBoundary && startOffset !== undefined && endOffset !== undefined) {
      ranges.push([startOffset, endOffset])
      if (firstOnly) return ranges
      from = at + needle.length
    } else {
      from = at + 1
    }
  }
}

/** 找第一处命中（O(1) 提前结束，不扫描全串）；无命中回 `undefined`。 */
export function findFirstRange(text: string, query: string): SearchRange | undefined {
  const needle = query.toLowerCase()
  if (needle === '') return undefined
  const haystack = text.toLowerCase()
  if (haystack.length === text.length) {
    let from = 0
    for (;;) {
      const at = haystack.indexOf(needle, from)
      if (at < 0) return undefined
      const end = at + needle.length
      if (splitsSurrogatePair(text, at, end)) {
        from = at + 1
        continue
      }
      return [at, end]
    }
  }
  return slowFirstOrAllRanges(text, needle, haystack, true)[0]
}

/** 在 `text` 里找 `query` 的全部出现（大小写不敏感、字面、不重叠），按出现序。 */
export function findRanges(text: string, query: string): SearchRange[] {
  const needle = query.toLowerCase()
  if (needle === '') return []
  const haystack = text.toLowerCase()
  // 常见情形：小写化不改长度，下标可直接用。少数语言（如 `İ`）小写后会变长，那时下标不属于原文，
  // 退回逐码点建小写映射——匹配必须起止在原文字符边界上。
  if (haystack.length === text.length) {
    const ranges: SearchRange[] = []
    let from = 0
    for (;;) {
      const at = haystack.indexOf(needle, from)
      if (at < 0) return ranges
      const end = at + needle.length
      if (splitsSurrogatePair(text, at, end)) {
        from = at + 1
        continue
      }
      ranges.push([at, end])
      from = end
    }
  }
  return slowFirstOrAllRanges(text, needle, haystack, false)
}

function takeCodePointsFromStart(s: string, count: number): { readonly text: string; readonly truncated: boolean } {
  if (count <= 0) return { text: '', truncated: s.length > 0 }
  let end = 0
  let taken = 0
  for (const cp of s) {
    if (taken >= count) return { text: s.slice(0, end), truncated: true }
    end += cp.length
    taken += 1
  }
  return { text: s, truncated: false }
}

function takeCodePointsFromEnd(s: string, count: number): { readonly text: string; readonly truncated: boolean } {
  if (count <= 0) return { text: '', truncated: s.length > 0 }
  // 每个码点最多占 2 个 UTF-16 码元；多留 2 格并跳过可能落在低代理对上的起点，避免全量拆分超长文本。
  let rawStart = Math.max(0, s.length - count * 2 - 2)
  if (rawStart > 0 && s.charCodeAt(rawStart) >= 0xdc00 && s.charCodeAt(rawStart) <= 0xdfff) {
    rawStart += 1
  }
  const tail = Array.from(s.slice(rawStart))
  if (tail.length <= count) return { text: s.slice(rawStart), truncated: rawStart > 0 }
  return { text: tail.slice(-count).join(''), truncated: true }
}

/**
 * 码点窗口切片：以给定首处命中（或无命中）为中心，前后各留 `before` / `after` 个码点。
 */
function sliceAroundFirst(
  text: string,
  first: SearchRange | undefined,
  before: number,
  after: number,
): { readonly core: string; readonly headTruncated: boolean; readonly tailTruncated: boolean } {
  const safeBefore = Math.max(0, before)
  const safeAfter = Math.max(0, after)
  if (first === undefined) {
    const head = takeCodePointsFromStart(text, safeBefore + safeAfter)
    return { core: head.text, headTruncated: false, tailTruncated: head.truncated }
  }
  const prefix = takeCodePointsFromEnd(text.slice(0, first[0]), safeBefore)
  const match = text.slice(first[0], first[1])
  const suffix = takeCodePointsFromStart(text.slice(first[1]), safeAfter)
  return {
    core: `${prefix.text}${match}${suffix.text}`,
    headTruncated: prefix.truncated,
    tailTruncated: suffix.truncated,
  }
}

/** 以命为中心开窗，两端**不补省略号**（命中消息用：省略号会被误读成正文本身有截断标记）。 */
export function windowOf(text: string, query: string, before: number, after: number): SlicedText {
  const { core, headTruncated, tailTruncated } = sliceAroundFirst(text, findFirstRange(text, query), before, after)
  return { text: core, ranges: findRanges(core, query), truncated: headTruncated || tailTruncated }
}

/** 摘要：给定已定位的首处命中 {@link SearchRange}（避免在整条长消息上重跑第二遍 `findFirstRange`）。 */
export function snippetOfFirst(
  text: string,
  query: string,
  first: SearchRange | undefined,
  before: number,
  after: number,
): SlicedText {
  const { core, headTruncated, tailTruncated } = sliceAroundFirst(text, first, before, after)
  const coreRanges = findRanges(core, query)
  const head = headTruncated ? '…' : ''
  const tail = tailTruncated ? '…' : ''
  const offset = head.length
  const ranges =
    offset === 0 ? coreRanges : coreRanges.map(([start, end]): SearchRange => [start + offset, end + offset])
  return { text: `${head}${core}${tail}`, ranges, truncated: headTruncated || tailTruncated }
}

/** 摘要：与 {@link windowOf} 同一刀，但两端被切时补 `…`；区间先在正文核心上算出再按前缀长度平移，不误高亮合成省略号。 */
export function snippetOf(text: string, query: string, before: number, after: number): SlicedText {
  return snippetOfFirst(text, query, findFirstRange(text, query), before, after)
}

/** v1 缺少有序语料摘要，只能提示重新检索。v2 同时核对成员和扫描顺序。 */
export type SearchCursor = {
  readonly scope: SearchScopeWire
  readonly queryHash: string
  /** 实际命中的行 id（回收站条目 id / 归档 sessionId）——不是组根 id。 */
  readonly rowId: string
  /** 该行内已经扫到的消息下标；下一页从它的下一条继续。-1 = 从这条会话的第一条消息开始。 */
  readonly messageIndex: number
  /** 语料变动时仍按出页时的总数报告，避免混用两次检索的进度。 */
  readonly total: number
} & ({ readonly v: 1 } | { readonly v: 2; readonly revision: string })

/** 查询串的稳定短哈希（FNV-1a 32 位）：游标只认同一次查询，防跨查询串页。 */
export function hashQuery(query: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < query.length; index += 1) {
    hash ^= query.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** 游标 → 不透明串（base64url 的 JSON）。 */
export function encodeCursor(cursor: SearchCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

/** 不透明串 → 游标；畸形、版本不符、字段不合法一律 `undefined`，绝不抛（请求面据此回 400）。 */
export function decodeCursor(raw: string): SearchCursor | undefined {
  if (raw === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const candidate = parsed as Record<string, unknown>
  if (candidate.v !== 1 && candidate.v !== 2) return undefined
  const scope = SEARCH_SCOPES.find((candidateScope) => candidateScope === candidate.scope)
  if (scope === undefined) return undefined
  if (typeof candidate.queryHash !== 'string' || candidate.queryHash === '') return undefined
  if (typeof candidate.rowId !== 'string' || candidate.rowId === '') return undefined
  const messageIndex = candidate.messageIndex
  if (typeof messageIndex !== 'number' || !Number.isInteger(messageIndex) || messageIndex < -1) return undefined
  const total = candidate.total
  if (typeof total !== 'number' || !Number.isInteger(total) || total < 0) return undefined
  const fields = { scope, queryHash: candidate.queryHash, rowId: candidate.rowId, messageIndex, total }
  if (candidate.v === 1) return { v: 1, ...fields }
  const revision = candidate.revision
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/u.test(revision)) return undefined
  return { v: 2, ...fields, revision }
}

/* ------------------------------------------------------------------ *
 * 正文抽取：用户 / 系统 / 压缩 / 工具结果共用的那一支
 * ------------------------------------------------------------------ */

export function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  let out = ''
  let hasPart = false
  for (const raw of content) {
    if (raw === null || typeof raw !== 'object') continue
    const part = raw as Record<string, unknown>
    if (part.type !== 'text' || typeof part.text !== 'string') continue
    out = hasPart ? `${out}\n${part.text}` : part.text
    hasPart = true
  }
  return out.trim()
}

/** 宿主把命令行当用户输入气泡展示的命令（目前仅 `/goal`）：`args` 就是提问本身，宿主不会再写一条 `user/message`。
 *  `/plan <message>` 的正文由宿主另行写入 `user/message`（source.kind user），命令行本身只是模式开关——若也立用户块，
 *  提问目录与检索会一句提问出两条。其余内置命令只是控制行。 */
const USER_PROMPT_COMMANDS: ReadonlySet<string> = new Set(['goal'])

/**
 * `command/run` 里用户敲的提问命令行：`args` 是宿主 `parseCommand` 的 verbatim rawInput（已含分隔空白），
 * 与宿主命令输入视图同一拼法。只收 `source.kind === 'user'` 且属于提问类命令，其余返回空串。
 */
export function userPromptCommandText(data: unknown): string {
  if (typeof data !== 'object' || data === null) return ''
  const record = data as Record<string, unknown>
  const source = record.source
  if (typeof source !== 'object' || source === null) return ''
  if ((source as Record<string, unknown>).kind !== 'user') return ''
  const name = record.name
  if (typeof name !== 'string' || !USER_PROMPT_COMMANDS.has(name)) return ''
  const args = typeof record.args === 'string' ? record.args.trimEnd() : ''
  const separator = args === '' || /^\s/.test(args) ? '' : ' '
  return `/${name}${separator}${args}`
}
