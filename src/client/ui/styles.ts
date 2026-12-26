/**
 * 本插件控件的样式装载：把 `ui.css` / `markdown.css` / `forms.css` 与 `layout-*.css` 四段的文本按序挂成一个 `<style>`。
 *
 * **装载点归 `apply` 的 effect，不归模块作用域**：宿主从 `dsh-v0.1.0-rc.7` 的 `dsh-client-modules`
 * 重构起就不再认领「工厂物化期间注入的 `<style>`」；0.2.2-rc.2 起官方样式通道是客户端注册对象上的
 * `meta: () => ({ stylesheets })`，由 `dsh-client-ui-renderer` 的 `DocumentStyles` 建标签并负责卸载、
 * 换代。本插件沿用 ADR-0106 的生命周期管理方式，资源在 `apply` 里用 `ctx.effect` 注册并返回清理函数
 * （`references/ui-plugin.md`：「Register styles, timers, listeners and other resources inside
 * `apply` with `ctx.effect`/`ctx.on` and return their cleanup functions」）。工厂保持零副作用。
 *
 * 生命周期：每次激活建一个新的标签并摘掉同标记的旧标签；清理只摘自己那一枚。HMR 换代先释放旧
 * fiber（清理跑过）再执行新模块，所以新 CSS 会顶掉旧的，不需要为样式专门硬刷新。
 *
 * **不发布任何全局状态**：官方的 `pointerModality` 会往 `document.documentElement` 写
 * `data-input-modality` 属性，那是宿主自己那份 primitives 的职责（它已经在跑），我们只在本文件里
 * 记一个本地标志位（见 `Tooltip.tsx`）。
 */
import css from './ui.css'
import formsCss from './forms.css'
import layoutListCss from './layout-list.css'
import layoutDetailCss from './layout-detail.css'
import layoutOverlayCss from './layout-overlay.css'
import layoutMaintenanceCss from './layout-maintenance.css'
import layoutIntegrationsCss from './layout-integrations.css'

/** 布局样式按级联顺序拼回。 */
const layoutCss = `${layoutListCss}
${layoutDetailCss}
${layoutOverlayCss}
${layoutMaintenanceCss}
${layoutIntegrationsCss}`
import markdownCss from './markdown.css'

/** 本插件样式表的识别标记：同标记的旧表在新一次激活时被替换，清理只负责自己那一枚。 */
const STYLE_MARKER = 'dsh-session-delete'

/**
 * 装一份样式表，返回只摘这一枚的清理函数。重复激活时先摘掉同标记的旧表（HMR 换代或旧版本残留），
 * 再挂新的——这样 CSS 文本总是当前模块这一份，而不是被幂等标记挡在旧文本上。
 */
export function installStyles(): () => void {
  if (typeof document === 'undefined') return () => undefined
  const head = document.head
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- lib.dom 把 document.head 钉成非空，但运行时（早期文档/异常环境）可能为 null；这是「镜像钉死≠运行时必有」。
  if (head === null) return () => undefined
  for (const stale of head.querySelectorAll(`style[data-dsh-session-delete="${STYLE_MARKER}"]`)) stale.remove()
  const element = document.createElement('style')
  element.setAttribute('data-dsh-session-delete', STYLE_MARKER)
  // `markdown.css` 与控件那几份**分开写、一起装**：`markdown.css` 是我们给会话正文排的字阶（吃宿主
  // markdown token），`forms.css` 是设置表单控件、`layout-*.css` 是清单行 / 行内动作 / 工作步骤开关与
  // 组头图标的伪类（inline style 表达不了 `:hover` / `:focus-within`），三份都不属于抄本对照表；
  // `ui.css` 是照官方明文逐字抄的那份表（核对口径见 `ui.css` 文件头：按那张来源表逐属性零差异，
  // 条数不钉在这里）——四份的来源与核对方式不同，装运可以同一趟。
  element.textContent = `${css}\n${markdownCss}\n${formsCss}\n${layoutCss}`
  head.appendChild(element)
  return () => {
    element.remove()
  }
}

/**
 * 输入模态：最近一次输入是**指针**还是**键盘**。
 *
 * `Tooltip` 用它挡掉「指针交互之后紧接着到来的 focus」——菜单收起时宿主会把焦点还给触发按钮，
 * 那一拍不该把我们的提示顶出来（官方 `pointerModality()` 的同一条契约，实现也一样：
 * `pointerdown` 置真、`keydown` 置假）。官方还会据此发布 `data-input-modality` 去控制焦点环的
 * 显隐，**那件事不复制**：宿主自己那份 primitives 已经在同一份文档上发布了它，我们再来一份就是
 * 两个写入者抢同一个属性。
 *
 * 监听器归 `apply` 的 effect（`src/client/index.tsx` 的 `installPointerModality`）：用户在
 * 卸载 / HMR 换代时要把它们摘掉，模块作用域装上就没人负责收了。样式同理，走 `installStyles`
 * 的 effect（见文件头）。
 */
let pointerModality = false

/** 装上两个捕获阶段的监听器，返回摘除函数。重复调用会装两套，所以调用点只该是 `apply` 的一个 effect。 */
export function installPointerModality(): () => void {
  if (typeof window === 'undefined') return () => undefined
  const onPointerDown = (): void => {
    pointerModality = true
  }
  const onKeyDown = (): void => {
    pointerModality = false
  }
  window.addEventListener('pointerdown', onPointerDown, true)
  window.addEventListener('keydown', onKeyDown, true)
  return () => {
    window.removeEventListener('pointerdown', onPointerDown, true)
    window.removeEventListener('keydown', onKeyDown, true)
    // 卸载把全局标志还原：不给下一次激活 / 其他读者留下上一任的输入模态。
    pointerModality = false
  }
}

/** 最近一次输入是否来自指针（仅本插件自用）。 */
export function isPointerModality(): boolean {
  return pointerModality
}
