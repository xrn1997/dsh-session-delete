/**
 * `runningOf` 的窄读法：它是菜单动作与两枚勾选行共用的**纯函数**，畸形 state 一律按「没在跑」，
 * 免得宿主投影换形时把整行打空（hook 那一层按 AGENTS §4 不写镜像测试）。
 */
import { describe, expect, it } from 'vitest'
import { runningOf } from '../../../../src/client/features/host/session-live.js'

describe('runningOf（会话在跑的窄读法）', () => {
  it('只认 byId[id].running === true', () => {
    expect(runningOf({ byId: { 'session-a': { running: true } } }, 'session-a')).toBe(true)
    expect(runningOf({ byId: { 'session-a': { running: false } } }, 'session-a')).toBe(false)
  })

  it('别的会话在跑、byId 缺席、整个 state 缺席都不算这一条在跑', () => {
    expect(runningOf({ byId: { 'session-b': { running: true } } }, 'session-a')).toBe(false)
    expect(runningOf({}, 'session-a')).toBe(false)
    expect(runningOf(undefined, 'session-a')).toBe(false)
  })

  it('条目的形状不对（缺项 / 没这一格 / running 非 true）按没在跑', () => {
    expect(runningOf({ byId: { 'session-a': undefined } }, 'session-a')).toBe(false)
    expect(runningOf({ byId: { 'session-a': {} } }, 'session-a')).toBe(false)
  })
})
