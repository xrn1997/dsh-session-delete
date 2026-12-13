/**
 * 判别联合的穷尽性守卫：所有合法分支均应覆盖；到达此处说明状态或联合类型出现了未处理的成员。
 */
export function assertNever(value: never, context = 'unexpected variant'): never {
  throw new Error(`${context}: ${JSON.stringify(value)}`)
}
