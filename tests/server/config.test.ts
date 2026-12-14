import { describe, expect, it } from 'vitest'
import { apply } from '../../src/server/index.js'
import { Config, DEFAULT_CONFIG, normalizeConfig } from '../../src/server/config.js'

describe('Config · 可调项（ADR-0110）', () => {
  it('Config 是 native Schemastery：宿主才能投影字段（Config.listConfigs / dump-config-schema）', () => {
    expect(Reflect.get(Config, Symbol.for('schemastery'))).toBe(true)
    expect(typeof Config.type).toBe('string')
    expect(Config.meta).toBeTruthy()
  })

  it('缺省 / 空对象回默认值', () => {
    expect(normalizeConfig(undefined)).toEqual(DEFAULT_CONFIG)
    expect(normalizeConfig(null)).toEqual(DEFAULT_CONFIG)
    expect(normalizeConfig({})).toEqual(DEFAULT_CONFIG)
  })

  it('显式 null 字段按缺省值处理（Schemastery 平台语义）', () => {
    expect(normalizeConfig({ orphanPreviewLimit: null })).toEqual(DEFAULT_CONFIG)
    expect(normalizeConfig({ maxAttachmentBytes: null })).toEqual(DEFAULT_CONFIG)
  })

  it('部分字段合并默认值', () => {
    expect(normalizeConfig({ orphanPreviewLimit: 10 })).toEqual({ ...DEFAULT_CONFIG, orphanPreviewLimit: 10 })
  })

  it('非法值响亮抛错：未知键 / 非对象 / 非整数 / 越界', () => {
    expect(() => normalizeConfig({ nope: 1 })).toThrow('未知配置项')
    expect(() => normalizeConfig([])).toThrow('对象')
    expect(() => normalizeConfig({ orphanPreviewLimit: 0 })).toThrow('配置项 orphanPreviewLimit 需为 1..10000 的整数')
    expect(() => normalizeConfig({ orphanPreviewLimit: 10_000 + 1 })).toThrow('orphanPreviewLimit')
    expect(() => normalizeConfig({ orphanPreviewLimit: 1.5 })).toThrow('orphanPreviewLimit')
    expect(() => normalizeConfig({ maxAttachmentBytes: 'x' })).toThrow('maxAttachmentBytes')
    expect(() => normalizeConfig({ maxAttachmentBytes: 200 * 1024 * 1024 + 1 })).toThrow('maxAttachmentBytes')
    expect(() => normalizeConfig({ maxJsonRefBytes: 100 * 1024 * 1024 + 1 })).toThrow('maxJsonRefBytes')
  })

  it('`~standard` 桥交回归一值或 issues（宿主激活校验走这条）', () => {
    expect(Config['~standard'].validate({ orphanPreviewLimit: 5 })).toEqual({
      value: { ...DEFAULT_CONFIG, orphanPreviewLimit: 5 },
    })
    const bad = Config['~standard'].validate({ orphanPreviewLimit: 0 })
    expect('issues' in bad).toBe(true)
    if ('issues' in bad) expect(bad.issues?.[0]?.message).toContain('orphanPreviewLimit')
  })

  it('`~standard` 桥不剥离未知键：未知键的拒绝只靠归一', () => {
    const result = Config['~standard'].validate({ unknownKnob: 1 })
    expect('value' in result).toBe(true)
    if ('value' in result) expect(result.value).toHaveProperty('unknownKnob', 1)
    expect(() => normalizeConfig({ unknownKnob: 1 })).toThrow('未知配置项')
  })

  it('坏配置让插件激活失败：apply 第一步就校验，不拿半套配置启动', () => {
    expect(() => apply({} as never, { nope: 1 })).toThrow('未知配置项')
    expect(() => apply({} as never, { maxAttachmentBytes: 0 })).toThrow(
      '配置项 maxAttachmentBytes 需为 1..209715200 的整数',
    )
  })
})
