import { describe, expect, it } from 'vitest'
import { mapLimit } from '../../../../src/server/services/domain/map-limit.js'

describe('mapLimit', () => {
  it('limit <= 0 或非整数立即抛 RangeError（不静默返回空洞数组）', async () => {
    await expect(mapLimit([1, 2], 0, async (x) => x)).rejects.toThrow(RangeError)
    await expect(mapLimit([1, 2], -2, async (x) => x)).rejects.toThrow(RangeError)
    await expect(mapLimit([1, 2], 1.5, async (x) => x)).rejects.toThrow(RangeError)
  })

  it('items 含 undefined 时仍跑完全部元素、不会提前停机', async () => {
    const visited: number[] = []
    const out = await mapLimit([undefined, 'a', undefined, 'b'], 2, async (item, index) => {
      visited.push(index)
      return item ?? `miss-${index}`
    })
    expect(visited.sort((a, b) => a - b)).toEqual([0, 1, 2, 3])
    expect(out).toEqual(['miss-0', 'a', 'miss-2', 'b'])
  })
})
