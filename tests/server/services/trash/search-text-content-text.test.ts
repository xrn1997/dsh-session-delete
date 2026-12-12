// 主 subject：`src/server/services/trash/search-text.ts`。文件按主 subject 落位（目录与 `src/` 严格 1:1 镜像）。
import { describe, expect, it } from 'vitest'
import { contentText } from '../../../../src/server/services/trash/search-text.js'

describe('contentText', () => {
  it('把 text 段按换行连接并 trim', () => {
    expect(contentText([{ type: 'text', text: ' 第一行 ' }, { type: 'image' }, { type: 'text', text: '第二行' }])).toBe(
      '第一行 \n第二行',
    )
  })

  it('非数组、非 text 段、缺 text 都当空串', () => {
    expect(contentText('不是数组')).toBe('')
    expect(contentText(undefined)).toBe('')
    expect(contentText([{ type: 'tool_call' }, null])).toBe('')
    expect(contentText([{ type: 'text' }])).toBe('')
  })

  it('只有空白也算空串', () => {
    expect(contentText([{ type: 'text', text: '   ' }])).toBe('')
  })
})
