import { describe, expect, it } from 'vitest'
import {
  FAILURE_TEXT_DETAILS_KEY,
  attachFailureText,
  failureText,
  isFailureText,
} from '../../src/shared/failure-text.js'

describe('失败文案的过线形状', () => {
  it('不带参数时只有码，带参数时原样收下', () => {
    expect(failureText('entry-missing')).toEqual({ code: 'entry-missing' })
    expect(failureText('attachment-too-large', { id: 'sha256:aa', max: 2048 })).toEqual({
      code: 'attachment-too-large',
      params: { id: 'sha256:aa', max: 2048 },
    })
  })

  it('判形只认在册的码与标量参数（脏值/新码/嵌套都走回退原文）', () => {
    expect(isFailureText({ code: 'session-running', params: { id: 's' } })).toBe(true)
    expect(isFailureText({ code: 'session-running' })).toBe(true)
    expect(isFailureText({ code: 'not-a-code' })).toBe(false)
    expect(isFailureText({ code: 'session-running', params: { nested: { a: 1 } } })).toBe(false)
    expect(isFailureText({ code: 'session-running', params: [1] })).toBe(false)
    // 字符串数组是合法参数（原因清单）：浏览器半按该语言的列表分隔符拼。
    expect(isFailureText({ code: 'rollback-incomplete', params: { reasons: ['a', 'b'] } })).toBe(true)
    expect(isFailureText({ code: 'rollback-incomplete', params: { reasons: ['a', 1] } })).toBe(false)
    expect(isFailureText(null)).toBe(false)
    expect(isFailureText('session-running')).toBe(false)
  })

  it('给任意抛出物挂码：细节合并，message 不动', () => {
    const error = attachFailureText(
      Object.assign(new Error('boom'), { details: { removed: 1 } }),
      failureText('ledger-failed', { cause: 'boom' }),
    )
    expect((error as unknown as { details: Record<string, unknown> }).details).toEqual({
      removed: 1,
      [FAILURE_TEXT_DETAILS_KEY]: { code: 'ledger-failed', params: { cause: 'boom' } },
    })
    expect(error.message).toBe('boom')
  })
})
