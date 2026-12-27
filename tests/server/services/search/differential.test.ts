/**
 * 差分测试：全帧拼接后一次解码，用全量 `findRanges`、`snippetOf` 和数组切片计算预期结果，
 * 对比 P1.1 优化后的流式实现（`walkSessionLog` / `scanBody` / `readPreview` / `findFirstRange`），
 * 证明字节预过滤、`carryChunks` 跨帧拼接、`O(1)` 3 槽预览窗与 `'İ'` 短路在随机与对抗语料下完全等价。
 */
import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { frameRanges } from '../../../../src/server/services/log/zstd-frames.js'
import { walkSessionLog, type SessionRecord } from '../../../../src/server/services/log/session-log.js'
import { BODY_SNIPPET, scanBody, SEARCH_MAX_TEXT_CHARS } from '../../../../src/server/services/search/scan.js'
import { readPreview, type PreviewRead } from '../../../../src/server/services/search/preview.js'
import { contentText, findRanges, snippetOf } from '../../../../src/server/services/trash/search-text.js'
import type { SearchBodyHitWire, SearchPreviewMessageWire } from '../../../../src/shared/wire.js'
import type { SearchScanOutcome } from '../../../../src/server/adapters/ports/search-port.js'
import { pick } from '../../../support/fixture.js'
import { forAll } from '../../../support/prng.js'

function compressMultiFrame(rawUtf8: Buffer, cutPoints: readonly number[], withChecksum: boolean): Buffer {
  const cuts = [0, ...cutPoints.filter((c) => c > 0 && c < rawUtf8.length).sort((a, b) => a - b), rawUtf8.length]
  const opts = withChecksum ? { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } } : {}
  const frames: Buffer[] = []
  for (let i = 0; i + 1 < cuts.length; i += 1) {
    const start = cuts[i] ?? 0
    const end = cuts[i + 1] ?? rawUtf8.length
    if (start === end && frames.length > 0) continue
    frames.push(zlib.zstdCompressSync(rawUtf8.subarray(start, end), opts))
  }
  return Buffer.concat(frames)
}

function naiveDecodeRecords(rawZstd: Buffer): {
  readonly frames: number
  readonly records: SessionRecord[]
  readonly unparsedLines: number
  readonly truncatedTailBytes: number
} {
  const ranges = frameRanges(rawZstd)
  const plainParts = ranges.map((r) => zlib.zstdDecompressSync(rawZstd.subarray(r.start, r.end)))
  const joined = Buffer.concat(plainParts)
  const lastNl = joined.lastIndexOf(0x0a)
  const truncatedTailBytes = lastNl === -1 ? joined.length : joined.length - (lastNl + 1)
  const text = joined.toString('utf8')
  const records: SessionRecord[] = []
  let unparsedLines = 0
  for (const line of text.split('\n')) {
    if (line === '') continue
    try {
      records.push(JSON.parse(line) as SessionRecord)
    } catch {
      unparsedLines += 1
    }
  }
  return { frames: ranges.length, records, unparsedLines, truncatedTailBytes }
}

interface NaiveMessage {
  readonly index: number
  readonly role: 'user' | 'assistant'
  readonly time: number
  readonly text: string
}

function extractNaiveMessages(records: readonly SessionRecord[]): {
  readonly ok: boolean
  readonly messages: NaiveMessage[]
} {
  const messages: NaiveMessage[] = []
  let chars = 0
  for (const r of records) {
    let role: 'user' | 'assistant' | undefined
    let text = ''
    if (r.type === 'user/message' && typeof r.data === 'object' && r.data !== null) {
      const data = r.data as Record<string, unknown>
      const source = data.source as Record<string, unknown> | undefined
      if (source?.kind === 'user') {
        role = 'user'
        text = contentText(data.content)
      }
    } else if (r.type === 'command/run' && typeof r.data === 'object' && r.data !== null) {
      const data = r.data as Record<string, unknown>
      const source = data.source as Record<string, unknown> | undefined
      if (source?.kind === 'user' && data.name === 'goal') {
        role = 'user'
        const args = typeof data.args === 'string' ? data.args.trimEnd() : ''
        text = args === '' || /^\s/.test(args) ? `/goal${args}` : `/goal ${args}`
      }
    } else if (r.type === 'assistant/message' && typeof r.data === 'object' && r.data !== null) {
      const data = r.data as Record<string, unknown>
      if (typeof data.message === 'object' && data.message !== null) {
        const msg = data.message as Record<string, unknown>
        role = 'assistant'
        text = contentText(msg.content)
      }
    }
    if (role === undefined || text === '') continue
    if (chars + text.length > SEARCH_MAX_TEXT_CHARS) return { ok: false, messages: [] }
    chars += text.length
    const time = typeof r.time === 'number' && Number.isFinite(r.time) ? r.time : 0
    messages.push({ index: messages.length, role, time, text })
  }
  return { ok: true, messages }
}

function naiveScanRaw(
  raw: Buffer,
  rowId: string,
  groupId: string,
  query: string,
  afterMessageIndex: number,
  limit: number,
): SearchScanOutcome {
  let decoded: ReturnType<typeof naiveDecodeRecords>
  try {
    decoded = naiveDecodeRecords(raw)
  } catch {
    return { kind: 'skipped', reason: 'unreadable' }
  }
  const extracted = extractNaiveMessages(decoded.records)
  if (!extracted.ok) return { kind: 'skipped', reason: 'too-large' }

  const hits: SearchBodyHitWire[] = []
  let lastHitIndex = -1
  let hasMore = false
  for (const m of extracted.messages) {
    if (m.index <= afterMessageIndex) continue
    const ranges = findRanges(m.text, query)
    if (ranges.length === 0) continue
    if (limit <= 0 || hits.length >= limit) {
      hasMore = true
      break
    }
    const first = ranges[0]
    if (first === undefined) continue
    const snippet = snippetOf(m.text, query, BODY_SNIPPET.before, BODY_SNIPPET.after)
    lastHitIndex = m.index
    hits.push({
      rowId,
      groupId,
      kind: 'body',
      role: m.role,
      time: m.time,
      messageIndex: m.index,
      snippet: snippet.text,
      ranges: snippet.ranges,
      isChild: rowId !== groupId,
    })
  }
  return { kind: 'hits', lastHitIndex, hits, hasMore }
}

function naiveReadPreview(
  raw: Buffer,
  rowId: string,
  groupId: string,
  query: string,
  previewIndex: number,
): PreviewRead {
  let decoded: ReturnType<typeof naiveDecodeRecords>
  try {
    decoded = naiveDecodeRecords(raw)
  } catch {
    return { kind: 'preview-error', reason: 'unreadable' }
  }
  const extracted = extractNaiveMessages(decoded.records)
  if (!extracted.ok) return { kind: 'preview-error', reason: 'too-large' }
  // 一次取全所有命中，再按消息下标裁出邻句。用码点数组直接截取，独立核对流式定位与窗口裁剪。
  const hits = extracted.messages.filter((message) => findRanges(message.text, query).length > 0)
  const hitIndex = hits.findIndex((message) => message.index === previewIndex)
  if (hitIndex < 0) return { kind: 'preview-error', reason: 'bad-index' }
  const messages = extracted.messages
    .slice(Math.max(0, previewIndex - 1), previewIndex + 2)
    .map(({ index, role, time, text }): SearchPreviewMessageWire => {
      const base = { messageIndex: index, role, time }
      if (index !== previewIndex) {
        const prefix = Array.from(text).slice(0, 200).join('')
        const truncated = prefix !== text
        return { ...base, text: truncated ? prefix + '…' : prefix, truncated, isHit: false, ranges: [] }
      }
      const [start, end] = pick(findRanges(text, query), 0)
      const before = Array.from(text.slice(0, start)).slice(-300).join('')
      const after = Array.from(text.slice(end)).slice(0, 300).join('')
      const core = before + text.slice(start, end) + after
      return { ...base, text: core, truncated: core !== text, isHit: true, ranges: findRanges(core, query) }
    })
  return {
    kind: 'preview',
    preview: {
      rowId,
      groupId,
      hitIndex,
      hitCount: hits.length,
      previousHitMessageIndex: hits[hitIndex - 1]?.index ?? null,
      nextHitMessageIndex: hits[hitIndex + 1]?.index ?? null,
      messages,
    },
  }
}

describe('命中预览与扫描共用取消边界', () => {
  const events = Array.from({ length: 24 }, (_, time) => ({
    type: 'user/message',
    time,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: `needle ${time}` }] },
  }))
  const raw = Buffer.concat(events.map((event) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n'))))
  const base = { mode: 'preview', rowId: 'r', groupId: 'g', query: 'needle', previewIndex: 1 } as const
  for (const input of [{ raw }, { events }]) {
    const label = 'events' in input ? '归档事件' : '多帧压缩日志'
    it(`${label}预置取消与中途取消均不交付部分窗口，下一次照常统计所有命中`, () => {
      const task = { ...base, ...input }
      expect(readPreview(task, () => true)).toEqual({ kind: 'cancelled' })
      let checks = 0
      expect(readPreview(task, () => ++checks >= 7)).toEqual({ kind: 'cancelled' })
      expect(checks).toBeLessThan(events.length)
      expect(readPreview(task)).toMatchObject({
        kind: 'preview',
        preview: {
          hitCount: events.length,
          hitIndex: 1,
          previousHitMessageIndex: 0,
          nextHitMessageIndex: 2,
          messages: [
            { messageIndex: 0, isHit: false },
            { messageIndex: 1, isHit: true },
            { messageIndex: 2, isHit: false },
          ],
        },
      })
    })
  }
})

describe('P1.1 differential equivalence against naive oracle', () => {
  it('长消息按码点截取，邻句即使命中也保留开头，翻页跳过未命中的消息', () => {
    const texts = ['needle', '无关消息', '🚀'.repeat(301) + 'needle' + '文'.repeat(301), '🎉'.repeat(201) + 'needle']
    const events = texts.map((text, time) => ({
      type: 'user/message',
      time,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
    }))
    const raw = zlib.zstdCompressSync(Buffer.from(events.map((event) => JSON.stringify(event) + '\n').join('')))
    for (const previewIndex of [0, 1, 2, 3, 4]) {
      const expected = naiveReadPreview(raw, 'row', 'group', 'needle', previewIndex)
      for (const input of [{ events }, { raw }]) {
        expect(
          readPreview({ mode: 'preview', rowId: 'row', groupId: 'group', query: 'needle', previewIndex, ...input }),
        ).toEqual(expected)
      }
    }
  })

  it('matches naive full-decode oracle across randomized multi-frame logs, Unicode edge cases, and limits', () => {
    const tokens = [
      'hello',
      'WORLD',
      'İ',
      'İstanbul',
      'i̇',
      '🚀',
      '中文词',
      'needle',
      'aaaa',
      '  ',
      'alpha-beta',
      '\\u006d',
    ]

    forAll(0x51a7b001, 45, (rng, run) => {
      const lineCount = rng.int(1, 35)
      const lines: string[] = [
        JSON.stringify({ type: 'session', version: 4, id: `s-${run}`, createdAt: 1700000000, cwd: '/tmp' }),
      ]
      for (let i = 0; i < lineCount; i += 1) {
        const roll = rng.next()
        const bodyText = rng.array(() => rng.pick(tokens), 0, 8).join(rng.pick([' ', '', ' / ', '🎉']))
        if (roll < 0.06) {
          // 空行
          lines.push('')
        } else if (roll < 0.11) {
          // 坏 JSON 行
          lines.push('{"type":"user/message","broken":')
        } else if (roll < 0.5) {
          // 噪声工具结果 / 思考行（占大头）
          lines.push(
            JSON.stringify({
              type: rng.pick(['tool/result', 'assistant/thinking', 'system/event']),
              time: 1000 + i,
              data: { output: bodyText },
            }),
          )
        } else if (roll < 0.72) {
          lines.push(
            JSON.stringify({
              type: 'user/message',
              time: 1000 + i,
              data: {
                source: { kind: rng.bool(0.75) ? 'user' : 'injected' },
                content: [{ type: 'text', text: bodyText }],
              },
            }),
          )
        } else if (roll < 0.82) {
          lines.push(
            JSON.stringify({
              type: 'command/run',
              time: 1000 + i,
              data: {
                commandId: `c-${i}`,
                name: rng.bool(0.85) ? 'goal' : 'plan',
                args: rng.bool(0.5) ? ` ${bodyText}` : bodyText,
                source: { kind: rng.bool(0.75) ? 'user' : 'tool' },
              },
            }),
          )
        } else {
          lines.push(
            JSON.stringify({
              type: 'assistant/message',
              time: 1000 + i,
              data: {
                message: {
                  content: [
                    { type: 'text', text: bodyText },
                    { type: 'tool_use', name: 'noop' },
                    { type: 'text', text: rng.bool(0.5) ? `tail-${bodyText}` : '' },
                  ],
                },
              },
            }),
          )
        }
      }

      const joinedText = lines.join('\n') + (rng.bool(0.8) ? '\n' : '')
      const utf8 = Buffer.from(joinedText, 'utf8')
      const frameCuts = rng.array(() => rng.int(1, Math.max(1, utf8.length - 1)), 0, 5)
      const raw = compressMultiFrame(utf8, frameCuts, rng.bool(0.6))

      // 1. 完整 walker 等价性（frames / records / unparsedLines / truncatedTailBytes）
      const expectedWalk = naiveDecodeRecords(raw)
      const actualRecords: SessionRecord[] = []
      const actualStats = walkSessionLog(raw, (record) => {
        actualRecords.push(record)
      })
      expect(actualStats).toEqual({
        frames: expectedWalk.frames,
        records: expectedWalk.records.length,
        unparsedLines: expectedWalk.unparsedLines,
        truncatedTailBytes: expectedWalk.truncatedTailBytes,
      })
      expect(actualRecords).toEqual(expectedWalk.records)

      // 2. scanBody 等价性（含分页 / limit=0 / Unicode 查询）
      const query = rng.pick(['hello', 'world', 'i', 'İ', '🚀', '中文', 'aa', 'needle', 'not-found'])
      const limit = rng.pick([0, 1, 2, 5, 50])
      const afterMessageIndex = rng.pick([-1, 0, 1, 3])
      const rowId = rng.bool(0.7) ? `row-${run}` : `sub-${run}`
      const groupId = `row-${run}`

      const expectedScan = naiveScanRaw(raw, rowId, groupId, query, afterMessageIndex, limit)
      const actualScan = scanBody({
        mode: 'scan',
        rowId,
        groupId,
        raw,
        query,
        afterMessageIndex,
        limit,
      })
      expect(actualScan).toEqual(expectedScan)

      // 3. readPreview 等价性（命中、非命中、越界、边界 -1）
      const probeIndices = [-1, 0, 1, 2]
      if (expectedScan.kind === 'hits' && expectedScan.hits.length > 0) {
        const hitIdx = rng.pick(expectedScan.hits).messageIndex
        probeIndices.push(hitIdx, hitIdx + 1)
      }
      for (const previewIndex of probeIndices) {
        const expectedPreview = naiveReadPreview(raw, rowId, groupId, query, previewIndex)
        const actualPreview = readPreview({
          mode: 'preview',
          rowId,
          groupId,
          raw,
          query,
          previewIndex,
        })
        expect(actualPreview).toEqual(expectedPreview)
      }
    })
  })

  it('handles adversarial multi-frame UTF-8 codepoint splits, huge no-newline frame spans, and \\u / \\/ type escapes', () => {
    // 故意构造 \u006d 逃逸与 \/ 斜杠转义，以及跨越 3 帧的多字节 emoji/中文与无换行长帧。
    const r1 =
      '{"type":"user\\u002fmessage","time":10,"data":{"source":{"kind":"user"},"content":[{"type":"text","text":"前置 🚀🎉 中文 \\u006e\\u0065\\u0065\\u0064\\u006c\\u0065 结尾"}]}}'
    const r2 =
      '{"type":"assistant\\/message","time":20,"data":{"message":{"content":[{"type":"text","text":"İstanbul İİİ needle 🚀"}]}}}'
    const r3 = '{"type":"tool/result","time":30,"data":{"content":"should skip needle"}}'
    const payload = Buffer.from(`${r1}\n${r2}\n${r3}\n`, 'utf8')

    // 找一个刚好落在多字节 UTF-8 字符中间的切点 + 多个跨行切点
    const rocketAt = payload.indexOf('🚀')
    const cuts = [rocketAt + 1, rocketAt + 3, Math.floor(payload.length / 2), Math.floor(payload.length * 0.75)]
    const raw = compressMultiFrame(payload, cuts, true)

    const scanActual = scanBody({
      mode: 'scan',
      rowId: 'g1',
      groupId: 'g1',
      raw,
      query: 'needle',
      afterMessageIndex: -1,
      limit: 10,
    })
    const scanExpected = naiveScanRaw(raw, 'g1', 'g1', 'needle', -1, 10)
    expect(scanActual).toEqual(scanExpected)
    expect(scanActual.kind).toBe('hits')
    if (scanActual.kind === 'hits') {
      expect(scanActual.hits).toHaveLength(2)
    }

    expect(readPreview({ mode: 'preview', rowId: 'g1', groupId: 'g1', raw, query: 'i', previewIndex: 1 })).toEqual(
      naiveReadPreview(raw, 'g1', 'g1', 'i', 1),
    )

    // 整帧无换行的超长单行（拆进 3 帧：中间帧完全没有 '\n'）
    const longSingle = Buffer.from(
      JSON.stringify({
        type: 'user/message',
        time: 99,
        data: {
          source: { kind: 'user' },
          content: [{ type: 'text', text: `${'A'.repeat(200)} needle ${'B'.repeat(200)}` }],
        },
      }) + '\n',
      'utf8',
    )
    const threeFrame = compressMultiFrame(longSingle, [40, 180], false)
    expect(
      scanBody({
        mode: 'scan',
        rowId: 'g2',
        groupId: 'g2',
        raw: threeFrame,
        query: 'needle',
        afterMessageIndex: -1,
        limit: 5,
      }),
    ).toEqual(naiveScanRaw(threeFrame, 'g2', 'g2', 'needle', -1, 5))
  })
})
