/**
 * 跨半信封契约：配置、`/apply` 回执、写入进度、失败信封与失败码、回收站目录名。
 * 值形状与派生类型住 `wire-values.ts` / `apply-values.ts`；运行期判形与手写联合住 `wire-guards.ts`。
 * `wire.ts` 是两半共同入口，只做 re-export。
 */
import { z } from 'zod'
import type { ApplyAction } from './routes.js'
import { APPLY_VALUE_SCHEMAS } from './apply-values.js'
import { INTEGRATION_DISPLAY, type IntegrationDisplay } from './integration-catalog.js'

export const AGENT_ACCESS = ['deny', 'ask', 'allow'] as const
/** 彻底删除只提供三档：禁止、会话问题卡确认（推荐）、仅在回收站核对。
 *  0.23.0 保存过的旧值 `ask` 只作为输入别名，读回时归一为会话确认。 */
export const PURGE_ACCESS = ['deny', 'confirm', 'manual'] as const
const access = z.enum(AGENT_ACCESS)
const purgeAccess = z
  .enum([...PURGE_ACCESS, 'ask'])
  .transform((value): (typeof PURGE_ACCESS)[number] => (value === 'ask' ? 'confirm' : value))
export const AGENT_PERMISSIONS = z.object({
  enabled: z.boolean(),
  list: access,
  preview: access,
  trash: access,
  restore: access,
  purge: purgeAccess,
})
export type AgentPermissions = z.infer<typeof AGENT_PERMISSIONS>
export type AgentAction = Exclude<keyof AgentPermissions, 'enabled'>
/** dsd 取自 dsh-session-delete。注册、审批与权限页共用全名。 */
export const AGENT_TOOL_NAMES = {
  list: 'dsd_list',
  preview: 'dsd_preview',
  trash: 'dsd_move',
  restore: 'dsd_restore',
  purge: 'dsd_purge',
} as const satisfies Record<AgentAction, `dsd_${string}`>
export const AGENT_OFF: AgentPermissions = Object.freeze({
  enabled: false,
  list: 'deny',
  preview: 'deny',
  trash: 'deny',
  restore: 'deny',
  purge: 'deny',
})

/** 某项 Agent 动作在当前授权配置下是否启用（非 `deny`）：工具注册与 `/capabilities` 共用这一判据。 */
export function isAgentActionEnabled(agent: AgentPermissions | undefined, action: AgentAction): boolean {
  if (!agent?.enabled) return false
  const access = agent[action]
  if (access === 'deny') return false
  return action === 'purge'
    ? (PURGE_ACCESS as readonly string[]).includes(access)
    : (AGENT_ACCESS as readonly string[]).includes(access)
}

/** 配置的线上形状；`SessionDeleteConfig` 是它的别名，默认值与归一在 `src/server/config.ts`。 */
export interface SessionDeleteConfigWire {
  /** 只决定「其他」档是否可见，老配置缺席时沿用自动探测。 */
  integrationDisplay?: IntegrationDisplay | undefined
  /** 老版本回执缺席时视为关闭。 */
  agent?: AgentPermissions | undefined
  /** 「维护」档「孤儿附件」预览清单最多列多少条（数量与字节仍按全量报告）。 */
  orphanPreviewLimit: number
  /** `GET /attachment` 单次响应字节上限（服务路径与直接 fs fallback 共用）。 */
  maxAttachmentBytes: number
  /** 附件引用扫描里单个 JSON 引用源的字节上限；超过就按「读不出」fail closed。 */
  maxJsonRefBytes: number
}

type NumericKey = {
  [K in keyof SessionDeleteConfigWire]-?: SessionDeleteConfigWire[K] extends number ? K : never
}[keyof SessionDeleteConfigWire]

/** 数值字段的整数闭区间供表单和激活校验共用（ADR-0110）。分开维护会让表单放行的值在激活时越界。 */
export const CONFIG_LIMITS = {
  orphanPreviewLimit: { min: 1, max: 10_000 },
  maxAttachmentBytes: { min: 1, max: 200 * 1024 * 1024 },
  maxJsonRefBytes: { min: 1, max: 100 * 1024 * 1024 },
} as const satisfies Record<NumericKey, { readonly min: number; readonly max: number }>

/** 共享配置校验与服务端归一共用同一条范围提示。 */
export function configIntegerError(key: NumericKey): string {
  const { min, max } = CONFIG_LIMITS[key]
  return `配置项 ${key} 需为 ${min}..${max} 的整数`
}

function configInteger(key: NumericKey) {
  const { min, max } = CONFIG_LIMITS[key]
  const error = configIntegerError(key)
  return z.number({ error }).int({ error }).min(min, { error }).max(max, { error })
}

export const CONFIG_VALUE = z.object({
  integrationDisplay: z.enum(INTEGRATION_DISPLAY).optional(),
  agent: AGENT_PERMISSIONS.optional(),
  orphanPreviewLimit: configInteger('orphanPreviewLimit'),
  maxAttachmentBytes: configInteger('maxAttachmentBytes'),
  maxJsonRefBytes: configInteger('maxJsonRefBytes'),
}) satisfies z.ZodType<SessionDeleteConfigWire>

/** `/apply` 的六个动作。id 的含义随动作走：`delete`/`count`/`orphan-clean`/`unarchive` 是宿主会话 id，
 *  `restore`/`purge` 是回收站条目 id；两域都是 string，错域由各动词在运行期处理。
 *  静态事实收在 `src/shared/apply-actions.ts` 的 `APPLY_ACTION_INDEX`，成功值形状见 `APPLY_VALUE_SCHEMAS`。 */

/** 每个动作的成功值：`count`/`unarchive` 是数，`delete`/`restore` 是清册行或 `null`（同批前一条带走），
 *  `purge`/`orphan-clean` 是聚合回执。值形状只声明一次，见 `APPLY_VALUE_SCHEMAS`。 */
export type ApplyValueByAction = {
  [A in ApplyAction]: z.infer<(typeof APPLY_VALUE_SCHEMAS)[A]>
}

/** 一条动作的落地：原始 id 回带，成败各按信封；按 `action` + `ok` 双重可判别。 */
export type ApplyOutcome = { id: string } & {
  [A in ApplyAction]:
    | { action: A; ok: true; value: ApplyValueByAction[A] }
    | { action: A; ok: false; error: RemoteFailure }
}[ApplyAction]

/** 写入进度报的是哪些动作：写动作 + `/empty`（`count` 是纯读，不报进度）。
 *  身份就按 `action` + `ids` 认领，请求形状不必为进度改。 */
export type WriteProgressAction = Exclude<ApplyAction, 'count'> | 'empty'

/** 写入进度的步骤码（渲染文案归浏览器半，码只住这一处）。**码只表达动作点**：步骤码→动作点的唯一映射
 *  住 `src/server/services/verbs/write-progress.ts`，没有动作点的码不上册（`resuming` 就这样收窄掉——冷 resume 归宿主）。 */
export const WRITE_PROGRESS_STEPS = [
  'checking',
  'measuring',
  'moving',
  'ledger',
  'deleting',
  'attachments',
  'finishing',
] as const
export type WriteProgressStep = (typeof WRITE_PROGRESS_STEPS)[number]

/** `GET /progress` 的线上形状：没写在飞是 `idle`；在飞是那趟写的快照（身份、k/N、步骤、起始时刻）。
 *  生命周期随进程：宿主重启天然回 `idle`，不留残留。 */
export type WriteProgressWire =
  | { readonly status: 'idle' }
  | {
      readonly status: 'running'
      readonly action: WriteProgressAction
      readonly ids: readonly string[]
      readonly done: number
      readonly total: number
      readonly step: WriteProgressStep
      readonly startedAt: number
    }

/** 失败信封的线上形状：`code` 判别、`message` 上屏、`details` 可选结构化附带物（对齐官方 `rpcErrorSchema`）。
 *  没有附带物时整件缺席，不写空表。 */
const REMOTE_FAILURE = z.object({
  code: z.string(),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
})
export type RemoteFailure = z.infer<typeof REMOTE_FAILURE>

export function isRemoteFailure(value: unknown): value is RemoteFailure {
  return REMOTE_FAILURE.safeParse(value).success
}

/** 失败信封 `details` 里的附件读数格：批内失败条目也带走自己组的读数（ADR-0070 边界），键名与成功回执的
 *  `value.attachments` 同字、同 schema（字段清单住 `ATTACHMENT_CLEANUP_SCHEMA`）。两半只投影这一枚常量，
 *  写侧装配与读侧取数都不各写一份字面量。 */
export const FAILURE_DETAILS_ATTACHMENTS_KEY = 'attachments'

/** `AttachmentCleanupWire.skipped` 的分段分隔符：Node 半按它把逐段原因拼成一句，浏览器半按它拆段、
 *  跨回执去重后再拼回（两半只投影这一枚，不各写一份字面量）。 */
export const ATTACHMENT_SKIPPED_SEPARATOR = '；'

/** 两半之间的一次落地（**信封**）：要么值，要么失败。 */
export type RemoteResult<T> = { ok: true; value: T } | { ok: false; error: RemoteFailure }

/** 进程内判别「这已经是一次失败」：按标记位认，不按 `instanceof`（跨 realm / 跨 bundle 不成立）。
 *  标记位只由宿主服务抛出的 `RemoteError` 自带；线上 JSON 不跟着过线，生产侧不造它。 */
export function isDSHRemoteError(value: unknown): value is RemoteFailure {
  return isRemoteFailure(value) && 'isDSHRemoteError' in value && value.isDSHRemoteError === true
}

/** 运行期判形「这段 JSON 是不是信封」：中间层会回非信封 JSON，判形不过就走「回的不是信封」诊断。
 *  `ok:true` 须带 `value` 键；`ok:false` 的 `error` 须是带 string `code`/`message` 的对象。 */
export function isRemoteResult(value: unknown): value is RemoteResult<unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  if (!('ok' in value)) return false
  if (value.ok === true) return Object.hasOwn(value, 'value')
  return value.ok === false && 'error' in value && isRemoteFailure(value.error)
}

/** 回收站目录名（相对宿主数据根）。Node 半拼路径，浏览器半在页脚念它——同一个字面量。 */
export const TRASH_DIR_NAME = 'session-trash'

/** 页脚/文案里带尾斜杠的那一版（`splitOn` 按它切一刀再把目录名包成 code）。 */
export const TRASH_DIR_LABEL = `${TRASH_DIR_NAME}/`
