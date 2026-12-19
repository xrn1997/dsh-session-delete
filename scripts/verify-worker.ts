#!/usr/bin/env node
/**
 * 检索 worker 产物冒烟：`lib/search-worker.js` 是独立入口的构建产物，单测里的假 worker 覆盖不到它。
 * 这里真起一个线程，走一遍 `ready → scan → scan-result`，证明产物存在、协议对得上、命中能回来、
 * 取消位能在批边界停下。由 `pnpm gates` 在 `build` 之后调用（产物要先建出来）。
 */
import { existsSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const WORKER = fileURLToPath(new URL('../lib/search-worker.js', import.meta.url))
const TIMEOUT_MS = 10_000

interface Outcome {
  readonly kind: string
  readonly hits?: readonly { readonly snippet: string }[]
  readonly preview?: { readonly hitCount: number; readonly messages: readonly { readonly isHit: boolean }[] }
}

function fail(message: string): never {
  console.error(`worker 冒烟失败：${message}`)
  process.exit(1)
}

const rec = (value: unknown): string => JSON.stringify(value)

/** 一条最小可检索日志：header + 一条带关键词的用户消息（形状与 `tests/server/services/verbs/search-verb.test.ts` 同源）。 */
function logOf(): Buffer {
  const lines = [
    rec({ type: 'session', version: 4, id: 'smoke', createdAt: 1, cwd: '/w' }),
    rec({
      type: 'user/message',
      time: 2,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'worker smoke needle' }] },
    }),
  ]
  return zlib.zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'))
}

async function main(): Promise<void> {
  if (!existsSync(WORKER)) fail(`产物不存在：${WORKER}`)

  const worker = new Worker(WORKER)
  const queue: ((message: unknown) => void)[] = []
  worker.on('message', (message: unknown) => {
    const next = queue.shift()
    if (next !== undefined) next(message)
  })
  const nextMessage = (): Promise<unknown> =>
    new Promise((resolve) => {
      queue.push(resolve)
    })

  const ready = nextMessage()
  const timer = setTimeout(() => {
    void worker.terminate()
    fail(`${TIMEOUT_MS}ms 内没有走完 ready → scan-result`)
  }, TIMEOUT_MS)

  try {
    const hello = (await ready) as { kind?: string }
    if (hello.kind !== 'ready') fail(`首条消息不是 ready：${JSON.stringify(hello)}`)

    const events = [
      { type: 'session', time: 1, data: { id: 'smoke', cwd: '/w' } },
      {
        type: 'user/message',
        time: 2,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'worker smoke needle' }] },
      },
    ]
    for (const source of [{ raw: logOf() }, { events }]) {
      const label = 'events' in source ? '归档事件流' : '压缩日志'
      const run = async (mode: 'scan' | 'preview', cancelled: boolean): Promise<Outcome> => {
        const cancel = new Int32Array(new SharedArrayBuffer(4))
        cancel[0] = cancelled ? 1 : 0
        const task = {
          ...source,
          mode,
          rowId: 'smoke',
          groupId: 'smoke',
          query: 'needle',
          ...(mode === 'preview' ? { previewIndex: 0 } : { afterMessageIndex: -1, limit: 10 }),
        }
        const reply = nextMessage()
        worker.postMessage({ kind: 'scan', cancel, task })
        const message = (await reply) as { kind?: string; outcome?: Outcome }
        if (message.kind !== 'scan-result' || message.outcome === undefined) {
          fail(`${label} ${mode} 没有回 scan-result：${JSON.stringify(message)}`)
        }
        return message.outcome
      }
      // 取消后在同一个线程继续投递，确认没有遗留上一任务的取消状态。
      for (const mode of ['scan', 'preview'] as const) {
        const cancelled = await run(mode, true)
        if (cancelled.kind !== 'cancelled') fail(`${label} ${mode} 未响应取消：${JSON.stringify(cancelled)}`)
        const next = await run(mode, false)
        if (mode === 'scan') {
          if (next.kind !== 'hits' || next.hits?.length !== 1 || !next.hits[0]?.snippet.includes('needle'))
            fail(`${label} 扫描未正确命中：${JSON.stringify(next)}`)
        } else if (
          next.kind !== 'preview' ||
          next.preview?.hitCount !== 1 ||
          next.preview.messages.filter((m) => m.isHit).length !== 1
        ) {
          fail(`${label} 预览未正确命中：${JSON.stringify(next)}`)
        }
      }
    }

    console.log('worker 冒烟通过：日志扫描、取消位、预览三格、归档事件流与事件流预览。')
  } finally {
    clearTimeout(timer)
    await worker.terminate()
  }
}

await main()
