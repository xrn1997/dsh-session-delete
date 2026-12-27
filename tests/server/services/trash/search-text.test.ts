import { describe, expect, it } from 'vitest'
import { forAll } from '../../../support/prng.js'
import {
  decodeCursor,
  encodeCursor,
  findRanges,
  hashQuery,
  normalizeQuery,
  sessionIdNeedleOf,
  snippetOf,
  windowOf,
} from '../../../../src/server/services/trash/search-text.js'

describe('normalizeQuery', () => {
  it('trim 并小写，空串回 undefined', () => {
    expect(normalizeQuery('  Attach  ')).toBe('attach')
    expect(normalizeQuery('   ')).toBe(undefined)
    expect(normalizeQuery('')).toBe(undefined)
  })
})

describe('findRanges', () => {
  it('大小写不敏感、按出现序', () => {
    expect(findRanges('附件 red 附件', '附件')).toEqual([
      [0, 2],
      [7, 9],
    ])
    expect(findRanges('RED red', 'red')).toEqual([
      [0, 3],
      [4, 7],
    ])
  })

  it('不重叠：aaaa 里找 aa 只得两处', () => {
    expect(findRanges('aaaa', 'aa')).toEqual([
      [0, 2],
      [2, 4],
    ])
  })

  it('空查询与无命中都回空数组', () => {
    expect(findRanges('abc', '')).toEqual([])
    expect(findRanges('abc', 'z')).toEqual([])
  })

  it('反例 C7：孤立代理项与 İ 慢路径、快路径结果始终一致（不劈开 emoji 代理对）', () => {
    expect(findRanges('a😀\ud83d', '\ud83d')).toEqual([[3, 4]])
    expect(findRanges('İa😀\ud83d', '\ud83d')).toEqual([[4, 5]])
    forAll(0xf19d, 80, (rng) => {
      const tokens = ['a', 'A', 'b', '😀', '\ud83d', '\ude00', '中', ' ']
      const base = Array.from({ length: rng.int(1, 20) }, () => rng.pick(tokens)).join('')
      const query = Array.from({ length: rng.int(1, 3) }, () => rng.pick(tokens)).join('')
      const fast = findRanges(base, query)
      const slow = findRanges(`İ${base}`, query).map(([s, e]) => [s - 1, e - 1])
      expect(fast).toEqual(slow)
    })
  })
})

describe('sessionIdNeedleOf', () => {
  const id = 'session-b8aa2680-a54b-4f54-9383-5dd847db4772'

  it('完整 id 与去公共前缀的片段都命中，交回的针能直接用于高亮', () => {
    expect(sessionIdNeedleOf(id, id)).toBe(id)
    expect(sessionIdNeedleOf(id, 'b8aa2680')).toBe('b8aa2680')
    expect(sessionIdNeedleOf(id, 'session-b8aa2680')).toBe('session-b8aa2680')
    expect(sessionIdNeedleOf(id, 'SESSION-B8AA')).toBe('session-b8aa')
  })

  it('公共前缀与短于 4 个字符的片段不横扫回收站', () => {
    expect(sessionIdNeedleOf(id, 'session')).toBeUndefined()
    expect(sessionIdNeedleOf(id, 'session-')).toBeUndefined()
    expect(sessionIdNeedleOf(id, 'b8a')).toBeUndefined()
    expect(sessionIdNeedleOf(id, 'b8aa')).toBe('b8aa')
  })

  it('完整 id 相等不受片段下限影响（去掉前缀后的短 id 也能查）', () => {
    expect(sessionIdNeedleOf('session-ab', 'session-ab')).toBe('session-ab')
    expect(sessionIdNeedleOf('ab', 'ab')).toBe('ab')
    expect(sessionIdNeedleOf('ab', 'session-ab')).toBe('ab')
  })

  it('查询带前缀、id 没有前缀时只高亮 id 里真实存在的那一段', () => {
    expect(sessionIdNeedleOf('b8aa2680-a54b', 'session-b8aa')).toBe('b8aa')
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
  const cursor = {
    v: 1 as const,
    scope: 'trash' as const,
    queryHash: hashQuery('附件'),
    rowId: 'r1',
    messageIndex: 3,
    total: 2,
  }

  it('新旧游标均可解码，语料摘要完整往返', () => {
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor)
    const current = { ...cursor, v: 2 as const, revision: 'a'.repeat(64) }
    expect(decodeCursor(encodeCursor(current))).toEqual(current)
  })

  it.each([undefined, '', 42, 'a'.repeat(63), 'z'.repeat(64)])('新游标拒绝非法语料摘要 %s', (revision) => {
    const raw = Buffer.from(JSON.stringify({ ...cursor, v: 2, revision })).toString('base64url')
    expect(decodeCursor(raw)).toBeUndefined()
  })

  it('messageIndex = -1 合法（表示从这条会话的第一条消息开始）', () => {
    const start = { ...cursor, messageIndex: -1 }
    expect(decodeCursor(encodeCursor(start))).toEqual(start)
  })

  it('畸形、版本不符、字段缺失都回 undefined 而不抛', () => {
    expect(decodeCursor('%%%')).toBe(undefined)
    expect(decodeCursor('')).toBe(undefined)
    expect(decodeCursor(Buffer.from(JSON.stringify({ ...cursor, v: 3 })).toString('base64url'))).toBe(undefined)
    expect(decodeCursor(Buffer.from(JSON.stringify({ ...cursor, scope: 'other' })).toString('base64url'))).toBe(
      undefined,
    )
    expect(decodeCursor(Buffer.from(JSON.stringify({ ...cursor, messageIndex: -2 })).toString('base64url'))).toBe(
      undefined,
    )
    expect(decodeCursor(Buffer.from(JSON.stringify({ ...cursor, messageIndex: 1.5 })).toString('base64url'))).toBe(
      undefined,
    )
    expect(decodeCursor(Buffer.from(JSON.stringify({ ...cursor, total: -1 })).toString('base64url'))).toBe(undefined)
    expect(decodeCursor(Buffer.from(JSON.stringify({ ...cursor, total: 1.5 })).toString('base64url'))).toBe(undefined)
  })
})
