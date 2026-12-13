// 多帧 zstd 的帧边界（2026-10-15 实测）。
// 判据来自本机实测：125 个文件 / 36 904 帧与「扫 magic」逐帧一致、每片都解得开。
// 为什么要有这一层：Node 的 `zstdDecompressSync` 与 `createZstdDecompress()` **都只给第一帧**，
// 而回收站里的会话日志是一次次 append 出来的帧序列。
import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { frameRanges } from '../../../../src/server/services/log/zstd-frames.js'
import { must, pick } from '../../../support/fixture.js'
import { forAll } from '../../../support/prng.js'

const CHECKSUM_PARAM = (zlib.constants as Record<string, number>)['ZSTD_c_checksumFlag'] ?? 201
const texts = ['header line\n', 'a'.repeat(4000) + '\n', 'tail\n']
const frames = texts.map((t) => zlib.zstdCompressSync(Buffer.from(t, 'utf8')))
const checksumFrames = texts.map((t) =>
  zlib.zstdCompressSync(Buffer.from(t, 'utf8'), { params: { [CHECKSUM_PARAM]: 1 } }),
)
/** A：无校验和帧相接；B：带 RFC 8878 4 字节 XXH32 校验和的真实 DSH 帧序列 */
const glue = (tail: boolean) => Buffer.concat(tail ? checksumFrames : frames)

const rangesOf = (raw: Buffer) => frameRanges(raw).map(({ start, end }) => [start, end])

/** 块头：bit0 last，bit1-2 type，bit3-23 size。 */
const blockHeader = (type: number, size: number, last: number) => {
  const v = last | (type << 1) | (size << 3)
  return Buffer.from([v & 255, (v >>> 8) & 255, (v >>> 16) & 255])
}
/** 合法帧头（RFC 8878 表 3）：descriptor 0x00 ⇒ 非单段、只带 1 字节 Window、无 FCS、**不承诺校验和**。 */
const HEADER = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00])

describe('frameRanges · 无尾（帧帧相接）', () => {
  it('无缝铺满整段，片数与压缩段数相同', () => {
    const raw = glue(false)
    const ranges = rangesOf(raw)
    expect(ranges).toHaveLength(frames.length)
    expect(pick(ranges, 0)[0]).toBe(0)
    expect(must(ranges.at(-1), 'ranges 的末片')[1]).toBe(raw.length)
    expect(ranges.every(([start], i) => i === 0 || start === pick(ranges, i - 1)[1])).toBe(true)
  })

  it('每一片单独解压正好回到那一段明文', () => {
    const raw = glue(false)
    const decoded = frameRanges(raw).map(({ start, end }) =>
      zlib.zstdDecompressSync(raw.subarray(start, end)).toString('utf8'),
    )
    expect(decoded).toEqual(texts)
  })

  it('边界就是各段压缩产物的接缝（不靠猜：逐段长度累加）', () => {
    const raw = glue(false)
    const expected: number[][] = []
    let at = 0
    for (const f of frames) {
      expected.push([at, at + f.length])
      at += f.length
    }
    expect(rangesOf(raw)).toEqual(expected)
  })
})

describe('frameRanges · 有尾（DSH 实测形状：每帧后多 4 字节）', () => {
  it('把 4 字节尾巴归进本帧，铺满且每片仍解得回原文', () => {
    const raw = glue(true)
    const ranges = rangesOf(raw)
    expect(ranges).toHaveLength(frames.length)
    expect(must(ranges.at(-1), 'ranges 的末片')[1]).toBe(raw.length)
    expect(ranges.every(([start], i) => i === 0 || start === pick(ranges, i - 1)[1])).toBe(true)
    const decoded = ranges.map(([start, end]) => zlib.zstdDecompressSync(raw.subarray(start, end)).toString('utf8'))
    expect(decoded).toEqual(texts)
  })
})

describe('frameRanges · 一帧多块（真实产物里每帧 1～120 块都有）', () => {
  it('按块头的 last 位收帧，两块之间的边界不再靠猜', () => {
    const a = Buffer.from('first block\n', 'utf8')
    const b = Buffer.from('second block\n', 'utf8')
    // 帧头不照生产写 0x04：那一位是「校验和在场」的声明，手搓不出合法的 XXH32 尾巴，
    // 严格的解压端（Node 24 / Linux）会直接报 EOF——测块界用不着赌这一位。
    const raw = Buffer.concat([HEADER, blockHeader(0, a.length, 0), a, blockHeader(0, b.length, 1), b])
    expect(rangesOf(raw)).toEqual([[0, raw.length]])
    expect(zlib.zstdDecompressSync(raw).toString('utf8')).toBe('first block\nsecond block\n')
  })
})

describe('frameRanges · 描述符不止生产那一种', () => {
  // 生产恒 0x04，头长 6 字节——位段取错在这一种上恰好也凑对（凑对是运气、不是判据，见
  // `src/server/services/log/zstd-frames.ts` 的计数）。Node 自己写帧用的是另外的形状：
  // 单段 + FCS，明文越大 FCS 越宽（12B⇒0x20、4000B⇒0x60、70000B⇒0xa0，头长 6/7/9）。
  // 换个宿主或换个写帧的 zstd 版本走到这几档，头长算错的帧就会切歪、日志读不出来。
  const sizes = [12, 4000, 70000]
  const packed = sizes.map((n) => zlib.zstdCompressSync(Buffer.alloc(n, 65)))

  it.each(sizes)('%i 字节明文那一帧整帧收住，且解得回同样长度', (n) => {
    // 这一档的明文就是喂它的那一格：`n` 由 sizes 铺开而来，取位只是把这件事交给编译器
    const raw = pick(packed, sizes.indexOf(n))
    expect(raw[4]).toBeLessThan(0xc0)
    expect(rangesOf(raw)).toEqual([[0, raw.length]])
    expect(zlib.zstdDecompressSync(raw.subarray(0, raw.length)).length).toBe(n)
  })

  it('三种头长混排的帧序列照样逐帧相接（错一位就不是切歪就是抛）', () => {
    const raw = Buffer.concat(packed)
    let at = 0
    const expected = packed.map((f) => {
      const range = [at, at + f.length]
      at += f.length
      return range
    })
    expect(rangesOf(raw)).toEqual(expected)
  })
})

describe('frameRanges · 块类型按各自的块体长度走', () => {
  it('Raw(0) 跟 size 字节、RLE(1) 只跟 1 字节：混在一帧里边界照样准，且对面解出同一句明文', () => {
    const raw = Buffer.concat([
      HEADER,
      blockHeader(0, 6, 0),
      Buffer.from('abc123', 'utf8'),
      blockHeader(1, 3, 1),
      Buffer.from([0x21]),
    ])
    expect(rangesOf(raw)).toEqual([[0, raw.length]])
    // 对面（Node 的解压端）认这帧并解出「6 字节 + 3 个 !」⇒ 块体长度算的是规范那套，不是我们把形状喂给自家解析器。
    expect(zlib.zstdDecompressSync(raw).toString('utf8')).toBe('abc123!!!')
  })

  it('type 3 是规范的 Reserved 位：不照 Raw 那样吞块体，直接抛（Node 对同一帧也是拒解）', () => {
    const raw = Buffer.concat([HEADER, blockHeader(3, 6, 1), Buffer.from('abc123', 'utf8')])
    expect(() => frameRanges(raw)).toThrow(/保留块类型/)
    expect(() => zlib.zstdDecompressSync(raw)).toThrow(/corruption/)
  })
})

describe('frameRanges · 坏输入响亮失败', () => {
  it('块头把块体指向文件之外 ⇒ 抛（而不是在块循环里空转）', () => {
    const raw = Buffer.concat([HEADER, blockHeader(0, 9999, 0), Buffer.from('0123456789')]) // 声称块体 9999 字节
    expect(() => frameRanges(raw)).toThrow(/越界/)
  })

  it('最后一帧被截断 ⇒ 抛，说的是第几帧的边界算歪了', () => {
    const raw = glue(false)
    expect(() => frameRanges(raw.subarray(0, raw.length - 3))).toThrow(/帧/)
  })

  it('开头就不是 magic ⇒ 抛', () => {
    expect(() => frameRanges(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]))).toThrow(/magic/)
  })

  it('空 buffer ⇒ 零帧（不抛；一条记录都没有是合法状态）', () => {
    expect(frameRanges(Buffer.alloc(0))).toEqual([])
  })
})

describe('frameRanges · 前缀读的容忍模式（有界头读专用）', () => {
  it('尾巴切在下一帧中间：丢掉不完整的那一帧，返回前面已完整切出的帧', () => {
    const raw = glue(false)
    // 切在第二帧的**末尾前 3 字节**：严格模式必然抛（帧边界算歪），容忍模式应只交第一帧。
    const cut = must(frames[0], '第一帧').length + must(frames[1], '第二帧').length - 3
    expect(() => frameRanges(raw.subarray(0, cut))).toThrow()
    const ranges = frameRanges(raw.subarray(0, cut), { tolerateTruncatedTail: true })
    expect(ranges).toEqual([{ start: 0, end: must(frames[0], '第一帧').length }])
  })

  it('第一帧就坏 ⇒ 容忍模式也返回零帧（不猜、不把半截当帧）', () => {
    const raw = glue(false)
    expect(frameRanges(raw.subarray(0, 3), { tolerateTruncatedTail: true })).toEqual([])
  })

  it('反例 C1：无校验位帧尾随 4 字节垃圾必失败关闭；有校验位帧截断 4B 校验和必在前缀容忍模式丢掉尾帧', () => {
    const corrupt = Buffer.concat([pick(frames, 0), Buffer.from([9, 9, 9, 9])])
    expect(() => frameRanges(corrupt)).toThrow(/边界算歪了/)

    const withChecksum = Buffer.concat(checksumFrames)
    const cutBeforeTail = withChecksum.length - 2
    expect(() => frameRanges(withChecksum.subarray(0, cutBeforeTail))).toThrow(/校验和被截断/)
    const tolerated = frameRanges(withChecksum.subarray(0, cutBeforeTail), { tolerateTruncatedTail: true })
    expect(tolerated).toHaveLength(checksumFrames.length - 1)
  })
})

describe('frameRanges · 属性测试（随机多帧组合 / 任意截断 / 污染尾）', () => {
  it('随机混排有/无校验和帧，严格模式精确切回各帧并可逐帧解压，前缀截断永不产出损坏末帧', () => {
    forAll(0x5a7d, 40, (rng) => {
      const count = rng.int(1, 5)
      const payloads: Buffer[] = []
      const packed: Buffer[] = []
      for (let i = 0; i < count; i += 1) {
        const buf = Buffer.from(rng.string('abcdef0123456789\n甲乙', 1, 2500), 'utf8')
        payloads.push(buf)
        packed.push(
          rng.bool() ? zlib.zstdCompressSync(buf, { params: { [CHECKSUM_PARAM]: 1 } }) : zlib.zstdCompressSync(buf),
        )
      }
      const stream = Buffer.concat(packed)
      const ranges = frameRanges(stream)
      expect(ranges).toHaveLength(count)
      for (let i = 0; i < count; i += 1) {
        const range = pick(ranges, i)
        expect(zlib.zstdDecompressSync(stream.subarray(range.start, range.end))).toEqual(payloads[i])
      }
      // 随机截断位置：严模式要么完整，要么抛；容忍模式切出的每一帧都必可完整解压
      const cut = rng.int(1, stream.length - 1)
      const prefix = frameRanges(stream.subarray(0, cut), { tolerateTruncatedTail: true })
      for (const range of prefix) {
        expect(() => zlib.zstdDecompressSync(stream.subarray(range.start, range.end))).not.toThrow()
      }
    })
  })
})
