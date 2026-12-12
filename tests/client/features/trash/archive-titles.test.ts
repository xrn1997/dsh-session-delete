/**
 * 归档窗口补读的纯函数：补丁只填空格、只补冷行、已问过的 id 不重复发。
 */
import { describe, expect, it } from 'vitest'
import {
  mergeArchiveTitles,
  nextFillChunk,
  type ArchiveTitlePatch,
} from '../../../../src/client/features/trash/archive-titles.js'
import { archiveRow as row } from '../../support/fixtures.js'

const patch = (title: string, label?: string): ArchiveTitlePatch => ({
  title,
  ...(label === undefined ? {} : { label }),
})

describe('mergeArchiveTitles', () => {
  it('空标题被补；非空标题不被覆盖（服务端后来的真值优先）', () => {
    const rows = [row('a'), row('b', { title: '暖行' })]
    const merged = mergeArchiveTitles(
      rows,
      new Map([
        ['a', patch('甲')],
        ['b', patch('新标题')],
      ]),
    )
    expect(merged?.map((r) => [r.sessionId, r.title])).toEqual([
      ['a', '甲'],
      ['b', '暖行'],
    ])
  })

  it('label 只补缺的；title 为空串的补丁不抹掉已有标题', () => {
    const merged = mergeArchiveTitles(
      [row('a', { title: '前代标题' }), row('kid', { subagent: true })],
      new Map([
        ['a', patch('')],
        ['kid', patch('', '子任务名')],
      ]),
    )
    expect(merged?.[0]?.title).toBe('前代标题')
    expect(merged?.[1]?.label).toBe('子任务名')
  })

  it('冷行的非空补丁覆盖 predecessor 标题（回来就地换名）；暖行的非空标题仍不被覆盖', () => {
    const merged = mergeArchiveTitles(
      [row('cold', { title: '前代标题', cold: true }), row('warm', { title: '暖行' })],
      new Map([
        ['cold', patch('本次折出')],
        ['warm', patch('别的标题')],
      ]),
    )
    expect(merged?.[0]?.title).toBe('本次折出')
    expect(merged?.[1]?.title).toBe('暖行')
  })

  it('没有补丁 / 空行集原样交回（null 还是 null）', () => {
    const rows = [row('a')]
    expect(mergeArchiveTitles(rows, new Map())).toBe(rows)
    expect(mergeArchiveTitles(null, new Map([['a', patch('甲')]]))).toBeNull()
  })
})

describe('nextFillChunk', () => {
  it('只取冷行；已补过 / 已问过的不再发；按行序截断', () => {
    const rows = [
      row('warm', { title: '暖' }),
      row('a', { cold: true }),
      row('b', { cold: true }),
      row('c', { cold: true }),
    ]
    const titles = new Map([['b', patch('已补')]])
    const requested = new Set(['c'])
    expect(nextFillChunk(rows, titles, requested, 200)).toEqual(['a'])
    expect(nextFillChunk(rows, new Map(), new Set(), 2)).toEqual(['a', 'b'])
    expect(nextFillChunk(rows, new Map(), new Set(), 0)).toEqual([])
  })
})
