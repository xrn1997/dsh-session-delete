/**
 * `ctx.agents`（宿主 Agent 服务）的窄面：创建和恢复返回的 **AgentHandle** 带一具 dispose，正是会关写句柄、摘 agent/session 的
 * 外层 teardown。`SessionController` 只取 `.agent`、把 handle 丢掉；本模块在服务实例上包一层，把 handle 按会话 id 记下来供 `evictLive`
 * 在移入回收站时**真正把 agent 也关掉**。不是公开契约（见 `evictLive` 的注释）。
 */
import { AsyncLocalStorage } from 'node:async_hooks'

interface AgentHandleLike {
  readonly agent?: { readonly id?: unknown } | null
  dispose?: () => Promise<void>
}
type AgentMethod = (...args: unknown[]) => Promise<unknown>
// 宿主直接从会话数据创建 side 会话，跳过常规 create / resume。
const handleMethods = ['resume', 'create', 'createFromData'] as const
type HandleMethod = (typeof handleMethods)[number]
const CAPTURE = Symbol.for('dsh-session-delete.agent-handle-capture')
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

/** 解开 Cordis traceable Proxy，拿到真实服务实例：`ctx.get('agents')` 与 `child.get('agents')` 每次都会包一层新 Proxy。 */
function unwrapService(candidate: unknown): AgentServiceLike | undefined {
  let current: unknown = candidate
  for (let depth = 0; depth < 8; depth += 1) {
    if (current === null || (typeof current !== 'object' && typeof current !== 'function')) return undefined
    let next: unknown
    try {
      next = Reflect.get(current, CORDIS_ORIGINAL)
    } catch {
      return current
    }
    if (next === undefined || next === null || next === current) return current
    current = next
  }
  return current === null || (typeof current !== 'object' && typeof current !== 'function') ? undefined : current
}

type MethodRestoration = { readonly own: true; readonly descriptor: PropertyDescriptor } | { readonly own: false }

/** 一次包装的记账：记录被包前方法来自自身 property descriptor 还是原型链。
 *  自有方法卸载时用原 descriptor 写回；原型方法卸载时删除自身遮蔽属性，绝不把代理读回的影子写死在实例上。 */
interface WrapperRecord {
  readonly name: HandleMethod
  readonly wrapped: AgentMethod
  readonly restore: MethodRestoration
}

type HandleRef = WeakRef<object>
const closingHandles = new AsyncLocalStorage<readonly HandleRef[]>()

interface AgentServiceLike extends Partial<Record<HandleMethod, AgentMethod>> {
  [CAPTURE]?: ServiceCapture
}

/** 捕获所需的 ctx 窄面：可选服务读法（`get`）、按依赖注入的子上下文（`inject`，晚挂载与热重载的 `agents` 靠它补装）与卸载钩子（`effect`）。
 *  有些 ctx / 假件没有后两者——那就只在 apply 时 `get` 一次，且不注册恢复。 */
export interface AgentCtxLike {
  get(name: string): unknown
  inject?(
    names: readonly string[],
    callback: (child: {
      get(name: string): unknown
      effect?(execute: () => () => unknown, label?: string): unknown
    }) => void,
  ): void
  effect?(execute: () => () => unknown, label?: string): unknown
}

/** 一次捕获交回的句柄表：按会话 id `dispose`。没捕到 / 已经 dispose 过都是 no-op；dispose 本身的失败**原样抛出**，
 *  由 `evictLive` 记一条诊断；**会话是否已离场只看 live store**，不拿 agent 收尾的成败去改写在场三态。 */
export interface AgentHandleStore {
  dispose(sessionId: string): Promise<void>
}

/** 所有者、句柄索引和释放回调归同一份服务。热重载会重新求值模块，旧 wrapper 和新 store 必须仍用同一份弱映射。 */
interface ServiceCapture extends AgentHandleStore {
  readonly owners: Set<symbol>
  release(owner: symbol): void
}

function wrapMethods(
  service: AgentServiceLike,
  observe: (result: Promise<unknown>, order: number) => void,
): WrapperRecord[] {
  let sequence = 0
  const wrappers: WrapperRecord[] = []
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
        const order = ++sequence
        const result = Reflect.apply(original, this, args) as unknown
        if (
          result !== null &&
          (typeof result === 'object' || typeof result === 'function') &&
          typeof (result as { readonly then?: unknown }).then === 'function'
        ) {
          observe(result as Promise<unknown>, order)
        }
        return result as Promise<unknown>
      }
      service[name] = wrapped
      if (Object.getOwnPropertyDescriptor(service, name)?.value !== wrapped) {
        throw new Error(`agents.${name} is not writable`)
      }
      wrappers.push({ name, wrapped, restore: restoration })
    } catch {
      // 一个方法装不上不影响其他入口。
    }
  }
  return wrappers
}

function restoreMethods(service: AgentServiceLike, wrappers: WrapperRecord[]): void {
  for (const record of wrappers.reverse()) {
    try {
      if (Object.getOwnPropertyDescriptor(service, record.name)?.value !== record.wrapped) continue
      if (record.restore.own) Object.defineProperty(service, record.name, record.restore.descriptor)
      else Reflect.deleteProperty(service, record.name)
    } catch {
      // 一条写回失败不影响其余入口。
    }
  }
}

// 宿主可能在卸载后继续持有 handle.dispose。把索引放进独立闭包，避免它连带保留旧服务及原方法。
function createHandleStore() {
  const owners = new Set<symbol>()
  const handles = new Map<string, HandleRef>()
  // dispose 闭包可能反向持有 agent，只有宿主还保留 agent 时才需要保留它。
  const disposers = new WeakMap<object, () => Promise<void>>()
  const observed = new WeakMap<AgentHandleLike, { method: () => Promise<void>; activate: () => void }>()
  const forget = ({ id, ref }: { id: string; ref: HandleRef }): void => {
    if (handles.get(id) === ref) handles.delete(id)
  }
  const registry = new FinalizationRegistry(forget)

  // 只有请求交叠时才需记住同 ID 的最新调用顺序。新句柄已经关闭也不能让旧请求重新接管。
  const latest = new Map<string, number>()
  let pending = 0
  const record = (value: unknown, order: number): void => {
    if (owners.size === 0) return
    const handle = value as AgentHandleLike | null | undefined
    if (typeof handle !== 'object' || handle === null) return
    const agent = handle.agent
    const id = agent?.id
    const dispose = handle.dispose
    if (agent === null || typeof agent !== 'object' || typeof id !== 'string' || id.length === 0) return
    if (typeof dispose !== 'function' || (latest.get(id) ?? 0) > order) return
    if (pending > 1) latest.set(id, order)
    // 宿主可以多次交回同一句柄。重复包装会让释放调用栈随 resume 次数增长。
    const captured = observed.get(handle)
    if (captured?.method === dispose) return captured.activate()

    // 宿主和各插件实例可能同时发起释放，统一等待同一次 teardown。
    const ref = new WeakRef(agent)
    let closing: Promise<void> | undefined
    const close = async (receiver: unknown): Promise<void> => {
      try {
        await dispose.call(receiver)
      } finally {
        forget({ id, ref })
        registry.unregister(ref)
      }
    }
    const wrapped = function (this: unknown): Promise<void> {
      // 宿主可能在 await 之后通知插件再次释放。仅跳过本调用链的重入，其他调用仍等待同一次关闭。
      const chain = closingHandles.getStore() ?? []
      if (chain.includes(ref)) return Promise.resolve()
      closing ??= closingHandles.run([...chain, ref], close, this)
      return closing
    }
    const release = () => wrapped.call(handle)
    const activate = () => {
      if (closing) return
      handles.set(id, ref)
      disposers.set(agent, release)
    }
    activate()
    registry.register(agent, { id, ref }, ref)
    let method = wrapped
    try {
      handle.dispose = wrapped
    } catch {
      // 冻结句柄无法拦截宿主调用。再次收到它时，插件仍复用同一个关闭过程。
      method = dispose
    }
    observed.set(handle, { method, activate })
  }
  return {
    owners,
    observe: (result: Promise<unknown>, order: number) => {
      pending++
      const finish = (value?: unknown) => {
        try {
          record(value, order)
        } catch {
          // 宿主代理可能已失效，旁路观察不改变宿主调用结果。
        } finally {
          if (--pending === 0) latest.clear()
        }
      }
      void Promise.resolve(result).then(finish, () => finish())
    },
    clear() {
      handles.clear()
      latest.clear()
    },
    dispose: async (id: string) => {
      const agent = handles.get(id)?.deref()
      if (agent === undefined) handles.delete(id)
      else await disposers.get(agent)?.()
    },
  }
}

function createCapture(service: AgentServiceLike): ServiceCapture | undefined {
  const store = createHandleStore()
  const wrappers = wrapMethods(service, store.observe)
  if (wrappers.length === 0) return undefined
  const capture: ServiceCapture = {
    owners: store.owners,
    dispose: store.dispose,
    release(owner) {
      if (!store.owners.delete(owner) || store.owners.size > 0) return
      store.clear()
      restoreMethods(service, wrappers)
      try {
        if (service[CAPTURE] === capture) Reflect.deleteProperty(service, CAPTURE)
      } catch {
        // 标记可能受宿主代理保护。
      }
    },
  }
  try {
    service[CAPTURE] = capture
  } catch {
    // symbol 写不上时，本次安装仍通过闭包卸载。
  }
  return capture
}

interface Binding {
  readonly service: AgentServiceLike
  readonly capture: ServiceCapture
  hasEffect: boolean
}

/** 插件实例只持有当前绑定。服务独立换代时可重绑，插件卸载后拒绝迟到的注入。 */
export function captureAgentHandles(ctx: AgentCtxLike): AgentHandleStore {
  const owner = Symbol('agent-handles-owner')
  let current: Binding | undefined
  let restored = false
  const release = (binding: Binding): void => {
    if (binding !== current) return
    current = undefined
    binding.capture.release(owner)
  }
  try {
    ctx.effect?.(
      () => () => {
        restored = true
        if (current !== undefined) release(current)
      },
      'session-delete.agent-handles',
    )
  } catch {
    // effect 注册失败不影响捕获。
  }

  const install = (candidate: unknown, child?: Pick<AgentCtxLike, 'effect'>): void => {
    if (restored) return
    const service = unwrapService(candidate)
    if (service === undefined) return
    if (current?.service !== service) {
      if (current !== undefined) release(current)
      const capture = service[CAPTURE] ?? createCapture(service)
      if (capture === undefined) return
      capture.owners.add(owner)
      current = { service, capture, hasEffect: false }
    }
    // 先同步 get、再收到同一服务的 inject 时只补挂 child.effect。
    const binding = current
    if (binding.hasEffect || typeof child?.effect !== 'function' || child.effect === ctx.effect) return
    try {
      child.effect(() => () => release(binding), 'session-delete.agent-handles.service')
      binding.hasEffect = true
    } catch {
      // 子上下文 effect 注册失败仍由插件级卸载兜底。
    }
  }

  install(ctx.get('agents'))
  try {
    ctx.inject?.(['agents'], (child) => install(child.get('agents'), child))
  } catch {
    // 没有 inject 的 ctx 仅保留同步 get 捕获。
  }
  return {
    async dispose(sessionId) {
      await current?.capture.dispose(sessionId)
    },
  }
}
