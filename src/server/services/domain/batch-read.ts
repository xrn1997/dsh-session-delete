/** 只合并本轮已到达检查点的请求。开始读之前摘掉队列，后来者即使遇到在途读取也要重新取样。 */
export function batchRead<Result, Key = void>(read: (keys: readonly Key[]) => Promise<Result>) {
  let next: { keys: Key[]; result: Promise<Result> } | undefined
  return (key: Key) => {
    if (!next) {
      const keys: Key[] = []
      const result = Promise.resolve().then(() => {
        next = undefined
        return read(keys)
      })
      next = { keys, result }
    }
    next.keys.push(key)
    return next.result
  }
}
