import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { createDeleteActionScene } from '../../../src/client/state/delete-action.js'

describe('deleteAction 请求队列', () => {
  it('不同会话连续请求按队首依次消费；同一会话已在队列时不重复入队', () => {
    const scene = createDeleteActionScene()
    const { result, rerender } = renderHook(() => scene.use())
    expect(result.current).toBeNull()

    act(() => {
      scene.request({ sessionId: 'a', title: '标题 A' })
      scene.request({ sessionId: 'b', title: '标题 B' })
      scene.request({ sessionId: 'a', title: '标题 A（重复）' })
    })
    rerender()
    expect(result.current).toMatchObject({ sessionId: 'a', title: '标题 A' })

    const first = result.current
    if (first === null) throw new Error('缺少队首请求')
    act(() => {
      scene.clear(first)
    })
    rerender()
    expect(result.current).toMatchObject({ sessionId: 'b', title: '标题 B' })

    const second = result.current
    if (second === null) throw new Error('缺少第二条请求')
    act(() => {
      scene.clear(second)
    })
    rerender()
    expect(result.current).toBeNull()
  })
})
