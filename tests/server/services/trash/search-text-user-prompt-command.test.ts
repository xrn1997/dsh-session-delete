// 主 subject：`src/server/services/trash/search-text.ts`。文件按主 subject 落位（目录与 `src/` 严格 1:1 镜像）。
import { describe, expect, it } from 'vitest'
import { userPromptCommandText } from '../../../../src/server/services/trash/search-text.js'

describe('userPromptCommandText', () => {
  it('只收 source.kind 为 user 的 /goal 提问命令', () => {
    expect(userPromptCommandText({ name: 'goal', args: ' 优化界面', source: { kind: 'user' } })).toBe('/goal 优化界面')
    expect(userPromptCommandText({ name: 'goal', args: ' 优化界面', source: { kind: 'tool' } })).toBe('')
    expect(userPromptCommandText({ name: 'goal', args: ' 优化界面' })).toBe('')
    expect(userPromptCommandText({ name: 'plan', args: ' 调研', source: { kind: 'user' } })).toBe('')
    expect(userPromptCommandText(null)).toBe('')
  })

  it('缺参、纯空白与尾随空白都不留脏字符', () => {
    expect(userPromptCommandText({ name: 'goal', source: { kind: 'user' } })).toBe('/goal')
    expect(userPromptCommandText({ name: 'goal', args: '', source: { kind: 'user' } })).toBe('/goal')
    expect(userPromptCommandText({ name: 'goal', args: '   ', source: { kind: 'user' } })).toBe('/goal')
    expect(userPromptCommandText({ name: 'goal', args: ' 优化界面  ', source: { kind: 'user' } })).toBe(
      '/goal 优化界面',
    )
  })

  it('args 不带分隔空白时补一个空格', () => {
    expect(userPromptCommandText({ name: 'goal', args: '优化界面', source: { kind: 'user' } })).toBe('/goal 优化界面')
  })
})
