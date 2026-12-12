/**
 * 宿主端口 · 投影缓存与补暖切面：`session_projcache` 域的键集 / 删除面，以及单条冷日志补暖。
 */
import type { CorpusRead } from './host-corpus-port.js'

/**
 * 角色四：**投影缓存**——宿主 `session_projcache` 域的会话记录键集与落盘删除面。
 *
 * 缓存服务本身只有写与读，**没有删除方法**；记录由 storage domain 的 `sessions` 表承载（`per-record` 布局）。
 * 删除只能经 `storageDomain.get('session_projcache').table('sessions')` 的同一条写链：**不直接删 `storages/`
 * 下的文件**——那会绕过域的内存权威（`ARCHITECTURE.md` §2 的「清册」：storages 是内部索引，外面改它要重启宿主才自洽）。
 *
 * 读面只认**已打开的存储域**，不拿缓存服务缺席当「没有记录」：旧版本或另一份 composition 可能留下记录，
 * 服务没挂时更要报 `{ available: false }`。域不可用、形状不符或 `keys()` 抛错都算读面不可用。
 * 读/写再分两片：`HostCorePort` 只拿读面，`dropProjectionCache` 只进 `HostRemovalPort`（最小权限，ADR-0032）。
 */
export interface HostProjectionReadPort {
  /** `session_projcache` 域 `sessions` 表的全部键（**键就是会话 id**；`session-` 与 bare 两代写法原样返回）。域不可用 ⇒ `{ available: false }`。 */
  projectionCacheIds(): Promise<CorpusRead<readonly string[]>>
}

/** 投影缓存的删除回执：真正删掉的条数与**逐条删除时**失败的条数（批量删除失败整体抛，不折回执）。 */
export interface ProjectionCacheDropResult {
  readonly removed: number
  readonly failed: number
}

export interface HostProjectionWritePort {
  /** 从 `session_projcache` 域删掉这些会话的记录。批量写链抛错 ⇒ 原样抛；旧宿主逐条 `delete` 时单条失败收进 `failed`、继续删其余条。 */
  dropProjectionCache(sessionIds: readonly string[]): Promise<ProjectionCacheDropResult>
}

export interface HostProjectionPort extends HostProjectionReadPort, HostProjectionWritePort {}

/** 角色五：**单条补暖面**——读一本冷日志、交给宿主 fold 面折并写回，只交回这一行的投影值。
 *  写回是宿主自己的 fail-soft 动作（派生数据），所以不算本插件的写动作；三个读入口（筛选 / 窗口补读 / 维护卡）都要它，故并进核心面。 */
export interface HostColdFillPort {
  coldFillProjectionRow(sessionId: string): Promise<ColdFillResult>
  /** 这台宿主有没有冷日志回写面（`coldSnapshot`）：**纯能力判据、零 I/O**，给 `/capabilities` 与 UI 用。
   *  0.3.0 起恒 `false`（宿主删了 `coldSnapshot`，也没有替代的冷回写面）；旧宿主有这一面才可能是 `true`。 */
  warmAvailable(): Promise<boolean>
}

/** 单条补暖的三种落面：`unavailable` = 旧宿主没有这一面；`failed` = 这一本打不开 / 折不出的逐行降级。 */
export type ColdFillResult =
  | { readonly status: 'filled'; readonly title: string; readonly label?: string }
  | { readonly status: 'unavailable' }
  | { readonly status: 'failed' }
