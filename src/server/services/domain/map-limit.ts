/**
 * 有界并发的逐条执行器（跨层共用的调度原语）：结果与 `items` **同序同长**、同时挂起的 `fn` 不超过 `limit`、
 * 首个失败原样抛出（失败后不再起新活）。
 *
 * 为什么不直接 `Promise.all`：它无界放飞，而各条自己 settle 的失败还会留下没人收的 rejection。
 * 它住在 `domain/` 是因为**调用方横跨各层**（逐行读数、`/list` 的盘上测量、批执行、归档检索），
 * 寄居在任何一个上层 module 里都会让别的层为一次调度 import 那个 module 的整张面。
 */
export interface MapLimitOptions {
  /** 取消信号：置位后不再起新活，首个被截停的位置以 `signal.reason`（缺省 AbortError）抛出。 */
  readonly signal?: AbortSignal
}

const abortReasonOf = (signal: AbortSignal): unknown => {
  try {
    signal.throwIfAborted()
  } catch (error) {
    return error
  }
  return new Error('操作已取消')
}

export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  options?: MapLimitOptions,
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`mapLimit limit must be a positive integer, got ${limit}`)
  }
  const signal = options?.signal
  const results = new Array<R>(items.length)
  let cursor = 0
  /** 按发生顺序收失败：第一条就是「首错」；非空也让在跑的 worker 不再领新活（失败关闭）。 */
  const failures: unknown[] = []
  const worker = async (): Promise<void> => {
    while (failures.length === 0) {
      if (signal?.aborted === true) {
        failures.push(abortReasonOf(signal))
        return
      }
      const index = cursor
      if (index >= items.length) return
      cursor += 1
      const item = items[index] as T
      try {
        results[index] = await fn(item, index)
      } catch (error) {
        failures.push(error)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()))
  if (failures.length > 0) throw failures[0]
  return results
}
