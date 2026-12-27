import { Session } from 'node:inspector/promises'
import { describe, expect, it, vi } from 'vitest'
import { captureAgentHandles } from '../../../../src/server/adapters/ports/agent-handles.js'
import { must } from '../../../support/fixture.js'
import { holdCalls } from '../../../support/world.js'

const CAPTURE = Symbol.for('dsh-session-delete.agent-handle-capture')

// WeakRef 至少保活到当前任务末尾。跨一轮后主动触发 GC，不等 FinalizationRegistry 调度。
async function collectGarbage(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
  const session = new Session()
  session.connect()
  try {
    await session.post('HeapProfiler.collectGarbage')
  } finally {
    session.disconnect()
  }
}

function ctxWithEffect(agents: unknown): {
  ctx: { get(name: string): unknown; effect(execute: () => () => unknown, label?: string): unknown }
  disposeAll(): Promise<void>
} {
  const cleanups: (() => unknown)[] = []
  return {
    ctx: {
      get: (name) => (name === 'agents' ? agents : undefined),
      effect: (execute) => {
        cleanups.push(execute())
      },
    },
    async disposeAll() {
      for (const cleanup of cleanups.reverse()) await cleanup()
    },
  }
}

describe('captureAgentHandles', () => {
  it('captures resume/create handles by session id and disposes once', async () => {
    const disposed: string[] = []
    const handle = (id: string) => ({
      agent: { id },
      dispose: async () => {
        disposed.push(id)
      },
    })
    const agents = { resume: async () => handle('s1'), create: async () => handle('s2') }
    const store = captureAgentHandles({ get: (name) => (name === 'agents' ? agents : undefined) })
    await agents.resume()
    await agents.create()
    await store.dispose('s1')
    await store.dispose('s2')
    await store.dispose('s2')
    expect(disposed).toEqual(['s1', 's2'])
  })

  it('disposes with the handle as receiver（宿主 dispose 可能是类方法，摘下会丢 this）', async () => {
    const disposed: string[] = []
    class HostHandle {
      readonly agent: { id: string }
      constructor(agent: { id: string }) {
        this.agent = agent
      }
      async dispose(): Promise<void> {
        disposed.push(this.agent.id)
      }
    }
    const agents = {
      resume: async () => new HostHandle({ id: 's1' }),
      create: async () => new HostHandle({ id: 's2' }),
    }
    const store = captureAgentHandles({ get: (name) => (name === 'agents' ? agents : undefined) })
    await agents.resume()
    await store.dispose('s1')
    expect(disposed).toEqual(['s1'])
  })

  it('installs each wrapper once even when the service proxy returns a new function on read', async () => {
    const writes: string[] = []
    const raw = {
      resume: async () => ({ agent: { id: 's1' }, dispose: async () => {} }),
      create: async () => ({ agent: { id: 's2' }, dispose: async () => {} }),
    }
    const traced = new Proxy(raw, {
      // get 的返回值是 any：先收成 unknown 再按 typeof 分支；apply 处理器显式标参，
      // 不让 `any` 从 `Reflect.get/apply` 渗到 Proxy handler 以外。
      get(target, prop, receiver): unknown {
        const value: unknown = Reflect.get(target, prop, receiver)
        return typeof value === 'function'
          ? new Proxy(value, {
              apply: (fn, thisArg: unknown, args: unknown[]): unknown => Reflect.apply(fn, thisArg, args),
            })
          : value
      },
      set(target, prop, value, receiver) {
        writes.push(String(prop))
        return Reflect.set(target, prop, value, receiver)
      },
    })
    const ctx = { get: (name: string) => (name === 'agents' ? traced : undefined) }
    const first = captureAgentHandles(ctx)
    const second = captureAgentHandles(ctx)
    await traced.resume()
    await first.dispose('s1')
    await second.dispose('s1')
    expect(writes.filter((name) => name === 'resume')).toHaveLength(1)
    expect(writes.filter((name) => name === 'create')).toHaveLength(1)
  })

  // 恢复写回的钉：代理读回的 `original` 只是当次新包的影子；目标自有 descriptor 按 descriptor 还原，原型方法才删属性。
  it('卸载恢复写回目标自有原函数，不把代理读回的函数留在服务上', async () => {
    const raw = {
      resume: async () => ({ agent: { id: 's1' }, dispose: async () => {} }),
      create: async () => ({ agent: { id: 's2' }, dispose: async () => {} }),
    }
    const rawResume = raw.resume
    const rawCreate = raw.create
    const traced = new Proxy(raw, {
      get(target, prop, receiver): unknown {
        const value: unknown = Reflect.get(target, prop, receiver)
        return typeof value === 'function'
          ? new Proxy(value, {
              apply: (fn, thisArg: unknown, args: unknown[]): unknown => Reflect.apply(fn, thisArg, args),
            })
          : value
      },
    })
    const cleanups: (() => unknown)[] = []
    captureAgentHandles({
      get: (name) => (name === 'agents' ? traced : undefined),
      effect: (execute) => {
        cleanups.push(execute())
      },
    })
    for (const cleanup of cleanups.reverse()) await cleanup()
    expect(Object.getOwnPropertyDescriptor(raw, 'resume')?.value).toBe(rawResume)
    expect(Object.getOwnPropertyDescriptor(raw, 'create')?.value).toBe(rawCreate)
  })

  it('waits for a late agents service via inject', async () => {
    let install: ((child: { get(name: string): unknown }) => void) | undefined
    const disposed: string[] = []
    const handle = {
      agent: { id: 's1' },
      dispose: async () => {
        disposed.push('s1')
      },
    }
    const agents = { resume: async () => handle, create: async () => handle }
    const store = captureAgentHandles({
      get: () => undefined,
      inject: (_names, callback) => {
        install = callback
      },
    })
    expect(install).toBeDefined()
    must(install, 'inject 送来的 install 回调')({ get: (name) => (name === 'agents' ? agents : undefined) })
    await agents.resume()
    await store.dispose('s1')
    expect(disposed).toEqual(['s1'])
  })

  it('disposing an unknown session is a no-op', async () => {
    const store = captureAgentHandles({ get: () => undefined })
    await expect(store.dispose('ghost')).resolves.toBeUndefined()
  })

  it('propagates a dispose failure to the caller but forgets the entry', async () => {
    const failure = new Error('dispose failed')
    const agents = {
      resume: async () => ({
        agent: { id: 's1' },
        dispose: async () => {
          throw failure
        },
      }),
    }
    const store = captureAgentHandles({ get: (name) => (name === 'agents' ? agents : undefined) })
    await agents.resume()
    await expect(store.dispose('s1')).rejects.toBe(failure)
    await expect(store.dispose('s1')).resolves.toBeUndefined()
  })

  it('卸载时把 resume/create 恢复回原函数并摘掉 symbol 表', async () => {
    const originalResume = async () => ({ agent: { id: 's1' }, dispose: async () => {} })
    const originalCreate = async () => ({ agent: { id: 's2' }, dispose: async () => {} })
    const agents: Record<PropertyKey, unknown> = { resume: originalResume, create: originalCreate }
    const env = ctxWithEffect(agents)
    const store = captureAgentHandles(env.ctx)

    expect(Object.getOwnPropertyDescriptor(agents, 'resume')?.value).not.toBe(originalResume)
    await env.disposeAll()
    expect(Object.getOwnPropertyDescriptor(agents, 'resume')?.value).toBe(originalResume)
    expect(Object.getOwnPropertyDescriptor(agents, 'create')?.value).toBe(originalCreate)
    expect(Reflect.get(agents, CAPTURE)).toBeUndefined()
    await expect(store.dispose('s1')).resolves.toBeUndefined()
  })

  it('双次安装不双层包装；清理后两条方法都恢复', async () => {
    const calls: string[] = []
    const originalResume = async () => {
      calls.push('resume')
      return { agent: { id: 's1' }, dispose: async () => {} }
    }
    const agents = { resume: originalResume, create: async () => ({ agent: { id: 's2' }, dispose: async () => {} }) }
    const env = ctxWithEffect(agents)
    captureAgentHandles(env.ctx)
    captureAgentHandles(env.ctx)
    await agents.resume()
    expect(calls).toEqual(['resume'])
    await env.disposeAll()
    expect(Object.getOwnPropertyDescriptor(agents, 'resume')?.value).toBe(originalResume)
  })

  it('晚挂载的 agents 也走同一条清理', async () => {
    let install: ((child: { get(name: string): unknown }) => void) | undefined
    const cleanups: (() => unknown)[] = []
    const ctx = {
      get: () => undefined,
      inject: (_names: readonly string[], callback: (child: { get(name: string): unknown }) => void) => {
        install = callback
      },
      effect: (execute: () => () => unknown) => {
        cleanups.push(execute())
      },
    }
    captureAgentHandles(ctx)
    const originalResume = async () => ({ agent: { id: 's1' }, dispose: async () => {} })
    const agents = { resume: originalResume, create: async () => ({ agent: { id: 's2' }, dispose: async () => {} }) }
    install?.({ get: () => agents })
    expect(Object.getOwnPropertyDescriptor(agents, 'resume')?.value).not.toBe(originalResume)
    for (const cleanup of cleanups.reverse()) await cleanup()
    expect(Object.getOwnPropertyDescriptor(agents, 'resume')?.value).toBe(originalResume)
  })

  // `restored` 闸的钉：清理后同一条 inject 回调再送新服务，不许给新服务再包一层。
  it('清理后 inject 再送新服务：旧服务已恢复，新服务不再安装', async () => {
    let install: ((child: { get(name: string): unknown }) => void) | undefined
    const cleanups: (() => unknown)[] = []
    captureAgentHandles({
      get: () => undefined,
      inject: (_names, callback) => {
        install = callback
      },
      effect: (execute) => {
        cleanups.push(execute())
      },
    })
    const originalAResume = async () => ({ agent: { id: 's1' }, dispose: async () => {} })
    const originalACreate = async () => ({ agent: { id: 's2' }, dispose: async () => {} })
    const agentsA: Record<PropertyKey, unknown> = { resume: originalAResume, create: originalACreate }
    const notify = must(install, 'inject 送来的 install 回调')
    notify({ get: () => agentsA })
    const originalBResume = async () => ({ agent: { id: 's3' }, dispose: async () => {} })
    const originalBCreate = async () => ({ agent: { id: 's4' }, dispose: async () => {} })
    const agentsB: Record<PropertyKey, unknown> = { resume: originalBResume, create: originalBCreate }
    for (const cleanup of cleanups.reverse()) await cleanup()
    expect(Object.getOwnPropertyDescriptor(agentsA, 'resume')?.value).toBe(originalAResume)
    expect(Object.getOwnPropertyDescriptor(agentsA, 'create')?.value).toBe(originalACreate)
    notify({ get: () => agentsB })
    expect(Object.getOwnPropertyDescriptor(agentsB, 'resume')?.value).toBe(originalBResume)
    expect(Object.getOwnPropertyDescriptor(agentsB, 'create')?.value).toBe(originalBCreate)
  })

  // 恢复不依赖 best-effort 的 symbol 写入：symbol 一个都写不上时，闭包那份记录照样把方法写回。
  it('symbol 写不上时卸载恢复仍按闭包记录写回', async () => {
    const originalResume = async () => ({ agent: { id: 's1' }, dispose: async () => {} })
    const originalCreate = async () => ({ agent: { id: 's2' }, dispose: async () => {} })
    const raw: Record<PropertyKey, unknown> = { resume: originalResume, create: originalCreate }
    const traced = new Proxy(raw, {
      set(target, prop, value, receiver) {
        if (typeof prop === 'symbol') throw new TypeError('symbol 写入被拒')
        return Reflect.set(target, prop, value, receiver)
      },
    })
    const cleanups: (() => unknown)[] = []
    captureAgentHandles({
      get: (name) => (name === 'agents' ? traced : undefined),
      effect: (execute) => {
        cleanups.push(execute())
      },
    })
    expect(Reflect.get(raw, CAPTURE)).toBeUndefined()
    for (const cleanup of cleanups.reverse()) await cleanup()
    expect(Object.getOwnPropertyDescriptor(raw, 'resume')?.value).toBe(originalResume)
    expect(Object.getOwnPropertyDescriptor(raw, 'create')?.value).toBe(originalCreate)
  })

  it('首次注入 agents 前插件已卸载，不再包装迟到的服务', async () => {
    const env = ctxWithEffect(undefined)
    let install: ((child: { get(name: string): unknown }) => void) | undefined
    captureAgentHandles({
      ...env.ctx,
      inject: (_names, callback) => {
        install = callback
      },
    })
    await env.disposeAll()
    const resume = async () => ({ agent: { id: 's1' }, dispose: async () => {} })
    const agents = { resume }
    must(install, '注入回调')({ get: () => agents })
    expect(agents.resume).toBe(resume)
  })

  it('卸载后重装到同一服务，旧 resume 晚到也不能覆盖同 ID 的新句柄', async () => {
    const stale = vi.fn(async () => {})
    const fresh = vi.fn(async () => {})
    const delayed = vi.fn(async () => ({ agent: { id: 's1' }, dispose: stale }))
    const gate = holdCalls(delayed)
    const agents = { resume: async (old: boolean) => (old ? delayed() : { agent: { id: 's1' }, dispose: fresh }) }
    const previous = ctxWithEffect(agents)
    captureAgentHandles(previous.ctx)
    const pending = agents.resume(true)
    await previous.disposeAll()
    const current = ctxWithEffect(agents)
    const store = captureAgentHandles(current.ctx)
    const next = await agents.resume(false)
    gate.release()
    await pending
    await store.dispose(next.agent.id)
    expect(fresh).toHaveBeenCalledTimes(1)
    expect(stale).not.toHaveBeenCalled()
    await current.disposeAll()
  })

  // 身份守卫的读数钉：实现只要改成「无条件写回 / 无条件删 symbol」，这条就红。
  it('卸载恢复不覆盖别人后装的 wrapper，也不删别人换过的服务标记', async () => {
    const originalResume = async () => ({ agent: { id: 's1' }, dispose: async () => {} })
    const originalCreate = async () => ({ agent: { id: 's2' }, dispose: async () => {} })
    const agents: Record<PropertyKey, unknown> = { resume: originalResume, create: originalCreate }
    const env = ctxWithEffect(agents)
    captureAgentHandles(env.ctx)

    const foreignResume = async () => ({ agent: { id: 's3' }, dispose: async () => {} })
    const foreignCapture = {}
    agents.resume = foreignResume
    agents[CAPTURE] = foreignCapture
    await env.disposeAll()

    expect(Object.getOwnPropertyDescriptor(agents, 'resume')?.value).toBe(foreignResume)
    expect(Reflect.get(agents, CAPTURE)).toBe(foreignCapture)
    expect(Object.getOwnPropertyDescriptor(agents, 'create')?.value).toBe(originalCreate)
  })

  // 会话在旧 dispose 在飞时重新 resume 是真实时序：旧收尾的 finally 若无条件 `handles.delete(id)`，
  // 会把刚装上的新句柄抹掉，下一次 evictLive 就漏掉这具 agent。
  it('旧 dispose 在飞时新句柄已装上：旧 finally 不摘新句柄', async () => {
    let releaseOld: (() => void) | undefined
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve
    })
    const disposed: string[] = []
    let resumed = 0
    const agents = {
      resume: async () => {
        resumed += 1
        if (resumed === 1) {
          return {
            agent: { id: 's1' },
            dispose: async () => {
              await oldGate
              disposed.push('old')
            },
          }
        }
        return {
          agent: { id: 's1' },
          dispose: async () => {
            disposed.push('new')
          },
        }
      },
      create: async () => ({ agent: { id: 's2' }, dispose: async () => {} }),
    }
    const store = captureAgentHandles({ get: (name) => (name === 'agents' ? agents : undefined) })
    await agents.resume()
    const oldDispose = store.dispose('s1')
    await Promise.resolve()
    await agents.resume()
    await Promise.resolve()
    releaseOld?.()
    await oldDispose
    await store.dispose('s1')
    expect(disposed).toEqual(['old', 'new'])
  })

  it('反例 C3：基于原型 class 的 agents 服务经 Proxy 包装卸载后不留自有影子属性，暴露回原原型方法', async () => {
    class AgentsService {
      async resume() {
        return { agent: { id: 's1' }, dispose: async () => {} }
      }
      async create() {
        return { agent: { id: 's2' }, dispose: async () => {} }
      }
    }
    const instance = new AgentsService()
    const traced = new Proxy(instance, {
      get(target, prop, receiver): unknown {
        const value: unknown = Reflect.get(target, prop, receiver)
        return typeof value === 'function'
          ? new Proxy(value, {
              apply: (fn, thisArg: unknown, args: unknown[]): unknown => Reflect.apply(fn, thisArg, args),
            })
          : value
      },
    })
    const env = ctxWithEffect(traced)
    captureAgentHandles(env.ctx)
    expect(Object.prototype.hasOwnProperty.call(instance, 'resume')).toBe(true)
    await env.disposeAll()
    expect(Object.getOwnPropertyDescriptor(instance, 'resume')).toBeUndefined()
    expect(Object.getOwnPropertyDescriptor(instance, 'create')).toBeUndefined()
    expect(Reflect.get(instance, 'resume')).toBe(
      Object.getOwnPropertyDescriptor(AgentsService.prototype, 'resume')?.value,
    )
  })

  it('两份实例交叠时，剩余实例可继续释放新旧句柄，最后一次卸载才恢复原方法', async () => {
    const disposed: string[] = []
    const agents = {
      resume: async (id: string) => ({
        agent: { id },
        dispose: async () => {
          disposed.push(id)
        },
      }),
    }
    const originalResume = agents.resume
    const env1 = ctxWithEffect(agents)
    const env2 = ctxWithEffect(agents)
    const store1 = captureAgentHandles(env1.ctx)
    const store2 = captureAgentHandles(env2.ctx)
    const before = await agents.resume('s1')

    // 实例 1 先卸载：实例 2 的句柄表仍在，wrapper 仍在
    await env1.disposeAll()
    await store1.dispose(before.agent.id)
    expect(disposed).toEqual([])
    const after = await agents.resume('s2')
    await store2.dispose(before.agent.id)
    await store2.dispose(after.agent.id)
    expect(disposed).toEqual(['s1', 's2'])

    // 实例 2 再卸载：彻底还原原方法并摘除 symbol
    await env2.disposeAll()
    expect(Object.getOwnPropertyDescriptor(agents, 'resume')?.value).toBe(originalResume)
    expect(Reflect.get(agents, CAPTURE)).toBeUndefined()
  })

  it('重叠实例下服务换代：旧服务之后的新句柄仍进活实例共用的旧句柄表', async () => {
    const disposed: string[] = []
    const handle = (id: string) => ({
      agent: { id },
      dispose: async () => {
        disposed.push(id)
      },
    })
    const makeAgents = () => ({
      resume: async () => handle('shared'),
      create: async () => handle('other'),
    })
    const first = makeAgents()
    const second = makeAgents()
    let deliver: ((child: { get(name: string): unknown }) => void) | undefined
    const cleanups: (() => unknown)[] = []
    const storeA = captureAgentHandles({
      get: () => undefined,
      inject: (_names, callback) => {
        deliver = callback
      },
      effect: (execute) => {
        cleanups.push(execute())
      },
    })
    deliver?.({ get: (name) => (name === 'agents' ? first : undefined) })
    // B 直接共享同一份已装好的服务（同一份 symbol 表）。
    const storeB = captureAgentHandles({ get: (name) => (name === 'agents' ? first : undefined) })
    // A 重绑到新服务：旧服务还有 B 的活主，包装保留。
    deliver?.({ get: (name) => (name === 'agents' ? second : undefined) })
    await first.resume()
    await second.resume()
    await storeB.dispose('shared')
    expect(disposed).toEqual(['shared'])
    await storeA.dispose('shared')
    expect(disposed).toEqual(['shared', 'shared'])
    for (const cleanup of cleanups.reverse()) await cleanup()
  })

  it('agents 服务被宿主整体换代时重新包装新实例', async () => {
    const disposed: string[] = []
    let deliver: ((child: { get(name: string): unknown }) => void) | undefined
    const cleanups: (() => unknown)[] = []
    const store = captureAgentHandles({
      get: () => undefined,
      inject: (_names, callback) => {
        deliver = callback
      },
      effect: (execute) => {
        cleanups.push(execute())
      },
    })
    const first = {
      resume: async () => ({ agent: { id: 's1' }, dispose: async () => {} }),
    }
    deliver?.({ get: (name) => (name === 'agents' ? first : undefined) })
    const originalSecond = async () => ({
      agent: { id: 's2' },
      dispose: async () => {
        disposed.push('s2')
      },
    })
    const second: Record<PropertyKey, unknown> = { resume: originalSecond }
    deliver?.({ get: (name) => (name === 'agents' ? second : undefined) })
    expect(Object.getOwnPropertyDescriptor(second, 'resume')?.value).not.toBe(originalSecond)
    await (second.resume as () => Promise<unknown>)()
    await store.dispose('s2')
    expect(disposed).toEqual(['s2'])

    for (const cleanup of cleanups.reverse()) await cleanup()
    expect(Object.getOwnPropertyDescriptor(second, 'resume')?.value).toBe(originalSecond)
  })

  it('反例 C3：宿主自身调用 handle.dispose() 后自动从句柄表摘除，不重复 dispose', async () => {
    let calls = 0
    const handle = {
      agent: { id: 's1' },
      dispose: async () => {
        calls += 1
      },
    }
    const agents = {
      resume: async () => handle,
      create: async () => handle,
    }
    const env = ctxWithEffect(agents)
    const store = captureAgentHandles(env.ctx)
    const created = await agents.resume()
    await created.dispose()
    await store.dispose('s1')
    expect(calls).toBe(1)
  })

  it.each(['可写', '冻结'])('重叠实例在关闭期间再次接到同一%s句柄，只释放一次', async (mode) => {
    const dispose = vi.fn(async () => {})
    const gate = holdCalls(dispose)
    const handle = { agent: { id: 's1' }, dispose }
    if (mode === '冻结') Object.freeze(handle)
    const agents = { resume: async () => handle }
    const first = captureAgentHandles({ get: () => agents })
    const second = captureAgentHandles({ get: () => agents })
    await agents.resume()
    const closing = first.dispose('s1')
    await agents.resume()
    const concurrent = second.dispose('s1')
    const host = mode === '可写' ? handle.dispose() : undefined
    while (gate.waiting) gate.release()
    await Promise.all([closing, concurrent, host])
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it.each(['同步', '异步'])('宿主释放时%s通知插件再次释放，不重复关闭也不等待自身', async (mode) => {
    let calls = 0
    const agents = {
      resume: async () => ({
        agent: { id: 's1' },
        dispose: async () => {
          calls += 1
          if (mode === '异步') await Promise.resolve()
          if (calls === 1) await store.dispose('s1')
        },
      }),
    }
    const store = captureAgentHandles({ get: () => agents })
    const handle = await agents.resume()
    await handle.dispose()
    expect(calls).toBe(1)
  })

  it('启动时 agents 已在场：仍通过 inject 追踪后续热重载，且 child.effect 卸载不锁死换代重绑', async () => {
    const disposed: string[] = []
    let deliver:
      | ((child: {
          get(name: string): unknown
          effect?(execute: () => () => unknown, label?: string): unknown
        }) => void)
      | undefined
    const childCleanups: (() => unknown)[] = []
    const rootCleanups: (() => unknown)[] = []
    const originalFirstResume = async () => ({
      agent: { id: 's1' },
      dispose: async () => {
        disposed.push('s1')
      },
    })
    const first = { resume: originalFirstResume }
    const second = {
      resume: async () => ({
        agent: { id: 's2' },
        dispose: async () => {
          disposed.push('s2')
        },
      }),
    }
    const store = captureAgentHandles({
      get: (name) => (name === 'agents' ? first : undefined),
      inject: (_names, callback) => {
        deliver = callback
      },
      effect: (execute) => {
        rootCleanups.push(execute())
      },
    })
    expect(deliver).toBeDefined()
    expect(first.resume).not.toBe(originalFirstResume)
    const notify = must(deliver, 'boot-time inject callback')
    // 宿主交付首代服务对应的 child 上下文时必须补挂 child.effect；卸载首代后应立即还原首代包装。
    notify({
      get: () => first,
      effect: (execute) => {
        childCleanups.push(execute())
      },
    })
    expect(childCleanups).toHaveLength(1)
    for (const cleanup of childCleanups.splice(0)) await cleanup()
    expect(first.resume).toBe(originalFirstResume)
    notify({
      get: () => second,
      effect: (execute) => {
        childCleanups.push(execute())
      },
    })
    expect(childCleanups).toHaveLength(1)
    const handle2 = await second.resume()
    await store.dispose('s2')
    expect(disposed).toEqual(['s2'])
    expect(handle2.agent.id).toBe('s2')
    // 插件级卸载效果只注册一份，不会随服务重载叠加。
    expect(rootCleanups).toHaveLength(1)
    for (const cleanup of rootCleanups) await cleanup()
  })

  it('宿主丢弃 agent 后，仍在运行的插件不会因保留释放回调阻止回收', async () => {
    const dispose = vi.fn(async () => {})
    const agents = { resume: async () => ({ agent: { id: 's-weak' }, dispose }) }
    const store = captureAgentHandles({ get: () => agents })
    const ref = new WeakRef((await agents.resume()).agent)
    await collectGarbage()
    expect(ref.deref()).toBeUndefined()
    await store.dispose('s-weak')
    expect(dispose).not.toHaveBeenCalled()
  })

  it('宿主仍持有句柄时，卸载后的包装回调不会连带保留旧服务', async () => {
    const dispose = vi.fn(async () => {})
    const resume = async () => ({ agent: { id: 's1' }, dispose })
    const run = async () => {
      const agents = { resume }
      const env = ctxWithEffect(agents)
      captureAgentHandles(env.ctx)
      const handle = await agents.resume()
      await env.disposeAll()
      return { handle, ref: new WeakRef(agents) }
    }
    const { handle, ref } = await run()
    await collectGarbage()
    expect(ref.deref()).toBeUndefined()
    await handle.dispose()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('Cordis traceable Proxy 每次 get 返回不同包装：解开 cordis.original 判同实例，保留首帧已捕获句柄并只包装一次', async () => {
    const CORDIS_ORIGINAL = Symbol.for('cordis.original')
    const wrapTraceable = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(obj, prop, receiver) {
          if (prop === CORDIS_ORIGINAL) return obj
          return Reflect.get(obj, prop, receiver)
        },
      })
    const disposed: string[] = []
    let deliver:
      | ((child: {
          get(name: string): unknown
          effect?(execute: () => () => unknown, label?: string): unknown
        }) => void)
      | undefined
    const childCleanups: (() => unknown)[] = []
    const originalFirstResume = async () => ({
      agent: { id: 's-early' },
      dispose: async () => {
        disposed.push('s-early')
      },
    })
    const first = { resume: originalFirstResume }
    const second = {
      resume: async () => ({
        agent: { id: 's-reloaded' },
        dispose: async () => {
          disposed.push('s-reloaded')
        },
      }),
    }
    const store = captureAgentHandles({
      get: (name) => (name === 'agents' ? wrapTraceable(first) : undefined),
      inject: (_names, callback) => {
        deliver = callback
      },
    })
    const wrappedOnce = first.resume
    expect(wrappedOnce).not.toBe(originalFirstResume)
    // 在 inject 回调交付 child 之前已捕获的句柄，不能被不同 Proxy 身份误判为换代而清空。
    await first.resume()

    const notify = must(deliver, 'traceable inject callback')
    notify({
      get: () => wrapTraceable(first),
      effect: (execute) => {
        childCleanups.push(execute())
      },
    })
    expect(first.resume).toBe(wrappedOnce)
    expect(childCleanups).toHaveLength(1)

    await store.dispose('s-early')
    expect(disposed).toEqual(['s-early'])

    // child.effect 卸载后应正确还原首代服务，并允许热重载绑定二代 Proxy。
    for (const cleanup of childCleanups.splice(0)) await cleanup()
    expect(first.resume).toBe(originalFirstResume)

    notify({
      get: () => wrapTraceable(second),
      effect: (execute) => {
        childCleanups.push(execute())
      },
    })
    await second.resume()
    await store.dispose('s-reloaded')
    expect(disposed).toEqual(['s-early', 's-reloaded'])
  })
})
