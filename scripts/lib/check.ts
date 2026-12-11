/**
 * 门脚本的最小断言器：`describe / it / expect / report` 四件。
 *
 * 为什么不是 vitest：这三份脚本由 `node scripts/check-*.ts` 直接跑（Node 24+ 原生剥离类型），
 * 它们判的是**仓库事实**（文件分布、包清单、发布文本），不是业务行为；为一个门再拉一套 runner
 * 只会把「门」和「测试」两套生命周期绑在一起。这里只实现脚本真正用到的断言形状，
 * 失败时打同一行上下文并在 `report` 里汇总，退出码非零。
 */
import { isDeepStrictEqual } from 'node:util'

interface Failure {
  readonly group: string
  readonly check: string
  readonly message: string
}

const failures: Failure[] = []
let currentGroup = ''
let passed = 0

/** 一组检查；嵌套时用 ` > ` 拼上下文。 */
export function group(name: string, fn: () => void): void {
  const outer = currentGroup
  currentGroup = outer === '' ? name : `${outer} > ${name}`
  try {
    fn()
  } finally {
    currentGroup = outer
  }
}

/** 一条检查：抛错即失败，不中断同一组里的其余条目。 */
export function check(name: string, fn: () => void): void {
  try {
    fn()
    passed += 1
  } catch (error) {
    failures.push({
      group: currentGroup === '' ? '(root)' : currentGroup,
      check: name,
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

/** 失败信息里的值：对象走 JSON，其余走 String；循环引用退回 String。 */
function show(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface Assertions {
  readonly not: Assertions
  toBe(expected: unknown): void
  toEqual(expected: unknown): void
  toContain(expected: unknown): void
  toMatch(expected: string | RegExp): void
  toThrow(expected?: string | RegExp): void
  toBeGreaterThan(expected: number): void
  toBeGreaterThanOrEqual(expected: number): void
  toBeLessThan(expected: number): void
  toBeLessThanOrEqual(expected: number): void
  toHaveLength(expected: number): void
  toBeDefined(): void
  toBeUndefined(): void
  toBeNull(): void
  toHaveProperty(key: string): void
}

function assertions(actual: unknown, message: string | undefined, negated: boolean): Assertions {
  const withMessage = (detail: string): string => (message === undefined ? detail : `${message}\n${detail}`)

  /** `matched` 是「断言本来要成立」的判据；取反时反过来。 */
  const assert = (matched: boolean, detail: string): void => {
    if (matched === negated) throw new Error(withMessage(detail))
  }

  const self: Assertions = {
    get not(): Assertions {
      return assertions(actual, message, !negated)
    },
    toBe(expected: unknown): void {
      assert(Object.is(actual, expected), `期望 ${show(actual)} ${negated ? '不' : ''}是 ${show(expected)}`)
    },
    toEqual(expected: unknown): void {
      assert(isDeepStrictEqual(actual, expected), `期望 ${show(actual)} ${negated ? '不' : ''}等于 ${show(expected)}`)
    },
    toContain(expected: unknown): void {
      const matched =
        typeof actual === 'string'
          ? actual.includes(String(expected))
          : Array.isArray(actual)
            ? actual.some((item) => Object.is(item, expected) || isDeepStrictEqual(item, expected))
            : false
      assert(matched, `期望 ${show(actual)} ${negated ? '不' : ''}包含 ${show(expected)}`)
    },
    toMatch(expected: string | RegExp): void {
      const text = typeof actual === 'string' ? actual : show(actual)
      const matched = expected instanceof RegExp ? expected.test(text) : text.includes(expected)
      assert(matched, `期望 ${show(actual)} ${negated ? '不' : ''}匹配 ${String(expected)}`)
    },
    toThrow(expected?: string | RegExp): void {
      if (typeof actual !== 'function') throw new Error(withMessage(`期望一个函数，实际是 ${show(actual)}`))
      let thrown: unknown
      let didThrow = false
      try {
        actual()
      } catch (error) {
        didThrow = true
        thrown = error
      }
      const text = errorText(thrown)
      const matched =
        expected === undefined
          ? didThrow
          : didThrow && (expected instanceof RegExp ? expected.test(text) : text.includes(expected))
      assert(
        matched,
        `期望抛出${expected === undefined ? '' : ` ${String(expected)}`}，实际：${didThrow ? text : '没有抛错'}`,
      )
    },
    toBeGreaterThan(expected: number): void {
      assert(Number(actual) > expected, `期望 ${show(actual)} ${negated ? '不' : ''}大于 ${expected}`)
    },
    toBeGreaterThanOrEqual(expected: number): void {
      assert(Number(actual) >= expected, `期望 ${show(actual)} ${negated ? '不' : ''}大于等于 ${expected}`)
    },
    toBeLessThan(expected: number): void {
      assert(Number(actual) < expected, `期望 ${show(actual)} ${negated ? '不' : ''}小于 ${expected}`)
    },
    toBeLessThanOrEqual(expected: number): void {
      assert(Number(actual) <= expected, `期望 ${show(actual)} ${negated ? '不' : ''}小于等于 ${expected}`)
    },
    toHaveLength(expected: number): void {
      const length = (actual as { readonly length?: unknown } | null | undefined)?.length
      assert(length === expected, `期望长度 ${expected}，实际 ${show(length)}（${show(actual)}）`)
    },
    toBeDefined(): void {
      assert(actual !== undefined, `期望有值，实际是 undefined`)
    },
    toBeUndefined(): void {
      assert(actual === undefined, `期望 undefined，实际是 ${show(actual)}`)
    },
    toBeNull(): void {
      assert(actual === null, `期望 null，实际是 ${show(actual)}`)
    },
    toHaveProperty(key: string): void {
      const matched = actual !== null && typeof actual === 'object' && Object.hasOwn(actual as object, key)
      assert(matched, `期望有属性 ${show(key)}，实际是 ${show(actual)}`)
    },
  }
  return self
}

export function expect(actual: unknown, message?: string): Assertions {
  return assertions(actual, message, false)
}

/** 汇总：全部通过回 0，有失败打印明细并把退出码置 1。 */
export function report(name: string): void {
  if (failures.length === 0) {
    console.log(`${name}: ${passed} 项通过`)
    return
  }
  for (const failure of failures) {
    console.error(`\n✗ ${failure.group} > ${failure.check}\n${failure.message}`)
  }
  console.error(`\n${name}: ${failures.length} 项失败，${passed} 项通过`)
  process.exitCode = 1
}
