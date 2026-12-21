/**
 * `ctx.agents`（宿主 Agent 服务）的窄面：创建和恢复返回的 **AgentHandle** 带一具 dispose，正是会关写句柄、摘 agent/session 的
 * 外层 teardown。`SessionController` 只取 `.agent`、把 handle 丢掉；本模块在服务实例上包一层，把 handle 按会话 id 记下来供 `evictLive`
 * 在移入回收站时**真正把 agent 也关掉**。不是公开契约（见 `evictLive` 的注释）。
 */
interface AgentHandleLike {
  readonly agent?: { readonly id?: unknown }
  dispose?: () => Promise<void>
}
type AgentMethod = (...args: unknown[]) => Promise<unknown>
// 宿主直接从会话数据创建 side 会话，跳过常规 create / resume。
const handleMethods = ['resume', 'create', 'createFromData'] as const
type HandleMethod = (typeof handleMethods)[number]
const CAPTURED_AGENT_HANDLES = Symbol.for('dsh-session-delete.captured-agent-handles')
const CAPTURED_AGENT_WRAPPERS = Symbol.for('dsh-session-delete.captured-agent-wrappers')
const CAPTURED_AGENT_OWNERS = Symbol.for('dsh-session-delete.captured-agent-owners')

type MethodRestoration = { readonly own: true; readonly descriptor: PropertyDescriptor } | { readonly own: false }

/** 一次包装的记账：记录被包前方法来自自身 property descriptor 还是原型链。
 *  自有方法卸载时用原 descriptor 写回；原型方法卸载时删除自身遮蔽属性，绝不把代理读回的影子写死在实例上。 */
interface WrapperRecord {
  readonly name: HandleMethod
  readonly wrapped: AgentMethod
  readonly restore: MethodRestoration
}

interface AgentServiceLike extends Partial<Record<HandleMethod, AgentMethod>> {
  [CAPTURED_AGENT_HANDLES]?: Map<string, () => Promise<void>>
  [CAPTURED_AGENT_WRAPPERS]?: WrapperRecord[]
  [CAPTURED_AGENT_OWNERS]?: Set<symbol>
}

interface HandleFinalizerHeld {
  readonly handles: Map<string, () => Promise<void>>
  readonly id: string
  readonly entry: () => Promise<void>
}

/** 宿主主动丢弃 agent（未通过本插件删会话、也未显式调用 handle.dispose）时，随 agent GC 释放 handles 表项，防无界泄漏。 */
const agentRecycleRegistry =
  typeof FinalizationRegistry === 'function'
    ? new FinalizationRegistry<HandleFinalizerHeld>((held) => {
        if (held.handles.get(held.id) === held.entry) {
          held.handles.delete(held.id)
        }
      })
    : undefined

/** 捕获所需的 ctx 窄面：可选服务读法（`get`）、按依赖注入的子上下文（`inject`，晚挂载的 `agents` 靠它补装）与卸载钩子（`effect`）。
 *  有些 ctx / 假件没有后两者——那就只在 apply 时 `get` 一次，且不注册恢复。 */
export interface AgentCtxLike {
  get(name: string): unknown
  inject?(names: readonly string[], callback: (child: { get(name: string): unknown }) => void): void
  effect?(execute: () => () => unknown, label?: string): unknown
}

/** 一次捕获交回的句柄表：按会话 id `dispose`。没捕到 / 已经 dispose 过都是 no-op；dispose 本身的失败**原样抛出**，
 *  由 `evictLive` 记一条诊断；**会话是否已离场只看 live store**，不拿 agent 收尾的成败去改写在场三态。 */
export interface AgentHandleStore {
  dispose(sessionId: string): Promise<void>
}

/**
 * 包装 `ctx.agents` 上可用的创建与恢复入口，把返回的 agent handle 的 dispose 按会话 id 记下。
 * - 原型方法感知：仅当服务自有 descriptor 存在时才按 descriptor 恢复，原型链方法直接 `Reflect.deleteProperty`。
 * - 多实例引用计数：热重载 / 双次安装共用句柄表与 `CAPTURED_AGENT_OWNERS`，仅最后一位卸载者才摘表并拆 wrapper。
 * - 句柄自清理：包装 `handle.dispose` 使宿主自身清理同步从表中摘除（避免双调 / 泄漏），并用 `FinalizationRegistry`
 *   兜底随 `handle.agent` 回收释放。
 */
export function captureAgentHandles(ctx: AgentCtxLike): AgentHandleStore {
  let handles = new Map<string, () => Promise<void>>()
  let owners: Set<symbol> | undefined
  const ownerToken = Symbol('agent-handles-owner')
  /** 本闭包装上的包装记录：symbol 写入是 best-effort，恢复不能只靠它。 */
  let ownWrappers: WrapperRecord[] | undefined
  let installed = false
  /** 本实例的卸载闸：清理之后不再安装、不再捕获、也不再经本 store 调共用表的 dispose。 */
  let restored = false

  const restore = (service: AgentServiceLike): void => {
    if (restored) return
    restored = true
    const currentOwners = service[CAPTURED_AGENT_OWNERS] ?? owners
    if (currentOwners !== undefined) {
      currentOwners.delete(ownerToken)
      if (currentOwners.size > 0) return
    }
    const records = ownWrappers ?? service[CAPTURED_AGENT_WRAPPERS] ?? []
    try {
      for (const record of [...records].reverse()) {
        try {
          if (Object.getOwnPropertyDescriptor(service, record.name)?.value === record.wrapped) {
            if (record.restore.own) {
              Object.defineProperty(service, record.name, record.restore.descriptor)
            } else {
              Reflect.deleteProperty(service, record.name)
            }
          }
        } catch {
          // 一条写回失败不跳过其余记录：恢复宁可少写一条，也不让后面的全停。
        }
      }
    } finally {
      try {
        if (service[CAPTURED_AGENT_HANDLES] === handles) Reflect.deleteProperty(service, CAPTURED_AGENT_HANDLES)
        if (service[CAPTURED_AGENT_WRAPPERS] === records) Reflect.deleteProperty(service, CAPTURED_AGENT_WRAPPERS)
        if (service[CAPTURED_AGENT_OWNERS] === currentOwners) Reflect.deleteProperty(service, CAPTURED_AGENT_OWNERS)
      } finally {
        handles.clear()
      }
    }
  }

  const registerEffect = (service: AgentServiceLike): void => {
    try {
      ctx.effect?.(() => () => restore(service), 'session-delete.agent-handles')
    } catch {
      // effect 注册失败不影响已装上的捕获。
    }
  }

  const recordHandle = (targetHandles: Map<string, () => Promise<void>>, value: unknown): void => {
    if (restored) return
    const handle = value as AgentHandleLike | null | undefined
    const agent = handle?.agent
    const id = agent?.id
    const dispose = handle?.dispose
    if (typeof id !== 'string' || id.length === 0 || typeof dispose !== 'function') return

    const entry = async (): Promise<void> => {
      await dispose.call(handle)
    }
    targetHandles.set(id, entry)

    // 宿主主动 teardown 掉该 handle 时同步移除闭合条目，防长跑进程泄漏与二次 dispose。
    const disposeDesc =
      typeof handle === 'object' && handle !== null ? Object.getOwnPropertyDescriptor(handle, 'dispose') : undefined
    const canWrapOwn = disposeDesc === undefined || disposeDesc.writable === true || disposeDesc.configurable === true
    if (canWrapOwn && typeof handle === 'object' && handle !== null) {
      try {
        const wrappedDispose = async function (this: unknown): Promise<void> {
          try {
            await Reflect.apply(dispose, this, [])
          } finally {
            if (targetHandles.get(id) === entry) targetHandles.delete(id)
          }
        }
        handle.dispose = wrappedDispose
      } catch {
        // 冻结 handle 不影响捕获，仍依赖 FinalizationRegistry 与 store.dispose 回收。
      }
    }
    if (agent !== undefined) {
      agentRecycleRegistry?.register(agent, { handles: targetHandles, id, entry })
    }
  }

  const install = (candidate: unknown): void => {
    if (installed || restored) return
    const service = candidate as AgentServiceLike | null | undefined
    // 宿主/假件可能回 null 或 undefined：空值判据按真实形状写（镜像钉死≠运行时必有）。
    if (service === undefined || service === null) return
    const existing = service[CAPTURED_AGENT_HANDLES]
    if (existing !== undefined) {
      handles = existing
      const sharedOwners = service[CAPTURED_AGENT_OWNERS] ?? new Set<symbol>()
      sharedOwners.add(ownerToken)
      owners = sharedOwners
      try {
        service[CAPTURED_AGENT_OWNERS] = sharedOwners
      } catch {
        // best-effort
      }
      installed = true
      registerEffect(service)
      return
    }
    const wrappers: WrapperRecord[] = []
    let wrappedCount = 0
    for (const name of handleMethods) {
      try {
        const original = service[name]
        if (typeof original !== 'function') continue
        const ownDescriptor = Object.getOwnPropertyDescriptor(service, name)
        const restoration: MethodRestoration =
          ownDescriptor !== undefined && typeof ownDescriptor.value === 'function'
            ? { own: true, descriptor: ownDescriptor }
            : { own: false }
        const wrapped: AgentMethod = function (this: unknown, ...args: unknown[]) {
          const result = Reflect.apply<unknown, unknown[], Promise<unknown>>(original, this, args)
          void result.then(
            (value) => recordHandle(handles, value),
            () => undefined,
          )
          return result
        }
        service[name] = wrapped
        if (Object.getOwnPropertyDescriptor(service, name)?.value !== wrapped) {
          throw new Error(`agents.${name} is not writable`)
        }
        wrappers.push({ name, wrapped, restore: restoration })
        wrappedCount += 1
      } catch {
        // 一个方法装不上不影响其他入口。
      }
    }
    if (wrappedCount === 0) return
    ownWrappers = wrappers
    const ownerSet = new Set<symbol>([ownerToken])
    owners = ownerSet
    try {
      service[CAPTURED_AGENT_HANDLES] = handles
      service[CAPTURED_AGENT_WRAPPERS] = wrappers
      service[CAPTURED_AGENT_OWNERS] = ownerSet
    } catch {
      // 标记写不上时恢复仍用闭包的 ownWrappers 与 owners
    }
    installed = true
    registerEffect(service)
  }

  const service = ctx.get('agents')
  if (service !== undefined && service !== null) install(service)
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- `installed` 由 `install` 的闭包写入（成功装上时置 true），TS 看不见闭包写入；删了会给已装上的服务再 inject 一次。
  if (!installed && typeof ctx.inject === 'function') {
    try {
      ctx.inject(['agents'], (child) => {
        install(child.get('agents'))
      })
    } catch {
      // 没有 inject 的 ctx：不捕获。
    }
  }
  return {
    async dispose(sessionId) {
      if (restored) return
      const dispose = handles.get(sessionId)
      if (dispose === undefined) return
      try {
        await dispose()
      } finally {
        if (handles.get(sessionId) === dispose) handles.delete(sessionId)
      }
    },
  }
}
