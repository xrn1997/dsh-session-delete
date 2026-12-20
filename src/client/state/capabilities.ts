/**
 * 宿主能力的现场：激活时探测一次，供各槽位读（问方法面，不问宿主版本）。
 * `undefined` = 未知（旧服务端没有 `/capabilities` 或缺少该字段，或探测失败）：
 * - `warm`：未知时保留既有入口（不假装不支持）；
 * - `purgeSelection`：必须为 `true` 才显示「导入清单」，并在保存 Agent 权限后按服务端真实注册状态刷新。
 */
import { createLatestWins, createStore, type LatestWinsTicket } from './value-store.js'

export interface CapabilitiesScene {
  /** 宿主有没有冷日志回写面（补暖）；`undefined` = 还没探到。 */
  warm(): boolean | undefined
  setWarm(value: boolean | undefined): void
  /** 服务端是否已注册 `dsd_purge`（含 `tools` 就绪、`agent.enabled` 且 `purge` 非 `deny`）。 */
  purgeSelection(): boolean | undefined
  setPurgeSelection(value: boolean | undefined): void
  usePurgeSelection(): boolean | undefined
  /** 签发能力探测票据：跨切档与面板重挂载共用，避免晚到的旧探测覆盖新结果。 */
  issueProbe(): LatestWinsTicket
  reset(): void
}

export function createCapabilitiesScene(): CapabilitiesScene {
  let warm: boolean | undefined
  const purgeSelection = createStore<boolean | undefined>(undefined)
  const probe = createLatestWins()
  return {
    warm: () => warm,
    setWarm(value) {
      warm = value
    },
    purgeSelection: () => purgeSelection.get(),
    setPurgeSelection(value) {
      purgeSelection.set(value)
    },
    usePurgeSelection: () => purgeSelection.use(),
    issueProbe: () => probe.issue(),
    reset() {
      probe.invalidate()
      warm = undefined
      purgeSelection.reset()
    },
  }
}
