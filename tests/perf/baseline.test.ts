/**
 * 可复跑的性能基线：只量**同一台机器上的前后对比**，不设绝对预算（CI 机器差异会让绝对阈值变成噪声）。
 *
 * 跑法（默认跳过，避免拖慢 `pnpm test`）：
 *   DSH_PERF=1 pnpm vitest run tests/perf/baseline.test.ts
 *
 * 两格读数：
 * ① 逐帧 walker 的 p50 / p95 与记录数（多帧语料必须逐条读完）；
 * ② `scanRaw` 整条扫描（抽取 + 命中构造）的 p50 / p95。
 * 输出 `PERF {...}` 一行 JSON，前后对比直接取这两个数。worker 的线程行为由 `scripts/verify-worker.ts` 冒烟。
 */
import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { walkSessionLog } from '../../src/server/services/log/session-log.js'
import { scanRaw } from '../../src/server/services/search/scan.js'
import { createMessageExtractor } from '../../src/server/services/trash/search-corpus.js'
import { SEARCH_MAX_TEXT_CHARS } from '../../src/server/services/search/scan.js'

const enabled = process.env.DSH_PERF === '1'
const CHECKSUM = (zlib.constants as Record<string, number>)['ZSTD_c_checksumFlag'] ?? 201

const rec = (value: unknown): string => JSON.stringify(value)

/** 一条带关键词、长度接近真实正文的记录：4 KB 文本让压缩/解压都真正干活，而不是被短行摊薄。 */
function recordAt(index: number): string {
  const text = `第 ${index} 条正文，${'上下文'.repeat(220)}${index % 17 === 0 ? 'needle' : ''}`
  return index % 2 === 0
    ? rec({ type: 'user/message', time: index, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
    : rec({ type: 'assistant/message', time: index, data: { message: { content: [{ type: 'text', text }] } } })
}

/** 多帧语料：每帧带校验位，重建「一段日志多帧边界」的真实形状。 */
function corpusOf(frames: number, perFrame: number): Buffer {
  const parts: Buffer[] = []
  for (let frame = 0; frame < frames; frame++) {
    const lines = [rec({ type: 'session', version: 4, id: `s${frame}`, createdAt: 1, cwd: '/w' })]
    for (let i = 0; i < perFrame; i++) lines.push(recordAt(frame * perFrame + i))
    parts.push(
      zlib.zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'), {
        params: { [CHECKSUM]: 1 },
      }),
    )
  }
  return Buffer.concat(parts)
}

function percentile(samples: readonly number[], ratio: number): number {
  const sorted = [...samples].sort((a, b) => a - b)
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))
  return Number((sorted[at] ?? 0).toFixed(2))
}

function measure(run: () => void, iterations: number): { p50: number; p95: number } {
  for (let i = 0; i < 3; i++) run()
  const samples: number[] = []
  for (let i = 0; i < iterations; i++) {
    const started = performance.now()
    run()
    samples.push(performance.now() - started)
  }
  return { p50: percentile(samples, 0.5), p95: percentile(samples, 0.95) }
}

describe.skipIf(!enabled)('性能基线', () => {
  it('逐帧 walker 读完整份多帧语料，并给出 p50 / p95', () => {
    const raw = corpusOf(80, 50)
    const stats = walkSessionLog(raw, () => {})
    expect(stats.frames).toBe(80)
    expect(stats.records).toBe(80 * 51)

    const walk = measure(() => {
      walkSessionLog(raw, () => {})
    }, 15)
    process.stdout.write(
      `PERF walk ${JSON.stringify({
        corpusBytes: raw.length,
        records: stats.records,
        frames: stats.frames,
        walk,
      })}\n`,
    )
  })

  it('scanRaw 整条扫描的 p50 / p95', () => {
    const raw = corpusOf(40, 50)
    const task = {
      raw,
      rowId: 'perf',
      groupId: 'perf',
      query: 'needle',
      afterMessageIndex: -1,
      limit: 1000,
    }
    const outcome = scanRaw(task)
    expect(outcome.ok).toBe(true)
    expect(outcome.hits.length).toBeGreaterThan(0)
    const timing = measure(() => {
      scanRaw(task)
    }, 10)
    process.stdout.write(
      `PERF scan ${JSON.stringify({ corpusBytes: raw.length, hits: outcome.hits.length, ...timing })}\n`,
    )
  })

  it('命中预览的解码 + 抽取 p50 / p95', () => {
    const raw = corpusOf(40, 50)
    const run = (): number => {
      let count = 0
      const extractor = createMessageExtractor(
        () => {
          count += 1
        },
        { maxChars: SEARCH_MAX_TEXT_CHARS },
      )
      walkSessionLog(raw, (record) => {
        extractor.feed(record)
        if (extractor.isExhausted()) return false
      })
      expect(extractor.finish().ok).toBe(true)
      return count
    }
    const messages = run()
    expect(messages).toBeGreaterThan(0)
    const preview = measure(run, 10)
    process.stdout.write(`PERF preview ${JSON.stringify({ corpusBytes: raw.length, messages, preview })}\n`)
  })
})
