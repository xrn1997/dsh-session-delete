/**
 * 宿主能力的现场：激活时探测一次，供各槽位读（问方法面，不问宿主版本）。
 * `undefined` = 未知（旧服务端没有 `/capabilities` 或缺少该字段，或探测失败）：
 * - `warm`：未知时保留既有入口（不假装不支持）；
 * - `integrations`：数据迹象与入口偏好分开保存，重新检测不能覆盖用户刚保存的显示方式。
 * - `purgeSelection`：必须为 `true` 才显示「导入清单」，并在保存 Agent 权限后按服务端真实注册状态刷新。
 */
import type { IntegrationDisplay, IntegrationProvider } from '../../shared/integration-catalog.js'
import type { CapabilitiesWire } from '../../shared/wire.js'
import { createLatestWins, createStore, type ClientStore, type LatestWinsTicket } from './value-store.js'

export interface CapabilitiesScene {
  /** undefined 表示宿主没有可接管的删除确认框。 */
  readonly nativeDelete: ClientStore<boolean | undefined>
  readonly integrationDisplay: ClientStore<IntegrationDisplay | undefined>
  useIntegrationSources(): readonly IntegrationProvider[] | undefined
  applyProbe(value: CapabilitiesWire): void
  useIntegrations(): boolean
  /** 宿主有没有冷日志回写面（补暖）；`undefined` = 还没探到。 */
  warm(): boolean | undefined
  setWarm(value: boolean | undefined): void
  useWarm(): boolean | undefined
  /** 服务端是否已注册 `dsd_purge`（含 `tools` 就绪、`agent.enabled` 且 `purge` 非 `deny`）。 */
  purgeSelection(): boolean | undefined
  setPurgeSelection(value: boolean | undefined): void
  usePurgeSelection(): boolean | undefined
  /** 签发能力探测票据：跨切档与面板重挂载共用，避免晚到的旧探测覆盖新结果。 */
  issueProbe(): LatestWinsTicket
  reset(): void
}

export function createCapabilitiesScene(): CapabilitiesScene {
  const nativeDelete = createStore<boolean | undefined>(undefined)
  const warm = createStore<boolean | undefined>(undefined)
  const purgeSelection = createStore<boolean | undefined>(undefined)
  const probe = createLatestWins()
  const integrations = createStore<{
    detected: boolean
    sources: readonly IntegrationProvider[] | undefined
    display: IntegrationDisplay
  }>({
    detected: false,
    sources: undefined,
    display: 'auto',
  })
  // 表单生效值优先。宿主没有表单或尚未读到它时，每次成功探测都能恢复入口偏好。
  const integrationDisplay = createStore<IntegrationDisplay | undefined>(undefined)
  return {
    nativeDelete,
    integrationDisplay,
    useIntegrationSources: () => integrations.use().sources,
    applyProbe(value) {
      warm.set(value.warm)
      purgeSelection.set(value.purgeSelection)
      // 旧端可能只报有第三方数据，具体产品未知。一次发布让顶栏与清单同步。
      integrations.set({
        display: value.integrationDisplay ?? 'auto',
        detected: value.integrations === true || Boolean(value.integrationSources?.length),
        sources: value.integrationSources ?? (value.integrations ? undefined : []),
      })
    },
    useIntegrations() {
      const { detected, display } = integrations.use()
      const mode = integrationDisplay.use() ?? display
      return mode === 'always' || (mode === 'auto' && detected)
    },
    warm: () => warm.get(),
    setWarm(value) {
      warm.set(value)
    },
    useWarm: () => warm.use(),
    purgeSelection: () => purgeSelection.get(),
    setPurgeSelection(value) {
      purgeSelection.set(value)
    },
    usePurgeSelection: () => purgeSelection.use(),
    issueProbe: () => probe.issue(),
    reset() {
      nativeDelete.reset()
      probe.invalidate()
      warm.reset()
      purgeSelection.reset()
      integrations.reset()
      integrationDisplay.reset()
    },
  }
}
