/**
 * 宿主能力的一次性现场：激活时探测一次，供各槽位读（问方法面，不问宿主版本）。
 * `undefined` = 未知（旧服务端没有 `/capabilities` 或探测失败）：UI 保持既有行为，不假装支持或不支持。
 * 不订阅、不轮询：能力在一次激活里是常量；后知后觉的负结果（点了补暖才回 `unsupported`）回写这里，
 * 同一进程里的下一次挂载就能直接隐藏入口。
 */
export interface CapabilitiesScene {
  /** 宿主有没有冷日志回写面（补暖）；`undefined` = 还没探到。 */
  warm(): boolean | undefined
  setWarm(value: boolean | undefined): void
  reset(): void
}

export function createCapabilitiesScene(): CapabilitiesScene {
  let warm: boolean | undefined
  return {
    warm: () => warm,
    setWarm(value) {
      warm = value
    },
    reset() {
      warm = undefined
    },
  }
}
