/**
 * 活体准入：删除 / 永久删除 / 孤儿清理之前逐个问会话**有没有活动**；判据与宿主端口 `isLive` 一致
 * （`workspace/session-activity` waterfall 非空即算），任一有活动就整组拒绝、零副作用（ADR-0008）。
 * 后台 job、活动定时任务也算活动。统一问 waterfall，复查时机由调用方决定。
 */
import type { HostIdentityPort } from '../../adapters/ports/host-port.js'
import { failureText, verbErrorText } from '../../errors.js'

/** 逐个问，任一在跑就抛 `live`。名单的挑选（哪些成员算这一组）归调用方，这里只按传入顺序问完。 */
export async function assertNoLive(
  host: Pick<HostIdentityPort, 'isLive'>,
  sessionIds: readonly string[],
): Promise<void> {
  for (const sessionId of sessionIds) {
    if (await host.isLive(sessionId)) {
      throw verbErrorText('live', failureText('session-running', { id: sessionId }), `会话正在运行：${sessionId}`)
    }
  }
}
