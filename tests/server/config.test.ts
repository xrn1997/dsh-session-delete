import Schema from '@deepseek-ai/schemastery'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../../src/server/index.js'
import { Config, DEFAULT_CONFIG, normalizeConfig } from '../../src/server/config.js'
import { OFFICIAL_SESSION_DELETE_API_PREFIX } from '../../src/shared/routes.js'
import { AGENT_OFF, AGENT_PERMISSIONS, PURGE_ACCESS } from '../../src/shared/wire.js'

/** `apply` 的最小假 ctx（窄镜像）：`effect` 当场执行回调，与真 Cordis 同形，路由注册才看得见；
 *  注册来的路由整条留住，激活用例才能真正打一次读支；其余服务缺席即可——激活路径不读它们。 */
function makeApplyCtx() {
  const registered: Array<{
    readonly path: string
    readonly fetch: (request: Request) => Promise<Response>
  }> = []
  const ctx = {
    inject: vi.fn(),
    effect: (run: () => unknown) => {
      run()
      return () => {}
    },
    get: (name: string) =>
      name === 'connection'
        ? {
            fetch: {
              register: (route: (typeof registered)[number]) => {
                registered.push(route)
                return async () => {}
              },
            },
          }
        : undefined,
  }
  return { ctx, registered }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Config · 可调项（ADR-0110 / 0111）', () => {
  it('默认接管系统删除，按 profile 允许显式关闭', () => {
    expect(normalizeConfig({}).takeOverDelete).toBe(true)
    expect(normalizeConfig({ takeOverDelete: false }).takeOverDelete).toBe(false)
    expect(() => normalizeConfig({ takeOverDelete: 'false' })).toThrow()
  })
  it('「其他」入口缺省自动检测，仅允许三种显示方式，宿主修改后热生效', () => {
    expect(normalizeConfig({}).integrationDisplay).toBe('auto')
    for (const integrationDisplay of ['auto', 'always', 'hidden']) {
      expect(normalizeConfig({ integrationDisplay }).integrationDisplay).toBe(integrationDisplay)
    }
    expect(() => normalizeConfig({ integrationDisplay: 'bad' })).toThrow()
    let value = 'always'
    const config = normalizeConfig({
      integrationDisplay: { [Symbol.for('cosmokit.volatile.write')]: true, get: () => value },
    })
    expect(config.integrationDisplay).toBe('always')
    value = 'hidden'
    expect(config.integrationDisplay).toBe('hidden')
  })

  it('Config 是 native Schemastery：宿主才能投影字段（Config.listConfigs / dump-config-schema）', () => {
    expect(Reflect.get(Config, Symbol.for('schemastery'))).toBe(true)
    expect(typeof Config.type).toBe('string')
    expect(Config.meta).toBeTruthy()
  })

  it('宿主逐字段活值保持引用，未知子键不参与授权', () => {
    const raw = Config({})
    expect(Config.dict?.agent?.meta.volatile).toBeFalsy()
    expect(Config.dict?.agent?.dict?.list?.meta.volatile).toBe(true)
    const resolved = normalizeConfig(raw)
    expect(resolved.agent?.list).toBe('deny')
    expect(resolved.maxAttachmentBytes).toBe(20 * 1024 * 1024)
    const write: unique symbol = Symbol.for('cosmokit.volatile.write')
    type Ref = { [write](next: unknown): void }
    const live = raw as unknown as { agent: { list: Ref }; maxAttachmentBytes: Ref }
    live.agent.list[write]('ask')
    live.maxAttachmentBytes[write](1024 * 1024)
    expect(resolved.agent?.list).toBe('ask')
    expect(resolved.maxAttachmentBytes).toBe(1024 * 1024)
  })

  it('活 Config 经宿主 toJSON 往返后仍能校验当前值（表单解码依赖这一步）', () => {
    const serialized = JSON.parse(JSON.stringify(Config.toJSON())) as Parameters<typeof Schema>[0]
    const rebuilt = new Schema(serialized)
    expect(() => rebuilt(DEFAULT_CONFIG)).not.toThrow()
    expect(() => rebuilt({ ...DEFAULT_CONFIG, agent: { ...AGENT_OFF, purge: 'ask' } })).not.toThrow()
  })

  it('缺省 / 空对象回默认值', () => {
    expect(normalizeConfig(undefined)).toEqual(DEFAULT_CONFIG)
    expect(normalizeConfig(null)).toEqual(DEFAULT_CONFIG)
    expect(normalizeConfig({})).toEqual(DEFAULT_CONFIG)
  })

  it('Agent 总开关与各工具默认关闭，彻底删除仅支持禁止 / 会话确认 / 仅在回收站核对三档', () => {
    const agent = { enabled: false, list: 'deny', preview: 'deny', trash: 'deny', restore: 'deny', purge: 'deny' }
    expect(normalizeConfig({}).agent).toEqual(agent)
    expect(normalizeConfig({ agent: { enabled: true, list: 'allow' } }).agent).toEqual({
      ...agent,
      enabled: true,
      list: 'allow',
    })
    for (const purge of ['deny', 'confirm', 'manual']) {
      expect(normalizeConfig({ agent: { enabled: true, purge } }).agent).toEqual({ ...agent, enabled: true, purge })
    }
    expect(normalizeConfig({ agent: { purge: 'ask' } }).agent).toEqual({ ...agent, purge: 'confirm' })
    expect(() => normalizeConfig({ agent: { purge: 'allow' } })).toThrow()
    expect(() => normalizeConfig({ agent: { purge: 'unknown' } })).toThrow()
    expect(() => normalizeConfig({ agent: { trash: 'manual' } })).toThrow()
    expect(() => normalizeConfig({ agent: { enabled: 'true' } })).toThrow()
  })

  it('旧的彻底删除 ask 在宿主 Config 与共享配置读面都按 confirm 读回', () => {
    const validated = Config['~standard'].validate({ agent: { purge: 'ask' } })
    expect('value' in validated).toBe(true)
    if ('value' in validated) expect(normalizeConfig(validated.value).agent?.purge).toBe('confirm')
    expect(normalizeConfig(Config({ agent: { purge: 'ask' } })).agent?.purge).toBe('confirm')
    expect(AGENT_PERMISSIONS.parse({ ...AGENT_OFF, purge: 'ask' }).purge).toBe('confirm')
    expect(PURGE_ACCESS).not.toContain('ask')
  })

  it('Agent 权限内的未知子键跟随未知键策略：默认拒收，激活期剥离并告警', () => {
    const seen: Array<readonly string[]> = []
    const out = normalizeConfig(
      { agent: { enabled: true, list: 'allow', futureTool: 'ask' } },
      { unknownKeys: 'strip', onUnknownKeys: (keys) => seen.push(keys) },
    )
    expect(out.agent).toEqual({
      enabled: true,
      list: 'allow',
      preview: 'deny',
      trash: 'deny',
      restore: 'deny',
      purge: 'deny',
    })
    expect(seen).toEqual([['agent.futureTool']])
    expect(() =>
      normalizeConfig({
        agent: {
          enabled: false,
          list: 'deny',
          preview: 'deny',
          trash: 'deny',
          restore: 'deny',
          purge: 'deny',
          futureTool: 'ask',
        },
      }),
    ).toThrow('未知配置项：agent.futureTool')
  })

  it('显式 null 字段按缺省值处理（Schemastery 平台语义）', () => {
    expect(normalizeConfig({ orphanPreviewLimit: null })).toEqual(DEFAULT_CONFIG)
    expect(normalizeConfig({ maxAttachmentBytes: null })).toEqual(DEFAULT_CONFIG)
    expect(normalizeConfig({ agent: null }).agent).toEqual(DEFAULT_CONFIG.agent)
    expect(normalizeConfig({ agent: { enabled: null, list: null, purge: null } }).agent).toEqual(DEFAULT_CONFIG.agent)
  })

  it('部分字段合并默认值', () => {
    expect(normalizeConfig({ orphanPreviewLimit: 10 })).toEqual({ ...DEFAULT_CONFIG, orphanPreviewLimit: 10 })
  })

  it('非法值响亮抛错：非对象 / 非整数 / 越界', () => {
    expect(() => normalizeConfig([])).toThrow('对象')
    expect(() => normalizeConfig({ orphanPreviewLimit: 0 })).toThrow('配置项 orphanPreviewLimit 需为 1..10000 的整数')
    expect(() => normalizeConfig({ orphanPreviewLimit: 10_000 + 1 })).toThrow('orphanPreviewLimit')
    expect(() => normalizeConfig({ orphanPreviewLimit: 1.5 })).toThrow('orphanPreviewLimit')
    expect(() => normalizeConfig({ maxAttachmentBytes: 'x' })).toThrow('maxAttachmentBytes')
    expect(() => normalizeConfig({ maxAttachmentBytes: 200 * 1024 * 1024 + 1 })).toThrow('maxAttachmentBytes')
    expect(() => normalizeConfig({ maxJsonRefBytes: 100 * 1024 * 1024 + 1 })).toThrow('maxJsonRefBytes')
  })

  it('未知键默认拒收：写入口与直接调用都不放行', () => {
    expect(() => normalizeConfig({ nope: 1 })).toThrow('未知配置项：nope')
  })

  it('`~standard` 桥交回归一值或 issues（宿主激活校验走这条）', () => {
    expect(normalizeConfig(Config({ orphanPreviewLimit: 5 }))).toEqual({ ...DEFAULT_CONFIG, orphanPreviewLimit: 5 })
    const bad = Config['~standard'].validate({ orphanPreviewLimit: 0 })
    expect('issues' in bad).toBe(true)
    if ('issues' in bad) expect(bad.issues?.[0]?.message).toContain('orphanPreviewLimit')
  })

  it('`~standard` 桥不剥离未知键：剥离只能发生在归一这一层', () => {
    const result = Config['~standard'].validate({ unknownKnob: 1 })
    expect('value' in result).toBe(true)
    if ('value' in result) expect(result.value).toHaveProperty('unknownKnob', 1)
  })

  it('strip 模式剥离未知键并在值校验通过后回调一次', () => {
    const seen: Array<readonly string[]> = []
    const out = normalizeConfig(
      { orphanPreviewLimit: 10, nope: 1, legacyKey: 2 },
      { unknownKeys: 'strip', onUnknownKeys: (keys) => seen.push(keys) },
    )
    expect(out).toEqual({ ...DEFAULT_CONFIG, orphanPreviewLimit: 10 })
    expect(out).not.toHaveProperty('nope')
    expect(out).not.toHaveProperty('legacyKey')
    expect(seen).toEqual([['nope', 'legacyKey']])
    // 全是未知键时归一成整份默认值，不抛。
    expect(normalizeConfig({ nope: 1 }, { unknownKeys: 'strip' })).toEqual(DEFAULT_CONFIG)
    // 没有未知键时一次都不告警：别把空数组也当「剥离了点什么」。
    const quiet = vi.fn()
    expect(normalizeConfig({ orphanPreviewLimit: 10 }, { unknownKeys: 'strip', onUnknownKeys: quiet })).toEqual({
      ...DEFAULT_CONFIG,
      orphanPreviewLimit: 10,
    })
    expect(quiet).not.toHaveBeenCalled()
  })

  it('strip 模式仍对已知键的坏值响亮抛错，且不发未知键告警', () => {
    const seen: string[][] = []
    expect(() =>
      normalizeConfig(
        { orphanPreviewLimit: 0, nope: 1 },
        { unknownKeys: 'strip', onUnknownKeys: (keys) => seen.push([...keys]) },
      ),
    ).toThrow('配置项 orphanPreviewLimit 需为 1..10000 的整数')
    expect(seen).toEqual([])
  })

  it('坏值让插件激活失败：apply 第一步就校验，不拿半套配置启动', () => {
    expect(() => apply({} as never, { maxAttachmentBytes: 0 })).toThrow(
      '配置项 maxAttachmentBytes 需为 1..209715200 的整数',
    )
  })

  it('激活期剥离未知键并告警：插件照常装配、归一值只含已知键（ADR-0111）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { ctx, registered } = makeApplyCtx()
    expect(() => apply(ctx as never, { orphanPreviewLimit: 10, nope: 1 })).not.toThrow()
    expect(registered.map((route) => route.path)).not.toContain(`${OFFICIAL_SESSION_DELETE_API_PREFIX}/config`)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('nope'))
  })
})
