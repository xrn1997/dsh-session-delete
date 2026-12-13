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

    const scan = async (cancelled: boolean): Promise<Outcome> => {
      const cancel = new Int32Array(new SharedArrayBuffer(4))
      cancel[0] = cancelled ? 1 : 0
      worker.postMessage({
        kind: 'scan',
        cancel,
        task: {
          mode: 'scan',
          raw: logOf(),
          rowId: 'smoke',
          groupId: 'smoke',
          query: 'needle',
          afterMessageIndex: -1,
          limit: 10,
        },
      })
      const message = (await nextMessage()) as { kind?: string; outcome?: Outcome }
      if (message.kind !== 'scan-result' || message.outcome === undefined) {
        fail(`扫描没有回 scan-result：${JSON.stringify(message)}`)
      }
      return message.outcome
    }

    const hit = await scan(false)
    if (hit.kind !== 'hits') fail(`扫描结论不是 hits：${JSON.stringify(hit)}`)
    const hits = hit.hits ?? []
    if (hits.length !== 1) fail(`命中数应为 1，实际 ${hits.length}`)
    if (!hits[0]?.snippet.includes('needle')) fail(`摘录里没有命中词：${hits[0]?.snippet ?? '(空)'}`)

    const cancelled = await scan(true)
    if (cancelled.kind !== 'cancelled') fail(`取消位置 1 后没有回 cancelled：${JSON.stringify(cancelled)}`)

    // 预览任务走同一个池与同一条消息：解码 + 抽取 + 窗口构造都在线程里。
    worker.postMessage({
      kind: 'scan',
      cancel: new Int32Array(new SharedArrayBuffer(4)),
      task: {
        mode: 'preview',
        raw: logOf(),
        rowId: 'smoke',
        groupId: 'smoke',
        query: 'needle',
        previewIndex: 0,
      },
    })
    const previewMessage = (await nextMessage()) as { kind?: string; outcome?: Outcome }
    if (previewMessage.outcome?.kind !== 'preview' || previewMessage.outcome.preview === undefined) {
      fail(`预览没有回 preview：${JSON.stringify(previewMessage)}`)
    }
    if (previewMessage.outcome.preview.hitCount !== 1)
      fail(`预览命中数应为 1，实际 ${previewMessage.outcome.preview.hitCount}`)
    if (previewMessage.outcome.preview.messages.filter((message) => message.isHit).length !== 1) {
      fail('预览三格窗口里应恰有一格 isHit')
    }

    // 归档档的事件流任务：结构化克隆过去，抽取与命中构造在池里完成。
    worker.postMessage({
      kind: 'scan',
      cancel: new Int32Array(new SharedArrayBuffer(4)),
      task: {
        mode: 'scan',
        events: [
          { type: 'session', time: 1, data: { id: 'smoke', cwd: '/w' } },
          {
            type: 'user/message',
            time: 2,
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'worker smoke needle' }] },
          },
        ],
        rowId: 'smoke',
        groupId: 'smoke',
        query: 'needle',
        afterMessageIndex: -1,
        limit: 10,
      },
    })
    const eventsMessage = (await nextMessage()) as { kind?: string; outcome?: Outcome }
    if (eventsMessage.outcome?.kind !== 'hits' || (eventsMessage.outcome.hits?.length ?? 0) !== 1) {
      fail(`事件流扫描应命中 1 条：${JSON.stringify(eventsMessage)}`)
    }

    worker.postMessage({
      kind: 'scan',
      cancel: new Int32Array(new SharedArrayBuffer(4)),
      task: {
        mode: 'preview',
        events: [
          { type: 'session', time: 1, data: { id: 'smoke', cwd: '/w' } },
          {
            type: 'user/message',
            time: 2,
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'worker smoke needle' }] },
          },
        ],
        rowId: 'smoke',
        groupId: 'smoke',
        query: 'needle',
        previewIndex: 0,
      },
    })
    const eventsPreview = (await nextMessage()) as { outcome?: Outcome }
    if (eventsPreview.outcome?.preview?.hitCount !== 1) {
      fail(`事件流预览应命中 1 条：${JSON.stringify(eventsPreview)}`)
    }

    console.log('worker 冒烟通过：日志扫描、取消位、预览三格、归档事件流与事件流预览。')
  } finally {
    clearTimeout(timer)
    await worker.terminate()
  }
}

await main()
