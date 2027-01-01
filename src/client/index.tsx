/**
 * 浏览器半入口：探通取数通道后，按贡献表注册常驻槽位，按宿主能力和配置装卸系统删除确认框。
 * 会话菜单由 ctx.contextMenus 提供数据动作。槽位口径以宿主 slot-catalog（`@deepseek-ai/dsh-cordis-client-runner`
 * 的 `CLIENT_SLOT_API`）为准：浮层 `shell.overlay` 原文 "a badge, a toast stack or a status pill all belong here"；
 * 面板行 `sidebar.panellist` 由宿主侧栏出按钮、清单 id 寻址同名 `main` 面板（同字 key、成对注册）；
 * 维护与可调项均住回收站主面板的平级档位，不再占用插件详情页 `plugins.bundle.config` 槽位。
 * 硬约束：inject 只写宿主必给的 `slots`，可选服务走 `ctx.get`（写错代价是进程死）；探测不过则不注册。
 * 宿主 ctx 用本地窄镜像：只声明用到的成员 + 一次强转，不装宿主类型包、不做 declare module 增强。
 */
import type { ComponentProps, ComponentType } from 'react'
import { BatchBar, BatchPickButton, BatchPickCheckbox } from './features/batch/index.js'
import {
  installSessionMenus,
  connectNativeDelete,
  NEVER_SESSIONS,
  useSessionLive,
  installArchiveHostWatch,
  withErrorBoundary,
  type UseSessions,
} from './features/host/index.js'
import { type ClientContextLike, type DeletePreference, type SlotRegistration } from './lib/context.js'
import { createTranslate, type Translate } from './lib/copy.js'
import { installFailureTranslator } from './lib/failure.js'
import { DeleteActionHost, UndoToast } from './features/write/index.js'
import { bindMainView } from './state/main-view.js'
import { PANEL_ID, PLUGIN_ID, PLUGIN_KEY_PREFIX } from './lib/plugin.js'
import { createHttpRemote, probeCapabilities, probeChannel, type SessionDeleteRemote } from './api/remote.js'
import { PurgeToolview, TrashPanelIcon, TrashPanel } from './features/trash/index.js'
import { installClientScene, type ConfigForms, type ClientScene } from './scene.js'
import { installPointerModality, installStyles } from './ui/styles.js'
import { AGENT_TOOL_NAMES } from '../shared/wire.js'

export const name = '@xrn1997/dsh-session-delete/client'

/** 只列**宿主公开面保证存在**的成员（`slots` 是冻结平台模块表里的静态键）。取数通道、`locale`、
 *  `contextMenus` 都不在这里：它们走 `ctx.get` 可选读，写进 `inject` 等于这一代缺它就不激活
 *  ⇒ 宿主进程死。contextMenus 迟到时用 ctx.inject 等待。 */
export const inject = ['slots']

/** 会话行首 16px 格（无状态点时归第三方装饰）；批量移入回收站的主勾选框落这里，多选模式内可见。 */
const LEADING_SLOT = 'sidebar.session.row.leading'
/** 会话行尾的悬停按钮排（宿主自己的归档(100)/置顶(200) 也在这排）；状态点/归档行的兜底勾选落这里。 */
const ROW_ACTION_SLOT = 'sidebar.workspaces.session.row.action'
const OVERLAY_SLOT = 'shell.overlay'
const PANEL_SLOT = 'sidebar.panellist'
const MAIN_SLOT = 'main'
/** 会话内工具回执：keyed 槽位，key 就是 wire 工具名（只接管 `dsd_purge`）。 */
const TOOL_CALL_SLOT = 'tool.call.toolview'

/* ── 勾选框座位的适配：槽位投影 → 组件 props ─── */
/** 多选模式行首勾选框的宿主：槽位只投 `sessionId`，标题从 root hook 的 `byId[id].title` 读。 */
function PickLeadingRow({ sessionId, useSessions, t }: { sessionId: string; useSessions?: UseSessions; t: Translate }) {
  const select = typeof useSessions === 'function' ? useSessions : NEVER_SESSIONS
  // 与宿主 `sessionTitle()` 同一口径（trim 后空串兜底），免得勾选清单与撤销提示的标题不一样。
  const title = select((state) => state?.byId?.[sessionId]?.title?.trim() ?? '')
  const live = useSessionLive(useSessions, sessionId)
  return <BatchPickCheckbox sessionId={sessionId} title={title} live={live} t={t} />
}

/** 行尾兜底勾选开关的宿主：投影与菜单行同款（`sessionId` / `displayTitle`），`live` 自己从 root hook 读。 */
function PickRow({
  sessionId,
  displayTitle,
  useSessions,
  t,
}: {
  sessionId: string
  displayTitle: string
  useSessions?: UseSessions
  t: Translate
}) {
  const live = useSessionLive(useSessions, sessionId)
  return <BatchPickButton sessionId={sessionId} title={displayTitle} live={live} t={t} />
}

/** 每种注入面允许的组件 Props：组件放错组会在编译期报错；宿主额外派发的字段只窄镜像、不拥有。 */
type TComponent =
  | ComponentType<ComponentProps<typeof PickLeadingRow>>
  | ComponentType<ComponentProps<typeof PickRow>>
  | ComponentType<ComponentProps<typeof PurgeToolview>>
type DepsComponent = ComponentType<ComponentProps<typeof DeleteActionHost>>
type DepsTComponent =
  | ComponentType<ComponentProps<typeof UndoToast>>
  | ComponentType<ComponentProps<typeof BatchBar>>
  | ComponentType<ComponentProps<typeof TrashPanel>>
  | ComponentType<ComponentProps<typeof TrashPanelIcon>>

interface SlotContributionBase {
  readonly slot: string
  /** 注册元数据；`inject` 由循环按 payload 现造，表里不写。 */
  readonly spec: Omit<SlotRegistration, 'inject'>
}

/** 这几行只吃这几种注入面；多一种就加一格，不在注册循环里现拼。 */
type SlotContribution =
  | (SlotContributionBase & { readonly payload: 't'; readonly component: TComponent })
  | (SlotContributionBase & { readonly payload: 'deps'; readonly component: DepsComponent })
  | (SlotContributionBase & { readonly payload: 'deps+t'; readonly component: DepsTComponent })

/** 表本身就是注册顺序（测试里的 `injected` 数组也按它）。 */
function contributions(t: Translate): readonly SlotContribution[] {
  return [
    {
      slot: LEADING_SLOT,
      spec: { name: LEADING_SLOT, id: `${PLUGIN_ID}.batch-pick-leading`, order: 300 },
      payload: 't',
      component: PickLeadingRow,
    },
    {
      slot: ROW_ACTION_SLOT,
      spec: { name: ROW_ACTION_SLOT, id: `${PLUGIN_ID}.batch-pick`, order: 300 },
      payload: 't',
      component: PickRow,
    },
    // 撤销提示的常驻宿主
    {
      slot: OVERLAY_SLOT,
      spec: { name: OVERLAY_SLOT, id: `${PLUGIN_ID}.undo-toast` },
      payload: 'deps+t',
      component: UndoToast,
    },
    // 菜单动作脱离菜单子树的生命周期；宿主不画界面，只执行移入回收站并发布结果。
    {
      slot: OVERLAY_SLOT,
      spec: { name: OVERLAY_SLOT, id: `${PLUGIN_ID}.delete-action` },
      payload: 'deps',
      component: DeleteActionHost,
    },
    {
      slot: OVERLAY_SLOT,
      spec: { name: OVERLAY_SLOT, id: `${PLUGIN_ID}.batch-bar` },
      payload: 'deps+t',
      component: BatchBar,
    },
    // 面板行：名字给宿主（`.panelTitle` 与折叠 tooltip），我们出 glyph + 拖放投放目标（`trash-entry.tsx`）；
    // 名字走 thunk（宿主每次重读时求值、语言变化时重读）。
    {
      slot: PANEL_SLOT,
      spec: { name: PANEL_SLOT, id: PANEL_ID, order: 900, label: () => t('trash.title') },
      payload: 'deps+t',
      component: TrashPanelIcon,
    },
    // 中央面板：同字 key；清单本体（自带页面骨架与滚动）。
    { slot: MAIN_SLOT, spec: { name: MAIN_SLOT, key: PANEL_ID }, payload: 'deps+t', component: TrashPanel },
    // 会话内彻底删除回执：只接管 dsd_purge 的 keyed 工具视图，其余工具仍走宿主原生行。
    {
      slot: TOOL_CALL_SLOT,
      spec: { name: TOOL_CALL_SLOT, key: AGENT_TOOL_NAMES.purge },
      payload: 't',
      component: PurgeToolview,
    },
  ]
}

interface Shortcuts {
  register(command: {
    id: string
    label(): string
    aliases: string[]
    defaults: Record<string, never>
    regions: string[]
    modals: string[]
    resolve(context: { region: string; modal: string | null }): { status: 'pass' } | { status: 'handled'; run(): void }
  }): () => void
  catalog: {
    getSnapshot(): readonly {
      id: string
      keys: readonly string[]
      aria: string | undefined
      conflicts: readonly string[]
      issue: unknown
    }[]
    subscribe(listener: () => void): () => void
  }
}

/** 宿主桌面端已用 Mod+K 搜索会话。这里只注册命令，面板挂载时提供目标。
 *  注册服务缺席时保留手动入口。监听 window 会绕过宿主改绑，还可能拦截 Web 端的组合键。 */
function installSearchShortcut(client: ClientContextLike, scene: ClientScene, t: Translate): void {
  const id = PLUGIN_KEY_PREFIX + '.focusSearch'
  const install = (ctx: ClientContextLike, service: Partial<Shortcuts>): void => {
    ctx.effect?.(() => {
      const { catalog } = service
      if (typeof service.register !== 'function' || !catalog) return () => {}
      const unregister = service.register({
        id,
        label: () => t('search.focus'),
        aliases: ['trash search', 'archive search'],
        defaults: {},
        regions: ['page', 'editable'],
        modals: [],
        resolve({ region, modal }) {
          if (modal !== null || region === 'terminal') return { status: 'pass' }
          const run = scene.searchTarget.get()?.()
          return run ? { status: 'handled', run } : { status: 'pass' }
        },
      })
      const sync = () => {
        const row = catalog.getSnapshot().find((entry) => entry.id === id)
        scene.searchBinding.set(row && row.keys.length && row.issue === null && !row.conflicts.length ? row : null)
      }
      try {
        sync()
        const unsubscribe = catalog.subscribe(sync)
        return () => {
          unsubscribe()
          unregister()
          scene.searchBinding.reset()
        }
      } catch (error) {
        unregister()
        scene.searchBinding.reset()
        throw error
      }
    }, 'session-delete: search shortcut')
  }
  function connect(ctx: ClientContextLike, wait: boolean): void {
    try {
      const service = ctx.get?.('shortcuts') as Partial<Shortcuts> | undefined
      if (service) install(ctx, service)
      else if (wait) ctx.inject?.(['shortcuts'], (child) => connect(child, false))
    } catch (error) {
      console.warn('[dsh-session-delete] 检索快捷键不可用', error)
    }
  }
  connect(client, true)
}

/** 一个循环登记整张表；payload 的两种形状在这里收口，调用点不再各写一段 inject。 */
function registerContributions(
  client: ClientContextLike,
  deps: SessionDeleteRemote,
  t: Translate,
  scene: ClientScene,
): void {
  for (const row of contributions(t)) {
    const inject =
      row.payload === 'deps+t' ? () => ({ deps, t }) : row.payload === 'deps' ? () => ({ deps }) : () => ({ t })
    // 每条贡献各自一颗错误边界：一条渲染崩了只收起它自己那一块（宿主那一格不许被连坐成空白）。
    // Props 形状由宿主按座位派发、彼此不同，边界这一层只关心"包住它"，所以擦成 `never` 面再包；
    // 场景实例随贡献进子树：宿主各槽位是独立 React 树，跨槽位共享靠同一个实例（不是树）。
    const guard = withErrorBoundary(row.component as ComponentType<never>, t('common.renderFailed'), scene)
    client.slots.inject(row.slot, () => client.slots.register({ ...row.spec, inject }, guard))
  }
}

/** Cordis 在进入 UNLOADING 时中止本次 signal，重启会复用 fiber，须在探测前取出信号。
 *  受限上下文可能不开放 fiber，旧宿主可能没有 signal，这时由 effect 清理中止探测。 */
function activationSignal(client: ClientContextLike): AbortSignal {
  const signal = 'fiber' in client ? client.fiber.signal : undefined
  if (signal) return signal
  const controller = new AbortController()
  if (typeof client.effect === 'function') client.effect(() => () => controller.abort(), 'session-delete: activation')
  return controller.signal
}

/**
 * **探测 → 注册**：探测不过（打不通 / 非信封 / 401·403 / 失败信封）⇒ **早返回**，一个槽位贡献都不注册——
 * 半吊子 UI 比没有 UI 更糟（`ARCHITECTURE.md` §3）。探测过才注册；支持面是 web UI 与桌面端（ADR-0033）。
 * 面板行与 `main` 是**一对座位**、成不了原子事务：漏一半的代价是宿主那句响亮的抛错，不是静默降级。
 */
async function activate(client: ClientContextLike, config?: DeletePreference): Promise<void> {
  const signal = activationSignal(client)
  // 等待期间随时可能卸载，即使请求已完成也要在写入现场前重读信号。
  const stopped = () => signal.aborted
  if (stopped()) return
  // 跨槽位现场收在一份场景里：注册面装入进程（已装入则沿用：HMR 不丢现场；未装才现造），再由各贡献的
  // Provider 带给组件（宿主槽位之间没有共同父级，共享靠实例本身）。
  const scene = installClientScene()
  const deps = createHttpRemote()
  if (!(await probeChannel(deps, { signal })) || stopped()) return
  // 可选能力探测（不阻塞注册的成败）：`warm:false` 隐藏补暖入口，`purgeSelection:true` 才显示「导入清单」。
  const probeTicket = scene.capabilities.issueProbe()
  const caps = await probeCapabilities(deps, { signal })
  if (stopped()) return
  if (probeTicket.current && caps) scene.capabilities.applyProbe(caps)
  // 通道探测通过且尚未卸载后才绑定宿主视图与面板导航服务，避免探测失败或早卸载残留订阅。
  bindMainView(client)
  scene.panelNav.bind(client)
  // 样式与指针模态归这次激活的 effect：条目卸载 / HMR 换代时由清理函数摘掉；探测不过时不装（没有 UI 要它，也不留全局监听）。
  if (typeof client.effect === 'function') {
    client.effect(() => installStyles(), 'session-delete: styles')
    try {
      client.effect(() => installPointerModality(), 'session-delete: pointer modality')
    } catch {
      // 监听器是优化，不是入口的前置条件。
    }
  } else {
    installStyles()
  }
  // 文案：宿主 locale 服务在就注册字典并绑命名空间，不在就降级到内置 zh（见 `copy.ts` 头注）。
  const t = createTranslate(client)
  // 失败文案与界面文案用同一个 `t`：错误句也要跟着宿主语言走（见 `lib/failure.ts` 头注）；归激活 effect，卸载还原。
  if (typeof client.effect === 'function') {
    client.effect(() => installFailureTranslator(t), 'session-delete: failure translator')
  } else {
    installFailureTranslator(t)
  }

  const native = connectNativeDelete(
    client,
    scene,
    t,
    config?.takeOverDelete,
    (spec, component) => client.slots.register(spec, component) as () => void,
  )
  installSessionMenus(client, t, native)
  // 归档旁路观察：可选服务 `workspaces`（窄镜像、缺席安静降级）——归档档实时反映宿主侧变化，不轮询。
  // `effect` 与 activation 守卫同一判据：老宿主没有这一格时不许把注册后面的一整串打掉。
  if (typeof client.effect === 'function') {
    client.effect(() => installArchiveHostWatch(client), 'session-delete: archive host watch')
  }
  registerContributions(client, deps, t, scene)
  // 仅交接服务。进入可调项或权限页时才取表单，缺席时保留文件配置指引。
  scene.settings.reset()
  client.inject?.(['configForms'], (child) => {
    const forms = child.get?.('configForms') as ConfigForms | undefined
    if (typeof forms?.get !== 'function' || typeof forms.describe !== 'function') return
    scene.settings.set(forms)
    child.effect?.(
      () => () => scene.settings.update((current) => (current === forms ? null : current)),
      'session-delete: settings',
    )
  })
  installSearchShortcut(client, scene, t)
}

/** 入口：**同步返回、绝不抛**。注册挂在探测的续拍上：前端启动自检只看 entry 声明的 `inject` 服务齐不齐，
 *  且槽位注册是注册表的一次 mutation、渲染层按微任务批量订阅，晚一拍注册照常上屏。 */
export function apply(ctx: unknown, config?: DeletePreference): void {
  const client = ctx as ClientContextLike
  void activate(client, config).catch((error: unknown) => {
    console.warn('[dsh-session-delete] 入口未注册（取数通道不可用）:', error)
  })
}
