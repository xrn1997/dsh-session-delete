/**
 * 宿主端口的**唯一入口**：五个角色切面按 `host-*-port.ts` 分家，adapter 在 `host-adapter.ts`。
 * 调用方只 import 本文件；复合别名是动词依赖面的最小权限切法。
 */
import type { HostCorpusPort } from './host-corpus-port.js'
import type { HostIdentityPort, HostPresencePort } from './host-identity-port.js'
import type {
  HostColdFillPort,
  HostProjectionPort,
  HostProjectionReadPort,
  HostProjectionWritePort,
} from './host-projection-port.js'

export * from './host-identity-port.js'
export * from './host-corpus-port.js'
export * from './host-projection-port.js'
export { createHostPort } from './host-adapter.js'
export { isWorkspaceMissingError } from './host-collect.js'

/** 复合别名：adapter（`createHostPort`）与调用方把五个角色的方法当一个端口用；角色是它的切面。 */
export type HostPort = HostIdentityPort & HostPresencePort & HostCorpusPort & HostProjectionPort & HostColdFillPort

/** 动词的宿主面：身份、语料、投影缓存**读面**与单条补暖面；不含在场三件，也不含投影缓存删除面。 */
export type HostCorePort = HostIdentityPort & HostCorpusPort & HostProjectionReadPort & HostColdFillPort

/** 永久删除的宿主面：核心面 + 投影缓存删除面。只给 `RemovalDeps`（执行器与维护卡清理段）。 */
export type HostRemovalPort = HostCorePort & HostProjectionWritePort
