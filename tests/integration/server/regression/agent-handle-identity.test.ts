/**
 * agent handle 回归。事故 2026-12-03（v0.13.0）：会话重新 resume 后，旧句柄的 dispose 收尾无条件摘表，
 * 抹掉新装上的句柄；卸载恢复也不按身份写回，会覆盖别人后装的 wrapper。判据：两份收尾都只动自己那份。
 */
import { describe, expect, it } from 'vitest'
import { captureAgentHandles } from '../../../../src/server/adapters/ports/agent-handles.js'

const HANDLES = Symbol.for('dsh-session-delete.captured-agent-handles')

interface CleanupContext {
  ctx: { get(name: string): unknown; effect(execute: () => () => unknown, label?: string): unknown }
  disposeAll(): Promise<void>
}

function ctxWithEffect(agents: unknown): CleanupContext {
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

describe('agent handle 卸载与旧 dispose 的身份判据', () => {
  // 2026-12-03 · 卸载恢复无条件写回，覆盖别人后装的 wrapper；判据：只按身份写回自己那条、不删别人句柄表。
  it('卸载恢复不覆盖别人后装的 wrapper，也不删别人换过的句柄表', async () => {
    const originalResume = async () => ({ agent: { id: 's1' }, dispose: async () => {} })
    const originalCreate = async () => ({ agent: { id: 's2' }, dispose: async () => {} })
    const agents: Record<PropertyKey, unknown> = { resume: originalResume, create: originalCreate }
    const env = ctxWithEffect(agents)
    captureAgentHandles(env.ctx)

    // 我们之后另一个安装者把 resume 换掉、把句柄表换成自己那张。
    const foreignResume = async () => ({ agent: { id: 's3' }, dispose: async () => {} })
    const foreignHandles = new Map<string, () => Promise<void>>()
    agents.resume = foreignResume
    agents[HANDLES] = foreignHandles
    await env.disposeAll()

    expect(Object.getOwnPropertyDescriptor(agents, 'resume')?.value).toBe(foreignResume)
    expect(Reflect.get(agents, HANDLES)).toBe(foreignHandles)
    // 我们装过的另一条（create）照常恢复。
    expect(Object.getOwnPropertyDescriptor(agents, 'create')?.value).toBe(originalCreate)
  })

  // 2026-12-03 · 旧 dispose 无条件摘表抹掉新句柄 → evictLive 漏关 agent；判据：旧收尾只摘自己那份。
  it('旧 dispose 在飞时新句柄已装上：旧收尾不摘新句柄，下一次 dispose 仍能关掉新的', async () => {
    let releaseOld!: () => void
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
    // 旧收尾还挂在 gate 上时会话被重新 resume：新句柄已进表。
    await agents.resume()
    await Promise.resolve()
    releaseOld()
    await oldDispose
    await store.dispose('s1')
    expect(disposed).toEqual(['old', 'new'])
  })
})
