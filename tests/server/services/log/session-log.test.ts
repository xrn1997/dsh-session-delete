// 会话日志的逐帧读法：帧 → 明文 → 一行一条 JSON 记录（src/server/services/log/zstd-frames.ts）
import zlib from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  MAX_SESSION_LOG_BYTES,
  pickSessionLog,
  readSessionHeader,
  readWholeSessionLog,
  walkSessionLog,
  type SessionRecord,
} from '../../../../src/server/services/log/session-log.js'

const frame = (...lines: string[]) =>
  zlib.zstdCompressSync(Buffer.from(lines.filter(Boolean).join('\n') + '\n', 'utf8'))

const collect = (...logs: Buffer[]) => {
  const seen: SessionRecord[] = []
  const stats = walkSessionLog(Buffer.concat(logs), (r) => {
    seen.push(r)
  })
  return { seen, stats }
}

const rec = (o: unknown) => JSON.stringify(o)

/** 边界算得出、内容解不开的帧：带 Dictionary_ID（没字典必然失败），帧头按 RFC 8878 表 3 走。
 *  早停用例用它证明"header 之后的部分根本没被解到"。 */
const undecodableFrame = (line: string = rec({ type: 'tool/call' })): Buffer => {
  const payload = Buffer.from(line + '\n', 'utf8')
  const v = 1 | (0 << 1) | (payload.length << 3) // last=1, type=0 Raw
  const block = Buffer.from([v & 255, (v >>> 8) & 255, (v >>> 16) & 255])
  return Buffer.concat([
    // desc=0x01：DID 1 字节 + 非单段（带 Window 字节）+ 无 FCS + 不承诺校验和
    Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x01, 0x00, 0x07]),
    block,
    payload,
  ])
}

it('跨帧把每条记录交出来，顺序即写入顺序', () => {
  const { seen, stats } = collect(
    frame(rec({ type: 'session', id: 's', createdAt: 1, cwd: 'C:/x' })),
    frame(rec({ type: 'user/message', time: 2, data: { content: [] } })),
  )
  expect(seen.map((r) => r.type)).toEqual(['session', 'user/message'])
  expect(stats).toMatchObject({ frames: 2, records: 2, unparsedLines: 0 })
})

it('一行之内多条记录也逐条交（一帧可以 append 好几行）', () => {
  const { seen, stats } = collect(frame(rec({ type: 'turn/start' }), rec({ type: 'tool/call' })))
  expect(seen.map((r) => r.type)).toEqual(['turn/start', 'tool/call'])
  expect(stats.frames).toBe(1)
  expect(stats.records).toBe(2)
})

it('最后一行被截断 ⇒ 跳过那一行、不抛，两笔账都记上', () => {
  const half = zlib.zstdCompressSync(Buffer.from('{"type":"assistant/', 'utf8'))
  const { seen, stats } = collect(frame(rec({ type: 'turn/start', time: 3 })), half)
  expect(seen.map((r) => r.type)).toEqual(['turn/start'])
  expect(stats.unparsedLines).toBe(1)
  expect(stats.truncatedTailBytes).toBe(Buffer.from('{"type":"assistant/', 'utf8').length)
})

it('一条记录切在**帧之间** ⇒ 拼回同一条，既不丢也不计入 unparsedLines', () => {
  // 写作侧 append 若切在行中间（含多字节字符中间），逐帧 split 会把一条变成"两半都解不开"
  const line = rec({ type: 'assistant/message', time: 4, data: { content: '甲乙丙 · tail' } })
  const cut = Math.floor(line.length / 2)
  const { seen, stats } = collect(
    zlib.zstdCompressSync(Buffer.from(line.slice(0, cut), 'utf8')),
    zlib.zstdCompressSync(Buffer.from(line.slice(cut) + '\n', 'utf8')),
  )
  expect(seen).toEqual([{ type: 'assistant/message', time: 4, data: { content: '甲乙丙 · tail' } }])
  expect(stats).toMatchObject({ frames: 2, records: 1, unparsedLines: 0, truncatedTailBytes: 0 })
})

it('字节预过滤支持多针：命中 command/run，跨帧切在针中间且无尾换行也不丢', () => {
  const noise = rec({
    type: 'tool/result',
    time: 4,
    data: { message: { content: [{ type: 'text', text: '噪声行' }] } },
  })
  const line = rec({
    type: 'command/run',
    time: 5,
    data: { commandId: 'c1', name: 'goal', args: ' 优化', source: { kind: 'user' } },
  })
  const cut = line.indexOf('command/run"') + 9
  const raw = Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(`${noise}\n${line.slice(0, cut)}`, 'utf8')),
    zlib.zstdCompressSync(Buffer.from(line.slice(cut), 'utf8')),
  ])
  const seen: SessionRecord[] = []
  const stats = walkSessionLog(
    raw,
    (record) => {
      seen.push(record)
    },
    { lineContains: [Buffer.from('/message"', 'utf8'), Buffer.from('command/run"', 'utf8')] },
  )
  expect(seen.map((record) => record.type)).toEqual(['command/run'])
  expect(stats).toMatchObject({ frames: 2, records: 1, unparsedLines: 0 })
})

it('空 buffer ⇒ 全零统计，一条回调都不发（不抛）', () => {
  const seen: SessionRecord[] = []
  expect(
    walkSessionLog(Buffer.alloc(0), (r) => {
      seen.push(r)
    }),
  ).toEqual({
    frames: 0,
    records: 0,
    unparsedLines: 0,
    truncatedTailBytes: 0,
  })
  expect(seen).toEqual([])
})

it('非对象的一行（`null`、数组）照样交出去，由策略层判', () => {
  const { seen } = collect(frame('null', '[1,2]', rec({ type: 'x' })))
  expect(seen.map((r) => r.type)).toEqual([undefined, undefined, 'x'])
})

it('某一帧解不开 ⇒ 抛，且说的是第几帧（绝不半解半装）', () => {
  const raw = Buffer.concat([frame(rec({ type: 'turn/start' })), undecodableFrame()])
  expect(() => walkSessionLog(raw, () => undefined)).toThrow(/第 2 帧/)
})

it('回调返回 false ⇒ 就地停机：后面的帧不再解、不再交', () => {
  const seen: SessionRecord[] = []
  const stats = walkSessionLog(
    Buffer.concat([frame(rec({ type: 'session', id: 's' })), frame(rec({ type: 'turn/start' }))]),
    (r) => {
      seen.push(r)
      return false
    },
  )
  expect(seen.map((r) => r.type)).toEqual(['session'])
  expect(stats.frames).toBe(1)
})

it('readSessionHeader：第一行即 header（id / cwd / createdAt 都在记录根上）', () => {
  const raw = Buffer.concat([
    frame(rec({ type: 'session', version: 4, id: 'session-a', createdAt: 5, cwd: 'C:/x' })),
    frame(rec({ type: 'turn/start' })),
  ])
  expect(readSessionHeader(raw)).toMatchObject({ id: 'session-a', cwd: 'C:/x', createdAt: 5 })
})

it('readSessionHeader 取到就停机：header 之后的坏帧不会被解到（读 header 不要求整条日志可读）', () => {
  const raw = Buffer.concat([frame(rec({ type: 'session', id: 's' })), undecodableFrame()])
  expect(readSessionHeader(raw)).toMatchObject({ id: 's' })
  expect(() => walkSessionLog(raw, () => undefined)).toThrow(/第 2 帧/) // 全量走照样抛
})

it('readSessionHeader：没有 session 记录 ⇒ undefined（不拿别的记录冒充）', () => {
  expect(readSessionHeader(frame(rec({ type: 'turn/start' })))).toBeUndefined()
})

// 同一个目录里可以并存**多代**日志：宿主升过代（本机 `SESSION_FORMAT_VERSION` 从 0 → 3 → 4），
// 老代留在原地当历史语料。真机读数（2026-10-16，本机 7 个两代目录）：v4 的 `firstTs` 与开头那条
// 提问与 v3 **完全相同**、记录更多、末尾晚了 6.6 天 ⇒ v4 是 v3 迁移后的**超集**。
// 所以判据是"取版本号最大的一代"，**不是把两代拼起来**（拼接会把 v3 的记录重复计一遍），
// 也不是字母序第一个（那样读到的是最旧那代）。代次词法照宿主的
// `/^session(?:\.v([1-9][0-9]*))?\.jsonl$/u`（裸名 = 第 0 代；`.v0`、前导零、大写、临时名一律非规范）。
describe('pickSessionLog：同一目录多代并存时选哪一代', () => {
  it('取版本号最大的一代，且与输入顺序无关', () => {
    const names = ['session.v3.jsonl.zstd', 'session.v4.jsonl.zstd']
    expect(pickSessionLog(names)).toBe('session.v4.jsonl.zstd')
    expect(pickSessionLog([...names].reverse())).toBe('session.v4.jsonl.zstd')
  })

  it('非规范名一律不当会话日志：`.v0`、前导零、大写、临时文件、外人的文件', () => {
    for (const junk of [
      'session.v0.jsonl.zstd',
      'session.v03.jsonl.zstd',
      'SESSION.V4.JSONL.ZSTD',
      'session.v4.jsonl.zstd.tmp',
      'notes.jsonl.zstd',
      'session.vX.jsonl.zstd',
    ]) {
      expect(pickSessionLog([junk]), junk).toBeUndefined()
    }
    // 混在里面的规范名照样选出来
    expect(pickSessionLog(['session.v0.jsonl.zstd', 'a.tmp', 'session.v4.jsonl.zstd'])).toBe('session.v4.jsonl.zstd')
  })
})

// 整本读取的唯一入口：先 stat、比 MAX_SESSION_LOG_BYTES、再 readFile。调用方不再自己记得这条顺序。
describe('readWholeSessionLog：整本读取的 seam', () => {
  /** 只实现 seam 要的两格；`stat` 可以抛（测 stat 失败的落点）。 */
  const wholeLogFs = (stat: () => { size: number }, raw: Buffer = Buffer.from('xx')) => ({
    statFile: vi.fn(async () => stat()),
    readFile: vi.fn(async () => raw),
  })

  it('先 stat 再 read，正常情况交回整本字节', async () => {
    const raw = frame(rec({ type: 'session', id: 's' }))
    const fs = wholeLogFs(() => ({ size: raw.length }), raw)
    await expect(readWholeSessionLog(fs, '/h/session.v4.jsonl.zstd')).resolves.toEqual({ ok: true, raw })
    expect(fs.statFile).toHaveBeenCalledWith('/h/session.v4.jsonl.zstd')
    expect(fs.readFile).toHaveBeenCalledWith('/h/session.v4.jsonl.zstd')
  })

  it.each([
    [MAX_SESSION_LOG_BYTES + 1, undefined],
    [MAX_SESSION_LOG_BYTES + 1, MAX_SESSION_LOG_BYTES + 2],
    [6, 5],
  ] as const)('日志大小 %i 超过整本或本次上限 %s 时不读文件', async (size, maxBytes) => {
    const fs = wholeLogFs(() => ({ size }))
    await expect(readWholeSessionLog(fs, '/h/huge.zstd', maxBytes)).resolves.toEqual({
      ok: false,
      kind: 'too-large',
      size,
    })
    expect(fs.readFile).not.toHaveBeenCalled()
  })

  it('恰好用完本次预算时仍可读整本', async () => {
    const raw = Buffer.from('12345')
    const fs = wholeLogFs(() => ({ size: raw.length }), raw)
    await expect(readWholeSessionLog(fs, '/h/test.zstd', 5)).resolves.toEqual({ ok: true, raw })
  })
})

it('完整末行无尾换行 ⇒ 回调照喂（详情可见），truncatedTailBytes 照计（引用扫描的损坏判据，行尾约定确认前钉住）', () => {
  // 最后一帧的正文没有收尾换行：记录是完整的，两个口径却各有各的说法——喂给回调、但计进截断尾巴。
  const last = zlib.zstdCompressSync(Buffer.from(rec({ type: 'turn/start', time: 3 }), 'utf8'))
  const { seen, stats } = collect(last)
  expect(seen.map((r) => r.type)).toEqual(['turn/start'])
  expect(stats.unparsedLines).toBe(0)
  expect(stats.truncatedTailBytes).toBeGreaterThan(0)
})

it('shouldStop 在帧边界生效：一帧都不解就返回零统计', () => {
  const stats = walkSessionLog(
    Buffer.concat([frame(rec({ type: 'session', id: 's' })), frame(rec({ type: 'turn/start' }))]),
    () => undefined,
    { shouldStop: () => true },
  )
  expect(stats).toEqual({ frames: 0, records: 0, unparsedLines: 0, truncatedTailBytes: 0 })
})

it('shouldStop 在记录之间生效：后面的帧不再解（坏帧也轮不到它抛）', () => {
  const seen: string[] = []
  const raw = Buffer.concat([frame(rec({ type: 'session', id: 's' })), undecodableFrame()])
  const stats = walkSessionLog(
    raw,
    (r) => {
      seen.push(String(r.type))
    },
    { shouldStop: () => seen.length > 0 },
  )
  expect(seen).toEqual(['session'])
  expect(stats.frames).toBe(1)
})

it('反例 C2：超过 maxDecompressedBytes 解压上限时立即响亮失败（防 RLE 压缩炸弹 OOM）', () => {
  const raw = frame(rec({ type: 'user/message', time: 1, data: { text: 'X'.repeat(4096) } }))
  expect(() => walkSessionLog(raw, () => undefined, { maxDecompressedBytes: 512 })).toThrow(/解压/)
})
