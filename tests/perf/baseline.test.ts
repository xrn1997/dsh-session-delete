/**
 * 可复跑的性能基线：只量**同一台机器上的前后对比**，不设绝对预算（CI 机器差异会让绝对阈值变成噪声）。
 *
 * 跑法（默认跳过，避免拖慢 `pnpm test`）：
 *   DSH_PERF=1 pnpm vitest run tests/perf/baseline.test.ts
 *
 * 每格读数以 `PERF {...}` 一行 JSON 输出（walker / 扫描 / 预览 / 附件 / 批量 / 客户端选择等），
 * 前后对比取同机同卷的 p50 / p95；个别格另带功能断言（附件字节数、去重条数等）。
 * worker 的线程行为由 `scripts/verify-worker.ts` 冒烟。
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { walkSessionLog } from '../../src/server/services/log/session-log.js'
import { scanBody, SEARCH_MAX_TEXT_CHARS } from '../../src/server/services/search/scan.js'
import { readPreview } from '../../src/server/services/search/preview.js'
import { createMessageExtractor } from '../../src/server/services/trash/search-corpus.js'
import { normalizeParentIds } from '../../src/server/adapters/ports/host-identity-port.js'
import { createBatchSelectionScene } from '../../src/client/state/batch-selection-store.js'
import { readAttachmentResponse } from '../../src/server/routes/attachment.js'
import { executeRemoval } from '../../src/server/services/verbs/removal-execute.js'
import { createFakeDeps } from '../support/fake-deps.js'
import { PARAMS, ROUTES } from '../../src/shared/routes.js'
import { createWorld, okValue } from '../integration/server/support/api.js'
import {
  PROJECT_DIR,
  imageIdOf,
  pathExists,
  seedFile,
  seedImage,
  seedSession,
  sessionLogLines,
  zstdFrame,
} from '../integration/server/support/world.js'
import { WIRE_VALUE_GUARDS } from '../../src/shared/wire.js'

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

/** 真实 Agent 日志分布：85% tool/result + usage 噪声，15% user/assistant 消息。 */
function realisticCorpusOf(frames: number, perFrame: number): Buffer {
  const parts: Buffer[] = []
  const noisePayload = '工具输出上下文'.repeat(260)
  for (let frame = 0; frame < frames; frame++) {
    const lines = [rec({ type: 'session', version: 4, id: `r${frame}`, createdAt: 1, cwd: '/w' })]
    for (let i = 0; i < perFrame; i++) {
      const idx = frame * perFrame + i
      if (idx % 20 < 17) {
        lines.push(
          rec({
            type: 'tool/result',
            time: idx,
            data: { tool: 'read_file', output: `${noisePayload}${idx}` },
          }),
        )
      } else {
        lines.push(recordAt(idx))
      }
    }
    parts.push(
      zlib.zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'), {
        params: { [CHECKSUM]: 1 },
      }),
    )
  }
  return Buffer.concat(parts)
}

/** 混合 `'İ'` 变长小写语料，测快/慢路径对零命中与多命中的开销。 */
function unicodeCorpusOf(count: number): Buffer {
  const lines = [rec({ type: 'session', version: 4, id: 'uni', createdAt: 1, cwd: '/w' })]
  for (let i = 0; i < count; i++) {
    const prefix = 'İ'.repeat(8)
    const body = `${prefix} ${'数据上下文'.repeat(80)} ${i % 25 === 0 ? 'needle' : 'plain'}`
    lines.push(
      rec({
        type: 'user/message',
        time: i,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: body }] },
      }),
    )
  }
  return zlib.zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'), {
    params: { [CHECKSUM]: 1 },
  })
}

function measureWithHeap(run: () => void, iterations: number): { p50: number; p95: number; heapDeltaKB: number } {
  for (let i = 0; i < 2; i++) run()
  const beforeHeap = process.memoryUsage().heapUsed
  const samples: number[] = []
  for (let i = 0; i < iterations; i++) {
    const started = performance.now()
    run()
    samples.push(performance.now() - started)
  }
  const afterHeap = process.memoryUsage().heapUsed
  return {
    p50: percentile(samples, 0.5),
    p95: percentile(samples, 0.95),
    heapDeltaKB: Math.round((afterHeap - beforeHeap) / 1024),
  }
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

  it('scanBody 整条扫描的 p50 / p95', () => {
    const raw = corpusOf(40, 50)
    const task = {
      mode: 'scan' as const,
      raw,
      rowId: 'perf',
      groupId: 'perf',
      query: 'needle',
      afterMessageIndex: -1,
      limit: 1000,
    }
    const outcome = scanBody(task)
    expect(outcome.kind).toBe('hits')
    if (outcome.kind !== 'hits') throw new Error('expected hits')
    expect(outcome.hits.length).toBeGreaterThan(0)
    const timing = measure(() => {
      scanBody(task)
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
        return extractor.isExhausted() ? false : undefined
      })
      expect(extractor.finish().ok).toBe(true)
      return count
    }
    const messages = run()
    expect(messages).toBeGreaterThan(0)
    const preview = measure(run, 10)
    process.stdout.write(`PERF preview ${JSON.stringify({ corpusBytes: raw.length, messages, preview })}\n`)
  })

  it('B1 realistic: 85% 非消息噪声语料扫描', () => {
    const raw = realisticCorpusOf(60, 100)
    const task = {
      mode: 'scan' as const,
      raw,
      rowId: 'b1',
      groupId: 'b1',
      query: 'needle',
      afterMessageIndex: -1,
      limit: 1000,
    }
    const outcome = scanBody(task)
    expect(outcome.kind).toBe('hits')
    if (outcome.kind !== 'hits') throw new Error('expected hits')
    const timing = measure(() => {
      scanBody(task)
    }, 8)
    process.stdout.write(
      `PERF B1-walk-realistic ${JSON.stringify({ corpusBytes: raw.length, hits: outcome.hits.length, ...timing })}\n`,
    )
  })

  it('B2 unicode: 含 İ 变长小写零命中与命中扫描', () => {
    const raw = unicodeCorpusOf(2000)
    const missTask = {
      mode: 'scan' as const,
      raw,
      rowId: 'b2m',
      groupId: 'b2m',
      query: 'notfoundxyz',
      afterMessageIndex: -1,
      limit: 1000,
    }
    const hitTask = {
      mode: 'scan' as const,
      raw,
      rowId: 'b2h',
      groupId: 'b2h',
      query: 'needle',
      afterMessageIndex: -1,
      limit: 1000,
    }
    const miss = measure(() => {
      scanBody(missTask)
    }, 6)
    const hit = measure(() => {
      scanBody(hitTask)
    }, 6)
    process.stdout.write(`PERF B2-scan-unicode ${JSON.stringify({ miss, hit })}\n`)
  })

  it('B3 preview-memory: 10,000 消息末尾命中预览耗时与堆增量', () => {
    const lines = [rec({ type: 'session', version: 4, id: 'b3', createdAt: 1, cwd: '/w' })]
    const total = 10000
    for (let i = 0; i < total; i++) {
      const text = `msg-${i} ${'填充文本'.repeat(120)}${i === total - 5 ? ' target-needle' : ''}`
      lines.push(
        rec({ type: 'user/message', time: i, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }),
      )
    }
    const raw = zlib.zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'), {
      params: { [CHECKSUM]: 1 },
    })
    const result = measureWithHeap(() => {
      const res = readPreview({
        mode: 'preview',
        raw,
        rowId: 'b3',
        groupId: 'b3',
        query: 'target-needle',
        previewIndex: total - 5,
      })
      expect(res.kind).toBe('preview')
    }, 5)
    process.stdout.write(`PERF B3-preview-memory ${JSON.stringify(result)}\n`)
  })

  it('B4 attachment-copy: 32 MiB 二进制附件流式读与响应封装', async () => {
    const size = 32 * 1024 * 1024
    const chunk = new Uint8Array(64 * 1024)
    chunk.fill(0x41)
    const chunkCount = size / chunk.length
    const id = `sha256:${'a'.repeat(64)}`
    const { deps } = createFakeDeps({
      config: { maxAttachmentBytes: 64 * 1024 * 1024, orphanPreviewLimit: 50, maxJsonRefBytes: 4 * 1024 * 1024 },
      attachments: {
        available: () => true,
        readImage: async () => {
          throw new Error('unused')
        },
        async *readFileStream() {
          for (let i = 0; i < chunkCount; i++) yield chunk
        },
      },
    })
    const query = new URLSearchParams({
      [PARAMS.attachmentId]: id,
      [PARAMS.attachmentKind]: 'file',
      [PARAMS.attachmentBytes]: String(size),
      [PARAMS.attachmentName]: 'big.bin',
    })
    const samples: number[] = []
    for (let i = 0; i < 4; i++) {
      const t0 = performance.now()
      const res = await readAttachmentResponse(deps, query)
      const wire = Buffer.isBuffer(res.body) ? res.body : Buffer.from(await new Response(res.body).arrayBuffer())
      expect(wire.byteLength).toBe(size)
      if (i > 0) samples.push(performance.now() - t0)
    }
    process.stdout.write(
      `PERF B4-attachment-copy ${JSON.stringify({ bytes: size, p50: percentile(samples, 0.5), p95: percentile(samples, 0.95) })}\n`,
    )
  })

  it('B5 batch-purge-cache: 512 条提交对 dropProjectionCache 的调用次数', async () => {
    const count = 512
    const seed = Array.from({ length: count }, (_, i) => ({
      id: `20260101T000000Z-s${i}`,
      sessionId: `s${i}`,
      projectDir: '--p--',
      workspaceId: '',
      wasArchived: false,
      deletedAt: 1,
      title: `T${i}`,
      sizeBytes: 10,
    }))
    const { deps, host } = createFakeDeps({ seed })
    const plan = {
      kind: 'trash' as const,
      trash: seed.map((entry) => ({ entry, dir: `/h/session-trash/${entry.id}`, present: false, bytes: 0 })),
      members: [],
      unarchive: [],
      attachmentDirs: [],
      bytes: 0,
    }
    const t0 = performance.now()
    const stats = await executeRemoval(deps, plan)
    const ms = Number((performance.now() - t0).toFixed(2))
    expect(stats.removed).toBe(count)
    const dropCalls = host.dropProjectionCache.mock.calls.length
    process.stdout.write(`PERF B5-batch-purge-cache ${JSON.stringify({ count, dropCalls, ms })}\n`)
  })

  it('B6 quadratic-ports: 5000 条 ID 去重', () => {
    const ids = Array.from({ length: 5000 }, (_, i) => `session-${i % 2500}`)
    const timing = measure(() => {
      const out = normalizeParentIds(ids)
      expect(out.length).toBe(2500)
    }, 10)
    process.stdout.write(`PERF B6-quadratic-ports ${JSON.stringify(timing)}\n`)
  })

  it('B7 client-selection-progress: 500 行批量选择更新', () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({ sessionId: `s-${i}`, title: `T ${i}` }))
    const timing = measure(() => {
      const scene = createBatchSelectionScene()
      scene.enter()
      for (const row of rows) scene.toggle(row)
      expect(scene.picks().length).toBe(500)
    }, 10)
    process.stdout.write(`PERF B7-client-selection ${JSON.stringify(timing)}\n`)
  })

  it('B8 孤儿附件：外部归档引用保护下的检查、清理和重查', async () => {
    const w = await createWorld({ host: { corpus: [], live: () => false } })
    try {
      const logs = 160
      const shared = imageIdOf('shared')
      const kept = await seedImage(w.home, shared)
      for (let i = 0; i < logs; i++) {
        const sessionId = `session-ext-${i}`
        await seedFile(
          join(w.home, 'sessions-archive', '--p--', sessionId, 'session.v4.jsonl.zstd'),
          zstdFrame(sessionLogLines({ sessionId, images: i === logs - 1 ? [shared] : [], text: 'x'.repeat(8000) })),
        )
      }
      const check: number[] = []
      const clean: number[] = []
      const recheck: number[] = []
      for (let i = 0; i < 6; i++) {
        await seedImage(w.home, imageIdOf('orphan'))
        const start = performance.now()
        const report = okValue(await w.request(ROUTES.attachmentOrphans.path))
        const checked = performance.now()
        const result = okValue(await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} }))
        const cleaned = performance.now()
        const after = okValue(await w.request(ROUTES.attachmentOrphans.path))
        const end = performance.now()
        expect(report).toMatchObject({ count: 1 })
        expect(result).toMatchObject({ removed: 1, failed: 0 })
        expect(after).toMatchObject({ count: 0 })
        expect(await pathExists(kept)).toBe(true)
        if (i === 0) continue
        check.push(checked - start)
        clean.push(cleaned - checked)
        recheck.push(end - cleaned)
      }
      const p50 = { check: percentile(check, 0.5), clean: percentile(clean, 0.5), recheck: percentile(recheck, 0.5) }
      process.stdout.write(`PERF B8-orphan-attachments ${JSON.stringify({ logs, p50 })}\n`)
    } finally {
      await w.cleanup()
    }
  }, 30_000)

  it('B9 摘要逐份复查：大型外部归档与多 profile 下清理 189 份摘要的耗时', async () => {
    const w = await createWorld({ host: { corpus: [], live: () => false } })
    try {
      for (const name of ['desktop', 'web', 'work', 'tablet']) {
        await seedFile(join(w.home, 'profiles', name, 'package.json'), JSON.stringify({ dependencies: {} }))
        await mkdir(join(w.home, 'profiles', name, 'node_modules'), { recursive: true })
      }
      const externalLogs = 200
      for (let i = 0; i < externalLogs; i++) {
        const sessionId = `session-ext-${i}`
        await seedFile(
          join(w.home, 'sessions-archive', '--p--', sessionId, 'session.v4.jsonl.zstd'),
          zstdFrame(sessionLogLines({ sessionId })),
        )
      }
      for (let p = 0; p < 10; p++) {
        for (let s = 0; s < 10; s++) {
          await seedSession(w.home, { sessionId: `session-host-${p}-${s}`, projectDir: `--proj-${p}--` })
        }
      }
      const parts = Array.from({ length: 190 }, (_, i) => `session-seg-${i}`)
      await seedFile(
        join(w.home, 'bot', 'state.json'),
        JSON.stringify({
          version: 1,
          bots: { demo: { segments: parts.slice(0, -1).map((sessionId) => ({ sessionId })), sessionId: parts[189] } },
        }),
      )
      const notesDir = join(w.home, 'bot', 'segment-notes')
      await mkdir(notesDir, { recursive: true })
      for (const id of parts.slice(0, -1)) await writeFile(join(notesDir, `${id}.md`), 'handoff-note')

      const t0 = performance.now()
      const report = okValue(await w.request(ROUTES.integrations.path))
      const tInspect = performance.now()
      if (!WIRE_VALUE_GUARDS.integrations(report)) throw new Error('invalid integrations')
      const plan = report.sources.flatMap((s) => s.groups).find((g) => g.segmentNotes)?.segmentNotes
      expect(plan).toMatchObject({ count: 189 })
      const cleaned = okValue(
        await w.request(ROUTES.cleanSegmentNotes.path, {
          method: 'POST',
          body: { groupId: plan?.groupId, revision: plan?.revision },
        }),
      )
      const tClean = performance.now()
      expect(cleaned).toMatchObject({ removed: 189 })
      process.stdout.write(
        `PERF B9-segment-notes-large ${JSON.stringify({
          externalLogs,
          notes: 189,
          inspectMs: Number((tInspect - t0).toFixed(2)),
          cleanMs: Number((tClean - tInspect).toFixed(2)),
        })}\n`,
      )
    } finally {
      await w.cleanup()
    }
  }, 60_000)

  it('B10 批量移入回滚：多 profile 与第三方索引下 256 条移入失败回滚耗时', async () => {
    const count = 256
    const ids = Array.from({ length: count }, (_, i) => `session-batch-${i}`)
    const w = await createWorld({
      host: {
        corpus: ids.map((sessionId) => ({ sessionId, projectDir: PROJECT_DIR, subagent: false })),
        projectDirOf: PROJECT_DIR,
        members: {},
      },
    })
    try {
      for (const name of ['desktop', 'web', 'work', 'tablet']) {
        await seedFile(join(w.home, 'profiles', name, 'package.json'), JSON.stringify({ dependencies: {} }))
        await mkdir(join(w.home, 'profiles', name, 'node_modules'), { recursive: true })
      }
      const instance = join(w.home, 'plugins-data/aurabot/canvas/data/instances/7ce74651-a359-4288-abcd-fa755df02f3a')
      await seedFile(join(instance, 'owner.json'), JSON.stringify({ packageName: '@aurabot-plugin/chat' }))
      await seedFile(join(instance, 'data/sessions.json'), JSON.stringify({ chats: { room: { sessionId: 'other' } } }))
      await Promise.all(ids.map((sessionId) => seedSession(w.home, { sessionId, projectDir: PROJECT_DIR })))
      vi.spyOn(w.manifest, 'addMany').mockRejectedValueOnce(new Error('flush failed'))
      const t0 = performance.now()
      const result = await w.apply('delete', ids)
      const ms = Number((performance.now() - t0).toFixed(2))
      expect(result.every((r) => !r.ok)).toBe(true)
      process.stdout.write(`PERF B10-batch-rollback-256 ${JSON.stringify({ count, ms })}\n`)
    } finally {
      await w.cleanup()
    }
  }, 60_000)
})
