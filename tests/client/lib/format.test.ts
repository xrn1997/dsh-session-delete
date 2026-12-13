// 格式化跟随宿主语言：宿主把活跃语言同步进 `<html lang>`，这里就抄这个读数（不订阅 locale 服务）。
import { afterEach, describe, expect, it } from 'vitest'
import { activeLocale, formatDateTime, formatNumber } from '../../../src/client/lib/format.js'

afterEach(() => {
  document.documentElement.lang = ''
})

describe('格式化', () => {
  it('数字按 `<html lang>` 分组', () => {
    document.documentElement.lang = 'de'
    expect(formatNumber(1234)).toBe('1.234')
    document.documentElement.lang = 'en'
    expect(formatNumber(1234)).toBe('1,234')
  })

  it('没有 lang 时回退 en（与宿主字典的兜底一致）', () => {
    expect(activeLocale()).toBe('en')
    expect(formatNumber(1234)).toBe('1,234')
  })

  it('日期按 `<html lang>` 排版', () => {
    document.documentElement.lang = 'de'
    expect(formatDateTime(Date.UTC(2026, 0, 2, 3, 4))).toMatch(/2026/u)
  })
})
