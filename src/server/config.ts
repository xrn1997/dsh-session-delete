/** Config 的普通值和 Loader 活引用共用字段定义。未知键只在激活时剥离并告警。 */

import Schema from '@deepseek-ai/schemastery'
import { INTEGRATION_DISPLAY } from '../shared/integration-catalog.js'
import {
  AGENT_ACCESS,
  AGENT_OFF,
  PURGE_ACCESS,
  CONFIG_LIMITS,
  configIntegerError,
  type SessionDeleteConfigWire,
} from '../shared/wire.js'

/** 可调项，字段名是线上契约（`SessionDeleteConfigWire` 的别名）；接受范围住 `CONFIG_LIMITS`。
 *  表单与归一必须同一格，不然会「表单说能存、激活时报越界」。 */
export type SessionDeleteConfig = Readonly<SessionDeleteConfigWire>

export const DEFAULT_CONFIG: SessionDeleteConfig = Object.freeze({
  takeOverDelete: true,
  integrationDisplay: 'auto',
  agent: AGENT_OFF,
  orphanPreviewLimit: 200,
  maxAttachmentBytes: 20 * 1024 * 1024,
  maxJsonRefBytes: 10 * 1024 * 1024,
})

/** 每格 schema 都从 `CONFIG_LIMITS` / `DEFAULT_CONFIG` 派生：表单、wire 与激活校验同一把尺。 */
function configField(key: keyof typeof CONFIG_LIMITS) {
  const { min, max } = CONFIG_LIMITS[key]
  return Schema.natural().min(min).max(max).default(DEFAULT_CONFIG[key])
}

const permission = () => Schema.union([...AGENT_ACCESS]).default('deny')

/** 0.23.0 的彻底删除 `ask` 档已移除；存量配置按输入别名收下，归一（{@link normalizeConfig}）与共享 zod 读面都读成 confirm。
 *  宿主把可调表单的 schema 经 `toJSON()` 发给浏览器再重建，`transform` 的回调过不了这趟 JSON，
 *  重建后的解码会抛错、表单永远停在「正在读当前值」；这里只能写可序列化的联合。 */
const purgePermission = () => Schema.union([...PURGE_ACCESS, 'ask']).default('deny')

/** 旧 `ask` 只在读回时归一；持有活引用的路径也要经这里，不能让 getter 把原值透出去。 */
function normalizePurge(value: unknown): unknown {
  return value === 'ask' ? 'confirm' : value
}

/** 插件 Config：宿主在激活前按它校验，`Config.listConfigs` 与 `--dump-config-schema` 也按它投影。 */
function configSchema(live: boolean) {
  function field<T extends object>(schema: T): T {
    const capability = schema as T & { volatile?: () => T }
    return live && typeof capability.volatile === 'function' ? capability.volatile() : schema
  }
  return Schema.object({
    takeOverDelete: field(Schema.boolean().default(true)),
    integrationDisplay: field(Schema.union([...INTEGRATION_DISPLAY]).default('auto')),
    // 只有叶子可写（ADR-0125）。标记整个 agent 会使宿主在保存其他字段时覆盖未知子键。
    agent: Schema.object({
      enabled: field(Schema.boolean().default(false)),
      list: field(permission()),
      preview: field(permission()),
      trash: field(permission()),
      restore: field(permission()),
      purge: field(purgePermission()),
    }).default(AGENT_OFF),
    orphanPreviewLimit: field(configField('orphanPreviewLimit')),
    maxAttachmentBytes: field(configField('maxAttachmentBytes')),
    maxJsonRefBytes: field(configField('maxJsonRefBytes')),
  })
}
export const Config = configSchema(true)
const plainConfig = configSchema(false)

function liveRef(value: unknown): value is { get(): unknown } {
  return typeof value === 'object' && value !== null && Symbol.for('cosmokit.volatile.write') in value
}
function snapshot(value: unknown) {
  return liveRef(value) ? value.get() : value
}
function bindFields(
  target: object,
  raw: Record<string, unknown>,
  normalize: (name: string, value: unknown) => unknown = (_name, value) => value,
) {
  for (const name of Object.keys(target)) {
    const field = raw[name]
    if (liveRef(field)) {
      Object.defineProperty(target, name, { enumerable: true, get: () => normalize(name, field.get()) })
    }
  }
}

/** schema issue 的 path 首段是不是某个可调项（Standard Schema 的段可能是 `{ key }` 包装）。 */
function isConfigKey(value: unknown): value is keyof SessionDeleteConfigWire {
  return typeof value === 'string' && Object.hasOwn(DEFAULT_CONFIG, value)
}

function configKeyOf(
  issue: { readonly path?: readonly unknown[] | undefined } | undefined,
): keyof SessionDeleteConfigWire | undefined {
  const segment = issue?.path?.[0]
  const key = typeof segment === 'object' && segment !== null ? (segment as { readonly key?: unknown }).key : segment
  return isConfigKey(key) ? key : undefined
}

/** 未知键的处理方式：`'reject'` 是默认（写入口与直接调用），`'strip'` 只给激活入口用（ADR-0111）。
 *  宿主 schema 的 `~standard` 桥对未知键原样穿过，所以剥离只能发生在送进 schema 之前。 */
export interface NormalizeConfigOptions {
  readonly unknownKeys?: 'reject' | 'strip'
  /** `'strip'` 真的丢掉未知键时回调一次；值校验通过后才触发，坏值不叠「忽略了某键」的噪声。 */
  readonly onUnknownKeys?: (keys: readonly string[]) => void
}

/** 把 patch 里的 `config` 归一成完整配置：缺省取默认值（native schema 把字段的显式 `null` 也
 *  视同缺省），非整数 / 越界都抛。未知键默认也抛；激活入口显式选 `'strip'`，先滤掉未知键再交给
 *  schema，归一值不夹带任何未声明键。范围与默认值不再手写第二份。 */
export function normalizeConfig(value: unknown, options: NormalizeConfigOptions = {}): SessionDeleteConfig {
  if (value === undefined || value === null) return DEFAULT_CONFIG
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('配置需为对象')
  const input = value as Record<string, unknown>
  const knownInput: Record<string, unknown> = {}
  const unknownKeys: string[] = []
  for (const key of Object.keys(input)) {
    if (isConfigKey(key)) knownInput[key] = snapshot(input[key])
    else unknownKeys.push(key)
  }
  // Agent 权限的子键与顶层同口径：未知键按策略拒收或剥离（回滚期不让整行插件停机，ADR-0111）。
  const agent = knownInput.agent
  if (typeof agent === 'object' && agent !== null && !Array.isArray(agent)) {
    const knownAgent: Record<string, unknown> = {}
    for (const key of Object.keys(agent)) {
      if (Object.hasOwn(AGENT_OFF, key)) knownAgent[key] = snapshot((agent as Record<string, unknown>)[key])
      else unknownKeys.push(`agent.${key}`)
    }
    knownInput.agent = knownAgent
  }
  if (unknownKeys.length > 0 && (options.unknownKeys ?? 'reject') === 'reject') {
    throw new Error(`未知配置项：${unknownKeys[0]}`)
  }
  const result = plainConfig['~standard'].validate(knownInput)
  if (result instanceof Promise) throw new Error('配置校验必须同步完成')
  if (!('value' in result)) {
    const first = result.issues[0]
    const key = configKeyOf(first)
    // 字段错误回到 HTTP body 闸同一句中文；认不出的 issue 才落库自己的原文。
    throw new Error(
      key === undefined || key === 'agent' || key === 'integrationDisplay' || key === 'takeOverDelete'
        ? (first?.message ?? '配置无效')
        : configIntegerError(key),
    )
  }
  // 值校验通过后才告警：坏值本身就是响亮失败，不再叠一条「忽略了某键」的噪声。
  if (unknownKeys.length > 0) options.onUnknownKeys?.(unknownKeys)
  const validated = result.value as SessionDeleteConfig
  const permissions = { ...AGENT_OFF, ...validated.agent }
  if ((permissions.purge as string) === 'ask') permissions.purge = 'confirm'
  const resolved = { ...validated, agent: permissions }
  bindFields(resolved, input)
  if (typeof agent === 'object' && agent !== null) {
    bindFields(resolved.agent, agent as Record<string, unknown>, (name, value) =>
      name === 'purge' ? normalizePurge(value) : value,
    )
  }
  return resolved
}
