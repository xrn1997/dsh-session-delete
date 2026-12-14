/** 只用于类型面：`@deepseek-ai/cordis` 留在 devDependencies，不是 peer、也不在运行期加载。 */
import type { Context } from '@deepseek-ai/cordis'
import { createDispatcher } from './routes/dispatch.js'
import { registerConnectionRoutes, type ConnectionFetchServiceLike } from './routes/connection-route.js'
import { Config, normalizeConfig } from './config.js'
import type { ConfigEditorLike, DeleteDeps } from './deps.js'
import { createAttachmentsPort } from './adapters/ports/attachments-port.js'
import { createFsPort } from './adapters/ports/fs-port.js'
import { createHostPort } from './adapters/ports/host-port.js'
import { resolveHome } from './adapters/ports/home.js'
import { createTrashLedger } from './services/trash/ledger.js'
import { createHostStorageManifest } from './services/trash/manifest.js'
import { createMemberPresence } from './services/verbs/member-move.js'
import { createSearchWorkerPool } from './services/search/pool.js'

export const name = '@xrn1997/dsh-session-delete'

/** 可调项的 Config（native Schemastery）；为什么改回宿主 schema 库见 ADR-0110，未知键策略见 ADR-0111。 */
export { Config }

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

/** 装配顺序：配置归一 → 清单 → 端口 → 在场能力 → 动词依赖 → 分发器 → exact Fetch 路由。
 *  路由用 `ctx.effect` 挂、disposer 归 fiber；重复 `(path, method)` 由宿主的 register 直接抛。 */
export function apply(ctx: Context, rawConfig?: unknown): void {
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
  // `/config` 的写支：`configEditor` 可选读——不是标准组合必有；缺席时写支回 io，不让插件 pending。
  const configEditor = ctx.get('configEditor') as ConfigEditorLike | undefined
  // 要的是 Loader entry：`ctx.fiber.entry` 由 Loader 挂上，Cordis 类型里没有，按窄形状取一次。
  const entry = (ctx as { readonly fiber?: { readonly entry?: unknown } }).fiber?.entry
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
    ledger: createTrashLedger(rawManifest, fs, home),
    home,
    presence: createMemberPresence(host),
    config,
    attachments: createAttachmentsPort(ctx),
    now: () => Date.now(),
    searchScan,
    ...(configEditor === undefined ? {} : { configEditor }),
    ...(entry === undefined ? {} : { entry }),
  }
  const connection = ctx.get('connection') as ConnectionFetchServiceLike | undefined
  // `inject` 已保证就绪；再判一次把「服务被摘走」变成响亮错误，而不是静默注册零条路由。
  if (connection === undefined) throw new Error('session-delete: connection 服务缺席')
  const dispatch = createDispatcher(deps)
  ctx.effect(() => {
    const dispose = registerConnectionRoutes(connection, dispatch)
    return () => dispose()
  }, 'session-delete: /api exact Fetch routes')
}
