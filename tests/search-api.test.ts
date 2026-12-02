// 检索两段的请求面（`src/api/search.ts`）：请求本身不对就 400，不折成「搜到了零条」。
import { describe, expect, it } from 'vitest'
import { searchBodyOf, searchPreviewBodyOf } from '../src/api/search.js'
import { SEARCH_QUERY_MAX } from '../src/shared/wire.js'
import { encodeCursor, hashQuery } from '../src/trash/search-text.js'
import type { SearchBodyFields, SearchPreviewBodyFields } from '../src/shared/wire.js'

/** 通用解析手交回的字段形状：可选项显式给 `undefined`（用户没选），不是缺键。 */
const fields = (over: Partial<SearchBodyFields> = {}): SearchBodyFields => ({
  query: '附件', cursor: undefined, ...over,
})
const previewFields = (over: Partial<SearchPreviewBodyFields> = {}): SearchPreviewBodyFields => ({
  query: '附件', rowId: 'r1', messageIndex: 0, ...over,
})

describe('searchBodyOf', () => {
  it('归一查询串（trim + 小写）并带回游标', () => {
    const cursor = encodeCursor({ v: 1, scope: 'trash', queryHash: hashQuery('附件'), rowId: 'r1', messageIndex: 2 })
    expect(searchBodyOf(fields({ query: '  附件 ', cursor })))
      .toEqual({ query: '附件', cursor })
  })

  it('缺省的可选项是 undefined（不回空串冒充「用户选了」）', () => {
    expect(searchBodyOf(fields())).toEqual({ query: '附件', cursor: undefined })
  })

  it('空白查询串是 400', () => {
    expect(() => searchBodyOf(fields({ query: '   ' }))).toThrowError(/检索词不能是空白/)
  })

  it('超长查询串是 400（不静默截断后搜错东西）', () => {
    expect(() => searchBodyOf(fields({ query: '字'.repeat(SEARCH_QUERY_MAX + 1) })))
      .toThrowError(/最多 100 个字符/)
  })

  it('畸形游标是 400', () => {
    expect(() => searchBodyOf(fields({ cursor: '%%%' }))).toThrowError(/检索游标不认识/)
  })
})

describe('searchPreviewBodyOf', () => {
  it('解析寻址键与消息下标', () => {
    expect(searchPreviewBodyOf(previewFields({ query: ' 附件 ', messageIndex: 3 })))
      .toEqual({ query: '附件', rowId: 'r1', messageIndex: 3 })
  })

  it('空白查询串仍是 400（字段类型/非空由通用解析手先过，这里只管语义）', () => {
    expect(() => searchPreviewBodyOf(previewFields({ query: '  ' }))).toThrowError(/检索词不能是空白/)
  })
})