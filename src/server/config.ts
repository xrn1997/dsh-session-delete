/** 可调项（Config，ADR-0110 / 0111）：三只旋钮 + native Schemastery。
 *  宿主只把 native Schemastery 认成可投影的 Config（`Config.listConfigs` / 配置页字段），
 *  手写 Standard Schema 能过激活校验但会被报 `unsupported`，巡检与 dump 工具读不到字段。
 *  字段范围与默认值仍从 `CONFIG_LIMITS` / `DEFAULT_CONFIG` 派生，不开第二个家；字段表单仍由
 *  「维护」档的「可调项」分项按 ADR-0043 提供。读方从自己的 deps 读，不持有进程级现场。 */

import Schema from '@deepseek-ai/schemastery'
import { CONFIG_LIMITS, configIntegerError, type SessionDeleteConfigWire } from '../shared/wire.js'

/** 三只可调项，字段名是线上契约（`SessionDeleteConfigWire` 的别名）；接受范围住 `CONFIG_LIMITS`。
 *  表单与归一必须同一格，不然会「表单说能存、激活时报越界」。 */
export type SessionDeleteConfig = Readonly<SessionDeleteConfigWire>

export const DEFAULT_CONFIG: SessionDeleteConfig = Object.freeze({
  orphanPreviewLimit: 200,
  maxAttachmentBytes: 20 * 1024 * 1024,
  maxJsonRefBytes: 10 * 1024 * 1024,
})

/** 每格 schema 都从 `CONFIG_LIMITS` / `DEFAULT_CONFIG` 派生：表单、wire 与激活校验同一把尺。 */
function configField(key: keyof SessionDeleteConfigWire) {
  const { min, max } = CONFIG_LIMITS[key]
  return Schema.natural().min(min).max(max).default(DEFAULT_CONFIG[key])
}

/** 插件 Config：宿主在激活前按它校验，`Config.listConfigs` 与 `--dump-config-schema` 也按它投影。 */
export const Config = Schema.object({
  orphanPreviewLimit: configField('orphanPreviewLimit'),
  maxAttachmentBytes: configField('maxAttachmentBytes'),
  maxJsonRefBytes: configField('maxJsonRefBytes'),
})

/** schema issue 的 path 首段是不是某个可调项（Standard Schema 的段可能是 `{ key }` 包装）。 */
function isConfigKey(value: unknown): value is keyof SessionDeleteConfigWire {
  return typeof value === 'string' && Object.hasOwn(CONFIG_LIMITS, value)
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
    if (isConfigKey(key)) knownInput[key] = input[key]
    else unknownKeys.push(key)
  }
  if (unknownKeys.length > 0 && (options.unknownKeys ?? 'reject') === 'reject') {
    throw new Error(`未知配置项：${unknownKeys[0]}`)
  }
  const result = Config['~standard'].validate(knownInput)
  if (result instanceof Promise) throw new Error('配置校验必须同步完成')
  if (!('value' in result)) {
    const first = result.issues[0]
    const key = configKeyOf(first)
    // 字段错误回到 HTTP body 闸同一句中文；认不出的 issue 才落库自己的原文。
    throw new Error(key === undefined ? (first?.message ?? '配置无效') : configIntegerError(key))
  }
  // 值校验通过后才告警：坏值本身就是响亮失败，不再叠一条「忽略了某键」的噪声。
  if (unknownKeys.length > 0) options.onUnknownKeys?.(unknownKeys)
  return result.value as SessionDeleteConfig
}
