/**
 * `connection.fetch` 的最小替身：按 path 记路由、交回注销函数。
 *
 * exact Fetch 路由的注册面只有这一种形状（ADR-0033）；测试共用一份记账，路径键与注销语义
 * 不在各套用例里各写一遍。
 */
import type { ConnectionFetchRouteLike, ConnectionFetchServiceLike } from '../../src/server/routes/connection-route.js'

export interface ConnectionHarness {
  readonly service: ConnectionFetchServiceLike
  readonly routes: Map<string, ConnectionFetchRouteLike>
}

export function makeConnectionService(): ConnectionHarness {
  const routes = new Map<string, ConnectionFetchRouteLike>()
  const service: ConnectionFetchServiceLike = {
    fetch: {
      register: (route) => {
        routes.set(route.path, route)
        return async () => {
          routes.delete(route.path)
        }
      },
    },
  }
  return { service, routes }
}
