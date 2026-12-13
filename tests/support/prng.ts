/**
 * 零依赖确定性伪随机生成器与属性测试驱动（Mulberry32）。
 * 用于在单测与差分测试中以可复现种子探测边界与不变量反例。
 */

export interface Prng {
  /** 返回 [0, 1) 浮点。 */
  next(): number
  /** 返回 [min, max] 闭区间整数。 */
  int(min: number, max: number): number
  bool(trueProbability?: number): boolean
  pick<T>(items: readonly T[]): T
  string(alphabet: string, minLen: number, maxLen: number): string
  array<T>(gen: () => T, minLen: number, maxLen: number): T[]
}

export function createPrng(seed: number): Prng {
  let state = seed >>> 0
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (min: number, max: number): number => {
    if (max < min) throw new RangeError(`invalid range [${min}, ${max}]`)
    return min + Math.floor(next() * (max - min + 1))
  }
  const bool = (trueProbability = 0.5): boolean => next() < trueProbability
  const pick = <T>(items: readonly T[]): T => {
    if (items.length === 0) throw new RangeError('cannot pick from empty array')
    return items[int(0, items.length - 1)] as T
  }
  const string = (alphabet: string, minLen: number, maxLen: number): string => {
    const len = int(minLen, maxLen)
    let out = ''
    for (let i = 0; i < len; i += 1) {
      out += alphabet[int(0, alphabet.length - 1)] ?? ''
    }
    return out
  }
  const array = <T>(gen: () => T, minLen: number, maxLen: number): T[] => {
    const len = int(minLen, maxLen)
    const out: T[] = []
    for (let i = 0; i < len; i += 1) out.push(gen())
    return out
  }
  return { next, int, bool, pick, string, array }
}

/** 用确定性种子跑 `runs` 轮属性断言；失败时把种子与轮次附在报错里方便精确复现。 */
export function forAll(seed: number, runs: number, prop: (rng: Prng, runIndex: number) => void): void {
  const rng = createPrng(seed)
  for (let i = 0; i < runs; i += 1) {
    try {
      prop(rng, i)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`Property failed at seed=${seed}, run=${i}: ${detail}`, { cause: error })
    }
  }
}
