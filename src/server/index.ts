import {
  registerAgentTools,
  type ToolRegistry,
  type ApprovalService,
  type UserQuestionsService,
} from './routes/agent-tools.js'
import { createDispatcher } from './routes/dispatch.js'
import { registerConnectionRoutes, type ConnectionFetchServiceLike } from './routes/connection-route.js'
import { Config as nativeConfig, normalizeConfig } from './config.js'
import type { DeleteDeps } from './deps.js'
import { createAttachmentsPort } from './adapters/ports/attachments-port.js'
import { createFsPort } from './adapters/ports/fs-port.js'
import { createHostPort } from './adapters/ports/host-port.js'
import { resolveHome } from './adapters/ports/home.js'
import { createTrashLedger } from './services/trash/ledger.js'
import { createHostStorageManifest } from './services/trash/host-manifest.js'
import { createMemberPresence } from './services/verbs/member-move.js'
import { completeInterruptedRestore } from './services/verbs/restore-session.js'
import { createSearchWorkerPool } from './services/search/pool.js'

export const name = '@xrn1997/dsh-session-delete'

/** 保留原生 Schemastery 实例及其推导类型。直接转发整个配置模块的声明会连带要求消费者解析内部 wire 和 zod。 */
export const Config = nativeConfig

/**
 * 插件依赖：**只写字符串数组**（写成 `{ required, optional }` 会让插件停在 pending）。
 * 三项都是实测注入成功、且真正用到的宿主服务。**不进 inject 的**：`remote` 是浏览器半的服务
 * （asar `dsh-api-gateway/lib/client.js` 的 `super(ctx, "remote")`），Node 半挂的是 `ctx.typertGateway`；
 * `sessions` / `sessionProjectionCache` / `sessionPersistence` 按 `ctx.get(...)` 可选读
 * （inject 一个可能没挂的服务 = 整个插件 pending）；`agents` 同样可能迟到，缺席时用 `ctx.inject` 等。
 * `connection` 是取数通道的唯一承载者，缺席时插件停在 pending——可见的激活失败，而不是没有入口。
 */
export const inject = ['workspaceRegistry', 'storageDomain', 'connection']

/* ------------------------------------------------------------------ *
 * 装配
 * ------------------------------------------------------------------ */

/** 只公布装配依赖的 Cordis 能力。宿主注入的具体服务在各适配器内按本地窄面读取。 */
interface PluginScope {
  get(name: string): unknown
  effect(execute: () => () => unknown, label?: string): unknown
}
interface PluginContext extends PluginScope {
  readonly fiber: unknown
  inject(names: string[], callback: (child: PluginScope) => void): unknown
}

/** 装配顺序：配置归一 → 清单 → 端口 → 在场能力 → 动词依赖 → 分发器 → exact Fetch 路由。
 *  路由用 `ctx.effect` 挂、disposer 归 fiber；重复 `(path, method)` 由宿主的 register 直接抛。 */
export function apply(ctx: PluginContext, rawConfig?: unknown): void {
  // 归一放在装配第一步：坏值在碰宿主之前就响亮失败，不拿半套配置启动。
  // 未知键只剥离并告警（ADR-0111）：它多半是手改拼错或版本回滚的残留，不该让整行插件与设置页一起下线。
  const config = normalizeConfig(rawConfig, {
    unknownKeys: 'strip',
    onUnknownKeys: (keys) => {
      console.warn(
        `[dsh-session-delete] 忽略未知配置项（请检查 profile 或 $DSH_HOME 的 cordis.patch.yml）：${keys.join(', ')}`,
      )
    },
  })
  const fs = createFsPort()
  const home = resolveHome()
  const rawManifest = createHostStorageManifest(ctx)
  const host = createHostPort(ctx)
  const presence = createMemberPresence(host)
  // 检索 worker：产物与 `lib/index.js` 同目录（`lib/search-worker.js`），只有打包后的产物能解析到该路径；
  // 源码直跑（`src/server/index.ts`）会落到不存在的 `src/lib/`，池连试两次后回落主线程同步扫描。
  // 懒启动：不检索的用户不付线程启动成本；产物缺失时池连试两次就判不可用。
  const searchScan = createSearchWorkerPool({
    workerUrl: new URL('../lib/search-worker.js', import.meta.url),
  })
  ctx.effect(() => () => searchScan.dispose(), 'session-delete: search worker pool')
  const deps: DeleteDeps = {
    fs,
    host,
    ledger: createTrashLedger(rawManifest, fs, home, {
      recover: (entry) => completeInterruptedRestore(host, presence, entry),
      // 补完摘行后再批量通告，与正常恢复同一落地面：让仍在线的宿主客户端重新拿到这些行。
      announce: (sessionIds) => presence.announceRestored(sessionIds),
    }),
    home,
    presence,
    config,
    attachments: createAttachmentsPort(ctx),
    now: () => Date.now(),
    searchScan,
  }
  const connection = ctx.get('connection') as ConnectionFetchServiceLike | undefined
  // `inject` 已保证就绪；再判一次把「服务被摘走」变成响亮错误，而不是静默注册零条路由。
  if (connection === undefined) throw new Error('session-delete: connection 服务缺席')
  // 只让工具子作用域等待可选服务，宿主没有 tools 时 UI 仍可用。
  let registration: ReturnType<typeof registerAgentTools> | undefined
  const dispatch = createDispatcher(deps, {
    purgeSelectionAvailable: () => registration?.hasPurge() ?? false,
  })
  ctx.effect(() => {
    const dispose = registerConnectionRoutes(connection, dispatch)
    return () => dispose()
  }, 'session-delete: /api exact Fetch routes')

  // 可调项与 Agent 权限自绘在主面板「维护」档；不让宿主按 volatile 字段再自动生成一页（ADR-0099 / 0127）。
  ctx.inject(['settings'], (child) => {
    const service = child.get('settings') as
      | { configure?: (presentation: { auto?: boolean }, owner?: unknown) => () => void }
      | undefined
    if (service === undefined || typeof service.configure !== 'function') return
    const configure = service.configure.bind(service)
    child.effect(() => configure({ auto: false }, ctx.fiber), 'session-delete: suppress auto settings page')
  })

  // Loader 只向拥有 Config 的 fiber 派发变更。可选 tools 子作用域负责注册和卸载。
  const events = ctx as unknown as { on?(event: 'loader/volatile-update', listener: () => void): unknown }
  events.on?.('loader/volatile-update', () => registration?.sync())
  ctx.inject(['tools'], (child) => {
    const registry = child.get('tools') as ToolRegistry | undefined
    if (typeof registry?.register !== 'function') return
    child.effect(() => {
      const installed = registerAgentTools(
        registry,
        () => child.get('approval') as ApprovalService | undefined,
        deps,
        dispatch,
        () => child.get('userQuestions') as UserQuestionsService | undefined,
      )
      registration = installed
      return () => {
        if (registration === installed) registration = undefined
        installed()
      }
    }, 'session-delete: agent tools')
  })
}
