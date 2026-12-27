import { expect, it, vi } from 'vitest'
import { captureAgentHandles } from '../../../../src/server/adapters/ports/agent-handles.js'
import { must } from '../../../support/fixture.js'

function install(capture: typeof captureAgentHandles, agents: object) {
  let release: (() => unknown) | undefined
  const store = capture({
    get: (name) => (name === 'agents' ? agents : undefined),
    effect: (setup) => {
      release = setup()
    },
  })
  return { store, unload: must(release, '插件卸载回调') }
}

it('独立求值的模块交叠加载，接管者能释放交接前后捕获的句柄', async () => {
  // 热重载会重建模块局部状态，两次调用同一个导出函数无法复现。
  vi.resetModules()
  const { captureAgentHandles: reload } = await import('../../../../src/server/adapters/ports/agent-handles.js')
  const disposed: string[] = []
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const resume = async (id: string, delayed = false) => {
    if (delayed) await gate
    return {
      agent: { id },
      dispose: async () => {
        disposed.push(delayed ? `late-${id}` : id)
      },
    }
  }
  const agents = { resume }
  const previous = install(captureAgentHandles, agents)
  const before = await agents.resume('before')
  const pending = [agents.resume('after', true), agents.resume('other', true), agents.resume('closed', true)]
  const current = install(reload, agents)
  await previous.unload()
  const after = await agents.resume('after')

  const closed = await agents.resume('closed')
  await closed.dispose()
  must(release, '放行晚到的句柄')()
  await Promise.all(pending)
  await current.store.dispose('closed')
  await current.store.dispose('other')
  await current.store.dispose(before.agent.id)
  await current.store.dispose(after.agent.id)
  expect(disposed).toEqual(['closed', 'late-other', 'before', 'after'])
  await current.unload()
  expect(agents.resume).toBe(resume)
})
