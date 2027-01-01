import type { CoreFsPort, RemovalFsPort } from './adapters/ports/fs-port.js'
import type { HostCorePort, HostRemovalPort } from './adapters/ports/host-port.js'
import type { AttachmentsPort } from './adapters/ports/attachments-port.js'
import type { PresenceCapability } from './adapters/ports/presence-port.js'
import type { SearchScanPort } from './adapters/ports/search-port.js'
import type { SessionDeleteConfig } from './config.js'
import type { TrashLedger } from './services/trash/ledger.js'
import type { AttachmentScope } from '../shared/routes.js'

/** 第三方绑定的只读快照。两个集合均用去掉 session- 前缀的会话 ID。 */
export interface BindingProtection {
  readonly stamp: string
  readonly ids: ReadonlySet<string>
  readonly whole: ReadonlySet<string>
  readonly incomplete: boolean
}

export interface BindingSnapshot extends BindingProtection {
  /** 补充 ids 之外已卸载的非 DS-Bot 主归属。任一绑定来源读不全时，不能证明摘要独占。 */
  readonly otherClaims: ReadonlySet<string> | null
}

/** 绑定保护快照缓存：一个分发器实例一份，隔离跨测试与跨分发器的进程级状态。 */
export interface BindingProtectionCache {
  read(deps: CoreDeps, ids: readonly string[]): Promise<BindingSnapshot>
}

/** Node 半的基础依赖面：`fs` 不含删除，`host` 不含在场与删除面——删目录走 {@link RemovalDeps}，
 *  在场能力走 {@link CoreDeps.presence}。`config` 是归一后的只读活值，读方从 deps 读。 */
export interface CoreDeps {
  fs: CoreFsPort
  host: HostCorePort
  ledger: TrashLedger
  home: string
  presence: PresenceCapability
  config: SessionDeleteConfig
  /** 写前每次复核都重新取证。未提供读端时从宿主目录核对绑定文件身份。 */
  readonly readBindingProtection?: (home: string, ids: readonly string[]) => Promise<BindingProtection>
  /** 分发器私有的绑定保护缓存；缺省按单次调用新建临时缓存，不挂进程全局。 */
  readonly bindingCache?: BindingProtectionCache
  /** 检索扫描的 worker 池。**必填**：过去它是可选格，生产装配漏传会让 `/search` 静默退回主线程同步扫描；
   *  现在漏传编译不过，测试/旧装配要显式注入一个同步或拒绝的替身。 */
  readonly searchScan: SearchScanPort
}

/** 会话删除动词的依赖面：只多读时钟；它不删目录（回滚只把搬走的搬回）。 */
export type DeleteSessionDeps = CoreDeps & { now(): number }

/** 永久删除的执行面：多 `removeDir` / `removeFile`、删除写锁、生命周期与投影缓存删除面；计划函数仍只收 `CoreDeps`（它们不写）。 */
export type RemovalDeps = CoreDeps & { host: HostRemovalPort; fs: RemovalFsPort }

/** HTTP 入口按页面确认范围收窄本次请求。进程内工具已审批全部独占附件，基础切片不记录请求状态。 */
export interface AttachmentScopeOption {
  readonly attachmentScope?: AttachmentScope
}
export type ScopedRemovalDeps = RemovalDeps & AttachmentScopeOption

/** 会话操作与附件读面的完整依赖。 */
export type DeleteDeps = DeleteSessionDeps &
  RemovalDeps & {
    readonly attachments: AttachmentsPort
  }
