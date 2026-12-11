// 高亮切片（`src/client/features/search/search-text.tsx`）：区间坐标就是这段文字自己的下标，坏数据不许丢字。
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { highlight } from '../../../../src/client/features/search/search-text.js'

const textOf = (nodes: ReturnType<typeof highlight>): string =>
  nodes
    .map((node) => (typeof node === 'string' ? node : (node as { props?: { children?: unknown } }).props?.children))
    .join('')

describe('highlight', () => {
  it('无区间时整段原样返回', () => {
    const nodes = highlight('没有命中的一句话', [])
    expect(nodes).toEqual(['没有命中的一句话'])
  })

  it('命中段包成 mark，前后文字原样保留（不丢字、不乱序）', () => {
    const nodes = highlight('前面附件后面', [[2, 4]])
    expect(textOf(nodes)).toBe('前面附件后面')
    const { container } = render(<span>{nodes}</span>)
    expect(container.querySelector('mark')?.textContent).toBe('附件')
  })

  it('多处命中各包一层', () => {
    const { container } = render(
      <span>
        {highlight('附件与附件', [
          [0, 2],
          [3, 5],
        ])}
      </span>,
    )
    expect([...container.querySelectorAll('mark')].map((node) => node.textContent)).toEqual(['附件', '附件'])
  })

  it('重叠区间被夹掉，不吞并、不重复输出', () => {
    const nodes = highlight('abcdef', [
      [0, 3],
      [1, 5],
    ])
    expect(textOf(nodes)).toBe('abcdef')
  })

  it('越界区间夹进文字长度内', () => {
    const nodes = highlight('abc', [[1, 99]])
    expect(textOf(nodes)).toBe('abc')
  })

  it('空区间不产生 mark', () => {
    const { container } = render(<span>{highlight('abc', [[1, 1]])}</span>)
    expect(container.querySelector('mark')).toBeNull()
  })
})
