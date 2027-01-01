/**
 * 宿主接线模块的入口：槽位条目的包装件（错误边界 + 场景实例，`guard.tsx`）、会话菜单数据动作与图标的注册
 * （ADR-0109）、宿主归档旁路观察、会话活体窄面。
 *
 * 外部只 import 本文件（注册处只在 `src/client/index.tsx` 调一次）；宿主服务的取法与命名空间
 * 是这一层的实现细节。边界由 `eslint.config.ts` 的 boundaries 判据钉住。
 */
export { withErrorBoundary } from './guard.js'
export { installSessionMenus } from './context-menu-actions.js'
export { connectNativeDelete } from './native-delete.js'
export { installArchiveHostWatch } from './host-archive-watch.js'
export { NEVER_SESSIONS, useSessionLive, type UseSessions } from './session-live.js'
