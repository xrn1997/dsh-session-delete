import { describe, expect, it } from 'vitest'
import {
  decodeCursor,
  encodeCursor,
  findRanges,
  hashQuery,
  normalizeQuery,
  snippetOf,
  windowOf,
} from '../src/trash/search-text.js'

describe('normalizeQuery', () => {
  it('trim 并小写，空串回 undefined', () => {
    expect(normalizeQuery('  Attach  ')).toBe('attach')
    expect(normalizeQuery('   ')).toBe(undefined)
    expect(normalizeQuery('')).toBe(undefined)
  })

  it('中文原样保留', () => {
    expect(normalizeQuery('  附件 ')).toBe('附件')
  })
})

describe('findRanges', () => {
  it('大小写不敏感、按出现序', () => {
    expect(findRanges('附件 red 附件', '附件')).toEqual([[0, 2], [7, 9]])
    expect(findRanges('RED red', 'red')).toEqual([[0, 3], [4, 7]])
  })

  it('正则元字符按字面匹配', () => {
    expect(findRanges('a.*b (x)', '.*')).toEqual([[1, 3]])
    expect(findRanges('a.*b', '(')).toEqual([])
    expect(findRanges('a+b', '+')).toEqual([[1, 2]])
  })

  it('不重叠：aaaa 里找 aa 只得两处', () => {
    expect(findRanges('aaaa', 'aa')).toEqual([[0, 2], [2, 4]])
  })

  it('空查询与无命中都回空数组', () => {
    expect(findRanges('abc', '')).toEqual([])
    expect(findRanges('abc', 'z')).toEqual([])
  })

  it('emoji 附近的命中下标落在代理对边界上', () => {
    const ranges = findRanges('😀附件😀', '附件')
    expect(ranges).toEqual([[2, 4]])
  })

  it('大小写会展开码元的字符（如 İ）仍落在原文边界上，且不半截命中', () => {
    expect(findRanges('İ', 'İ')).toEqual([[0, 1]])
    expect(findRanges('İhello', 'İ')).toEqual([[0, 1]])
    expect(findRanges('İhello', 'hello')).toEqual([[1, 6]])
    expect(findRanges('İ', 'i')).toEqual([])
  })

  it('变长小写字符触发慢路时，其它词仍按整串小写命中（Final_Sigma）', () => {
    // 「ΟΣ」后面隔着空白才出现 İ：ς 仍处在词尾。逐码点串会把它变成 σ，于是这个本该命中的词静默失配
    // （快路用整串小写本会命中）——慢路只该换下标，不该换匹配内容。
    expect(findRanges('ΟΣ İ', 'ΟΣ')).toEqual([[0, 2]])
    expect(findRanges('ΟΣ İ', 'ος')).toEqual([[0, 2]])
    expect(findRanges('ΟΣ İ', 'İ')).toEqual([[3, 4]])
    // 开窗坐标也在同一条路上重算。
    expect(windowOf('ΟΣ İ附件', '附件', 5, 5).ranges).toEqual([[4, 6]])
  })
})

describe('windowOf', () => {
  it('命中必在窗口内（命中在尾部时向前开窗）', () => {
    const text = `${'x'.repeat(2000)}附件${'y'.repeat(10)}`
    const sliced = windowOf(text, '附件', 300, 300)
    expect(sliced.text).toContain('附件')
    expect(sliced.ranges).toHaveLength(1)
    const [range] = sliced.ranges
    expect(range === undefined ? '' : sliced.text.slice(range[0], range[1])).toBe('附件')
    expect(sliced.truncated).toBe(true)
  })

  it('短文本不开窗也不标截断', () => {
    const sliced = windowOf('只有附件这两个字', '附件', 300, 300)
    expect(sliced.text).toBe('只有附件这两个字')
    expect(sliced.truncated).toBe(false)
    expect(sliced.ranges).toEqual([[2, 4]])
  })

  it('按码点切窗不切坏代理对', () => {
    const text = `${'😀'.repeat(400)}附件`
    const sliced = windowOf(text, '附件', 300, 300)
    expect(sliced.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    expect(sliced.text).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
    expect(sliced.text).toContain('附件')
  })

  it('窗口不补省略号', () => {
    const text = `${'a'.repeat(500)}附件${'b'.repeat(500)}`
    expect(windowOf(text, '附件', 50, 50).text).not.toContain('…')
  })
})

describe('snippetOf', () => {
  it('两端被切时补省略号，且 ranges 在补过省略号的串上重算', () => {
    const text = `${'a'.repeat(500)}附件${'b'.repeat(500)}`
    const sliced = snippetOf(text, '附件', 50, 50)
    expect(sliced.text.startsWith('…')).toBe(true)
    expect(sliced.text.endsWith('…')).toBe(true)
    const [range] = sliced.ranges
    expect(range === undefined ? '' : sliced.text.slice(range[0], range[1])).toBe('附件')
  })

  it('只有首端被切时只补前面', () => {
    const text = `${'a'.repeat(500)}附件`
    const sliced = snippetOf(text, '附件', 20, 100)
    expect(sliced.text.startsWith('…')).toBe(true)
    expect(sliced.text.endsWith('…')).toBe(false)
  })

  it('命中落在文本末尾且 query 长于 after 时不截断匹配词本身', () => {
    const query = 'a'.repeat(80)
    const exact = snippetOf(query, query, 40, 60)
    expect(exact.text).toBe(query)
    expect(exact.truncated).toBe(false)
    expect(exact.ranges).toEqual([[0, 80]])

    const withLongPrefix = snippetOf(`${'x'.repeat(100)}${query}`, query, 40, 60)
    expect(withLongPrefix.text).toBe(`…${'x'.repeat(40)}${query}`)
    expect(withLongPrefix.truncated).toBe(true)
    expect(withLongPrefix.ranges).toEqual([[41, 121]])
  })

  it('搜索字面省略号 … 时不误高亮两端合成的省略号', () => {
    const text = `${'a'.repeat(100)}…${'b'.repeat(100)}`
    const sliced = snippetOf(text, '…', 10, 10)
    expect(sliced.text).toBe(`…${'a'.repeat(10)}…${'b'.repeat(10)}…`)
    expect(sliced.ranges).toEqual([[11, 12]])
  })
})

describe('hashQuery', () => {
  it('同查询同哈希，不同查询不同哈希', () => {
    expect(hashQuery('附件')).toBe(hashQuery('附件'))
    expect(hashQuery('附件')).not.toBe(hashQuery('附件2'))
    expect(hashQuery('附件')).toMatch(/^[0-9a-f]{8}$/)
  })
})

describe('游标', () => {
  const cursor = { v: 1 as const, scope: 'trash' as const, queryHash: hashQuery('附件'), rowId: 'r1', messageIndex: 3, total: 2 }

  it('往返一致', () => {
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor)
  })

  it('messageIndex = -1 合法（表示从这条会话的第一条消息开始）', () => {
    const start = { ...cursor, messageIndex: -1 }
    expect(decodeCursor(encodeCursor(start))).toEqual(start)
  })

  it('畸形、版本不符、字段缺失都回 undefined 而不抛', () => {
    expect(decodeCursor('%%%')).toBe(undefined)
    expect(decodeCursor('')).toBe(undefined)
    expect(decodeCursor(Buffer.from(JSON.stringify({ v: 2 })).toString('base64url'))).toBe(undefined)
    expect(decodeCursor(Buffer.from(JSON.stringify({ ...cursor, scope: 'other' })).toString('base64url'))).toBe(undefined)
    expect(decodeCursor(Buffer.from(JSON.stringify({ ...cursor, messageIndex: -2 })).toString('base64url'))).toBe(undefined)
    expect(decodeCursor(Buffer.from(JSON.stringify({ ...cursor, messageIndex: 1.5 })).toString('base64url'))).toBe(undefined)
    expect(decodeCursor(Buffer.from(JSON.stringify({ ...cursor, total: -1 })).toString('base64url'))).toBe(undefined)
    expect(decodeCursor(Buffer.from(JSON.stringify({ ...cursor, total: 1.5 })).toString('base64url'))).toBe(undefined)
  })
})