import { describe, expect, it } from 'vitest'
import { createMessageExtractor, type SessionRecordLike } from '../../../../src/server/services/trash/search-corpus.js'

const collect = (records: readonly SessionRecordLike[], maxChars = 1_000_000) => {
  const seen: string[] = []
  const extractor = createMessageExtractor(
    (message) => {
      seen.push(`${message.role}:${message.text}`)
    },
    { maxChars },
  )
  for (const record of records) extractor.feed(record)
  return { seen, result: extractor.finish(), extractor }
}

const user = (text: string, time = 1): SessionRecordLike => ({
  type: 'user/message',
  time,
  data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
})
const injection = (text: string, time = 1): SessionRecordLike => ({
  type: 'user/message',
  time,
  data: { source: { kind: 'injection' }, content: [{ type: 'text', text }] },
})
const assistant = (parts: readonly unknown[], time = 2): SessionRecordLike => ({
  type: 'assistant/message',
  time,
  data: { message: { content: parts } },
})

describe('createMessageExtractor', () => {
  it('只收用户与助手文字，注入/思考/工具/系统/压缩都不进', () => {
    const { seen } = collect([
      user('提问'),
      injection('注入'),
      assistant([
        { type: 'text', text: '回答' },
        { type: 'reasoning', text: '思考' },
      ]),
      { type: 'tool/call', time: 4, data: { name: 'grep', arguments: '{"q":"附件"}' } },
      { type: 'tool/result', time: 5, data: { message: { content: [{ type: 'text', text: '工具结果' }] } } },
      { type: 'system/message', time: 6, data: { message: { content: [{ type: 'text', text: '系统' }] } } },
      { type: 'compaction/summary', time: 7, data: { summary: '压缩' } },
    ])
    expect(seen).toEqual(['user:提问', 'assistant:回答'])
  })

  it('不认的 source.kind 不算用户消息', () => {
    const { seen } = collect([
      { type: 'user/message', time: 1, data: { source: { kind: 'tool' }, content: [{ type: 'text', text: 'x' }] } },
    ])
    expect(seen).toEqual([])
  })

  it('用户斜杠命令 command/run 作为用户消息进入语料；非用户与非提问命令不进', () => {
    const { seen } = collect([
      {
        type: 'command/run',
        time: 1,
        data: { commandId: 'c1', name: 'goal', args: ' 优化界面', source: { kind: 'user' } },
      },
      { type: 'command/run', time: 2, data: { commandId: 'c2', name: 'other', args: ' x', source: { kind: 'tool' } } },
      {
        type: 'command/run',
        time: 3,
        data: { commandId: 'c3', name: 'plan', args: ' 调研', source: { kind: 'user' } },
      },
      user('调研', 4),
    ])
    expect(seen).toEqual(['user:/goal 优化界面', 'user:调研'])
  })

  it('空正文不占序号也不计字符', () => {
    const seen: number[] = []
    const extractor = createMessageExtractor(
      (message) => {
        seen.push(message.index)
      },
      { maxChars: 1_000_000 },
    )
    extractor.feed({ type: 'user/message', time: 1, data: { source: { kind: 'user' }, content: [] } })
    extractor.feed(user('有'))
    extractor.feed({
      type: 'user/message',
      time: 3,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '   ' }] },
    })
    extractor.feed(user('又有'))
    expect(seen).toEqual([0, 1])
    expect(extractor.finish()).toEqual({ ok: true, count: 2, chars: 3 })
  })

  it('助手消息里的多个 text 段按换行连接', () => {
    const { seen } = collect([
      assistant([
        { type: 'text', text: '第一段' },
        { type: 'text', text: '第二段' },
      ]),
    ])
    expect(seen).toEqual(['assistant:第一段\n第二段'])
  })

  it('累计字符超预算回 too-large 并停喂', () => {
    const seen: string[] = []
    const extractor = createMessageExtractor(
      (message) => {
        seen.push(message.text)
      },
      { maxChars: 3 },
    )
    extractor.feed(user('四个字符'))
    expect(extractor.finish()).toEqual({ ok: false, kind: 'too-large' })
    extractor.feed(user('再来一条'))
    expect(seen).toEqual([])
  })

  it('刚好等于预算不算超', () => {
    const { result } = collect([user('三个字')], 3)
    expect(result).toEqual({ ok: true, count: 1, chars: 3 })
  })

  it('回调返回 false 提前停机，不再收后面的消息', () => {
    let calls = 0
    const extractor = createMessageExtractor(
      () => {
        calls += 1
        return false
      },
      { maxChars: 1_000_000 },
    )
    extractor.feed(user('一'))
    extractor.feed(user('二'))
    expect(calls).toBe(1)
  })

  it('回调停机只停收集、不停计账：后续消息继续计字符，预算结论按整条会话成立', () => {
    const seen: string[] = []
    const extractor = createMessageExtractor(
      (message) => {
        seen.push(message.text)
        return false
      },
      { maxChars: 5 },
    )
    extractor.feed(user('一二三'))
    extractor.feed(user('四五六'))
    // 不再产出消息，但第二个消息的 3 个字符计入预算 ⇒ 整条会话判超。
    expect(seen).toEqual(['一二三'])
    expect(extractor.finish()).toEqual({ ok: false, kind: 'too-large' })
  })

  it('finish() 可重复调用，回同一个结果', () => {
    const { extractor } = collect([user('一条')])
    expect(extractor.finish()).toEqual(extractor.finish())
  })
})
