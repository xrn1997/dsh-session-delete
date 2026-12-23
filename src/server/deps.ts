import type { CoreFsPort, RemovalFsPort } from './adapters/ports/fs-port.js'
import type { HostCorePort, HostRemovalPort } from './adapters/ports/host-port.js'
import type { AttachmentsPort } from './adapters/ports/attachments-port.js'
import type { PresenceCapability } from './adapters/ports/presence-port.js'
import type { SearchScanPort } from './adapters/ports/search-port.js'
import type { SessionDeleteConfig } from './config.js'
import type { TrashLedger } from './services/trash/ledger.js'
import type { AttachmentScope } from '../shared/routes.js'

/** Node 半的基础依赖面：`fs` 不含删除，`host` 不含在场三件与删除面——删目录走 {@link RemovalDeps}，
 *  在场三件走 {@link CoreDeps.presence}。`config` 是归一后的只读活值，读方从 deps 读。 */
export interface CoreDeps {
  fs: CoreFsPort
  host: HostCorePort
  ledger: TrashLedger
  home: string
  presence: PresenceCapability
  config: SessionDeleteConfig
  /** 检索扫描的 worker 池。**必填**：过去它是可选格，生产装配漏传会让 `/search` 静默退回主线程同步扫描；
   *  现在漏传编译不过，测试/旧装配要显式注入一个同步或拒绝的替身。 */
  readonly searchScan: SearchScanPort
}

/** 会话删除动词的依赖面：只多读时钟；它不删目录（回滚只把搬走的搬回）。 */
export type DeleteSessionDeps = CoreDeps & { now(): number }

/** 永久删除的执行面：多 `removeDir` / `removeFile` 与投影缓存删除面；计划函数仍只收 `CoreDeps`（它们不写）。 */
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
