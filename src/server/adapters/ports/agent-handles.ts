/**
 * `ctx.agents`（宿主 Agent 服务）的窄面：`resume` / `create` 返回的 **AgentHandle** 带一具 dispose，正是会关写句柄、摘 agent/session 的
 * 外层 teardown。`SessionController` 只取 `.agent`、把 handle 丢掉；本模块在服务实例上包一层，把 handle 按会话 id 记下来供 `evictLive`
 * 在移入回收站时**真正把 agent 也关掉**。不是公开契约（见 `evictLive` 的注释）。
 */
interface AgentHandleLike {
  readonly agent?: { readonly id?: unknown }
  dispose?: () => Promise<void>
}
type AgentMethod = (...args: unknown[]) => Promise<unknown>
const CAPTURED_AGENT_HANDLES = Symbol.for('dsh-session-delete.captured-agent-handles')
const CAPTURED_AGENT_WRAPPERS = Symbol.for('dsh-session-delete.captured-agent-wrappers')

/** 一次包装的记账：卸载时按它把方法写回原函数。`restoreTo` 是写回的目标——代理读回的 `original` 可能是新包的影子，只有目标自有的原函数才该落回服务。 */
interface WrapperRecord {
  readonly name: 'resume' | 'create'
  readonly original: AgentMethod
  readonly restoreTo: AgentMethod
  readonly wrapped: AgentMethod
}

interface AgentServiceLike {
  resume?: AgentMethod
  create?: AgentMethod
  [CAPTURED_AGENT_HANDLES]?: Map<string, () => Promise<void>>
  [CAPTURED_AGENT_WRAPPERS]?: WrapperRecord[]
}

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

/** 在 `ctx.agents` 上包一层 `resume` / `create`，把返回的 agent handle 的 dispose 按会话 id 记下。
 *  服务缺席时走 `ctx.inject(['agents'])` **等服务挂上再装**——live profile 的激活顺序可能早于 `agents` 就绪；只在 apply 时 `get`
 *  一次会让捕获静默缺席（真机症状：刚移入回收站的会话恢复后旧 agent 拦住 prompt）。形状不符 / 属性不可写都只是**不捕获**，不影响激活。
 *
 *  **symbol 表**：句柄表挂在服务实例上；同一个 agents 服务上的第二次安装看见它就直接共用，不把 wrapper 套第二层。
 *  **安装者拥有 wrapper**：包装记录先在闭包里留一份，同时挂到 symbol；第一次成功安装时经 `ctx.effect` 注册卸载恢复——
 *  按 own property descriptor 的身份把 `resume` / `create` 写回目标自有的原函数（代理读回的影子不写回，别人后装的 wrapper 不动）。
 *  恢复一次即锁死：晚到的安装与 handle 落地都被 `restored` 挡住；没有 `ctx.effect`（假件 / 旧 ctx）时包装照装，只是没有恢复。
 *  **读回判据**：cordis 的 traceable 服务代理每次读函数都会新包一层，所以只能看 own property descriptor 的身份。
 */
export function captureAgentHandles(ctx: AgentCtxLike): AgentHandleStore {
  let handles = new Map<string, () => Promise<void>>()
  /** 本闭包装上的包装记录：symbol 写入是 best-effort，恢复不能只靠它。 */
  let ownWrappers: WrapperRecord[] | undefined
  let installed = false
  /** 卸载恢复只跑一次；同时是「清理之后不再安装、不再捕获」的闸。 */
  let restored = false
  /**
   * 卸载恢复：按记录倒序把仍是我们装的方法写回 `restoreTo`，再摘掉仍是本闭包那张表的 symbol 并清空句柄表。
   * 身份判据挡两件事：别人后装的 wrapper 不被覆盖；别人换过的 symbol 表不被误删。一条写回失败只跳过那一条，摘表在 `finally` 里照做。
   */
  const restore = (service: AgentServiceLike): void => {
    if (restored) return
    restored = true
    // 闭包自留的记录先于 symbol 写入建立，优先它：symbol 没写上时恢复也不至于无记录可写回。
    const records = ownWrappers ?? service[CAPTURED_AGENT_WRAPPERS] ?? []
    try {
      for (const record of [...records].reverse()) {
        try {
          if (Object.getOwnPropertyDescriptor(service, record.name)?.value === record.wrapped) {
            service[record.name] = record.restoreTo
          }
        } catch {
          // 一条写回失败不跳过其余记录：恢复宁可少写一条，也不让后面的全停。
        }
      }
    } finally {
      try {
        if (service[CAPTURED_AGENT_HANDLES] === handles) Reflect.deleteProperty(service, CAPTURED_AGENT_HANDLES)
        if (service[CAPTURED_AGENT_WRAPPERS] === records) Reflect.deleteProperty(service, CAPTURED_AGENT_WRAPPERS)
      } finally {
        handles.clear()
      }
    }
  }
  const install = (candidate: unknown): void => {
    if (installed || restored) return
    const service = candidate as AgentServiceLike | null | undefined
    // 宿主/假件可能回 null 或 undefined：空值判据按真实形状写（镜像钉死≠运行时必有）。
    if (service === undefined || service === null) return
    const existing = service[CAPTURED_AGENT_HANDLES]
    if (existing !== undefined) {
      // 同一个 agents 服务上第二次安装：它必须看第一层 wrapper 写的同一张表。
      handles = existing
      installed = true
      return
    }
    const wrappers: WrapperRecord[] = []
    let wrappedCount = 0
    for (const name of ['resume', 'create'] as const) {
      try {
        const original = service[name]
        if (typeof original !== 'function') continue
        // 写回必须落到目标自有的原函数：代理读到的 `original` 可能只是当次新包的影子。
        const own: unknown = Object.getOwnPropertyDescriptor(service, name)?.value
        const restoreTo: AgentMethod = typeof own === 'function' ? (own as AgentMethod) : original
        const wrapped: AgentMethod = function (this: unknown, ...args: unknown[]) {
          // 显式写类型实参：`Reflect.apply` 的返回类型由它们决定，不再需要 `as Promise<unknown>` 断言。
          const result = Reflect.apply<unknown, unknown[], Promise<unknown>>(original, this, args)
          void result.then(
            (value) => {
              // 卸载后落地的不再进表：表已清空，写进去就是一具没人再 dispose 的 handle。
              if (restored) return
              const handle = value as AgentHandleLike | null | undefined
              const id = handle?.agent?.id
              const dispose = handle?.dispose
              if (typeof id !== 'string' || id.length === 0 || typeof dispose !== 'function') return
              // 必须带着接收者调用：宿主的 dispose 可能是类方法，摘下方法引用再裸调会丢 `this`。
              // 失败只由 evictLive 记一条诊断、不改在场三态——丢 `this` 就成了「收尾没跑，却照旧通告已摘」的静默回归。
              handles.set(id, async () => {
                await dispose.call(handle)
              })
            },
            () => undefined,
          )
          return result
        }
        service[name] = wrapped
        // **不能拿 `service[name]` 读回比身份**：cordis 的 traceable 服务代理每次读函数都会新包一层，读回永远不等于
        // 刚写进去的那个函数。赋值本身落在代理的目标对象上，调用也真的走 wrapper；这条身份比较是假警报
        // （resume 已包上却在这里抛，循环没走到 create ⇒ 新建会话的 handle 一个都没捕获）。
        if (Object.getOwnPropertyDescriptor(service, name)?.value !== wrapped) {
          throw new Error(`agents.${name} is not writable`)
        }
        wrappers.push({ name, original, restoreTo, wrapped })
        wrappedCount += 1
      } catch {
        // 一个方法装不上不该拖死另一个；两个都没装上才是"不捕获"。
      }
    }
    if (wrappedCount === 0) return
    // 先立闭包记录、再写 best-effort 的 symbol：symbol 写不上时恢复仍有记录可用。
    ownWrappers = wrappers
    try {
      // 标记写在 symbol 上，代理的 symbol 分支直通目标；第二次安装（get 与 inject 各一次）会看见它，不会把 resume/create 套第二层。
      service[CAPTURED_AGENT_HANDLES] = handles
      service[CAPTURED_AGENT_WRAPPERS] = wrappers
    } catch {
      // 标记只服务重复安装的判定；写不上不改变 wrapper 已经装上这一事实（恢复记录另有闭包一份）。
    }
    installed = true
    try {
      // 恢复挂在插件自己的 effect 上：卸载时框架跑这条清理。注册不上只是少一条恢复，包装照旧生效。
      ctx.effect?.(() => () => restore(service), 'session-delete.agent-handles')
    } catch {
      // 同上：effect 注册失败不影响已装上的捕获。
    }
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
      const dispose = handles.get(sessionId)
      if (dispose === undefined) return
      try {
        await dispose()
      } finally {
        // 只摘**这一份**：dispose 在飞时同一会话可能已重新 resume 并装上新句柄，
        // 旧收尾不能把新句柄从表里抹掉（否则下一次 evictLive 会漏掉它）。
        if (handles.get(sessionId) === dispose) handles.delete(sessionId)
      }
    },
  }
}
