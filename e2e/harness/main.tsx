/** Playwright 台架入口：真实浏览器里挂完整回收站面板，网络边界用内存假远端替换。 */
import { AGENT_OFF } from '../../src/shared/wire.js'
import { DEFAULT_CONFIG } from '../../src/server/config.js'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { TrashPanel } from '../../src/client/features/trash/trash-panel.js'
import { DeleteActionHost, UndoToast } from '../../src/client/features/write/index.js'
import { installClientScene } from '../../src/client/scene.js'
import { installStyles } from '../../src/client/ui/styles.js'
import { SessionMenu } from '../../tests/client/support/session-menu.js'
import { currentSession, fakeRemote, watchExternalTrash } from './fake-remote.js'

// 直接取默认值：截图展示的是默认配置，手抄一份会悄悄漂。
let value = structuredClone({ ...DEFAULT_CONFIG, agent: { ...AGENT_OFF } })
let revision = 0
let user: Record<string, unknown> = {}
const snapshot = () => ({ status: 'ready' as const, writable: true, revision, value, user, base: DEFAULT_CONFIG })
let held = snapshot()
const listeners = new Set<() => void>()
const scene = installClientScene()
watchExternalTrash(() => scene.trashRevisions.invalidate())
const flags = new URLSearchParams(location.search)
if (flags.has('nativeDelete')) scene.capabilities.nativeDelete.set(value.takeOverDelete ?? true)
const integrations = flags.has('integrations')
const detected = integrations ? { integrations, integrationSources: ['ds-bot' as const] } : {}
scene.capabilities.applyProbe({ warm: true, purgeSelection: false, ...detected })
scene.settings.set({
  describe: () => ({ getSnapshot: () => ({ error: null }), subscribe: () => () => {}, ensure: async () => {} }),
  get: () => ({
    getSnapshot: () => held,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    async mutate(ops, expected) {
      if (revision !== expected) return false
      user = structuredClone(user)
      for (const op of ops) {
        const layer = op.path[0] === 'agent' ? (user.agent ??= {}) : user
        const key = op.path.at(-1) ?? ''
        if (op.op === 'unset') Reflect.deleteProperty(layer, key)
        else Object.assign(layer, { [key]: op.value })
      }
      value = { ...DEFAULT_CONFIG, ...user, agent: { ...AGENT_OFF, ...(user.agent as object) } }
      revision++
      held = snapshot()
      for (const listener of listeners) listener()
      return true
    },
  }),
})
/** 样式只在真实入口的 `apply` 里装（ADR-0106）；台架不走入口，得自己装一次，否则截出来是无样式的界面。 */
installStyles()

const root = document.getElementById('root')
if (root === null) throw new Error('台架缺少 #root')

const remote = {
  ...fakeRemote,
  integrations: integrations
    ? fakeRemote.integrations.bind(fakeRemote)
    : async () => ({ ok: true as const, value: { revision: '0'.repeat(64), sources: [] } }),
  capabilities: async () => ({
    ok: true as const,
    value: { warm: true, purgeSelection: value.agent.enabled && value.agent.purge !== 'deny', ...detected },
  }),
}

/** 台架只画宿主的会话菜单入口。菜单动作、执行与撤销均走插件的生产组件。 */
function SessionList() {
  const [open, setOpen] = useState(false)
  scene.trashRevisions.use()
  const session = currentSession()
  if (!session) return null
  return (
    <nav aria-label="会话列表">
      <button type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        会话菜单「{session.title}」
      </button>
      {open && (
        <div role="menu" aria-label="会话菜单">
          <SessionMenu sessionId={session.sessionId} title={session.title} close={() => setOpen(false)} />
        </div>
      )}
    </nav>
  )
}

createRoot(root).render(
  <>
    {flags.has('session') && (
      <>
        <SessionList />
        <DeleteActionHost deps={remote} />
        <UndoToast deps={remote} />
      </>
    )}
    <div style={{ height: '100vh', width: '100vw' }}>
      <TrashPanel deps={remote} />
    </div>
  </>,
)
