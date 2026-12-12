/** Playwright 台架入口：真实浏览器里挂完整回收站面板，网络边界用内存假远端替换。 */
import { createRoot } from 'react-dom/client'
import { TrashPanel } from '../../src/client/features/trash/trash-panel.js'
import { installClientScene } from '../../src/client/scene.js'
import { installStyles } from '../../src/client/ui/styles.js'
import { fakeRemote } from './fake-remote.js'

installClientScene()
/** 样式只在真实入口的 `apply` 里装（ADR-0106）；台架不走入口，得自己装一次，否则截出来是无样式的界面。 */
installStyles()

const root = document.getElementById('root')
if (root === null) throw new Error('台架缺少 #root')

createRoot(root).render(
  <div style={{ height: '100vh', width: '100vw' }}>
    <TrashPanel deps={fakeRemote} />
  </div>,
)
