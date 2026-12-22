/**
 * 宿主 `layout` 服务的窄桥：只做「切中央面板」这一件事，供会话内工具回执的直达入口使用。
 * 服务缺席、迟到或形状不符时安静退回（按钮按就绪态隐藏）；宿主 `selectPanel` 对未注册 key 抛错，
 * 这里吞掉并回 `false`，不把宿主异常带进渲染树。
 */
import type { ClientContextLike } from '../lib/context.js'
import { createStore, type ClientStore } from './value-store.js'

interface LayoutServiceLike {
  readonly selectPanel?: (panelId: string | null) => void
}

export interface PanelNavScene {
  /** 宿主 `layout.selectPanel` 可用：工具回执据此显示直达入口。 */
  readonly ready: ClientStore<boolean>
  useReady(): boolean
  /** 激活时绑定一次；`ctx.get` 立即命中或经 `ctx.inject` 等迟到服务。 */
  bind(ctx: ClientContextLike): void
  /** 切到指定中央面板 key；服务缺席、形状不符或宿主抛错都安静回 `false`。 */
  selectPanel(panelId: string): boolean
  reset(): void
}

function layoutOf(ctx: ClientContextLike | undefined): LayoutServiceLike | undefined {
  try {
    const service = ctx?.get?.('layout') as LayoutServiceLike | null | undefined
    return service !== null && service !== undefined && typeof service.selectPanel === 'function' ? service : undefined
  } catch {
    return undefined
  }
}

export function createPanelNavScene(): PanelNavScene {
  let client: ClientContextLike | undefined
  let layout: LayoutServiceLike | undefined
  const ready = createStore(false)
  const setLayout = (service: LayoutServiceLike | undefined): void => {
    layout = service
    ready.set(service !== undefined)
  }
  const scene: PanelNavScene = {
    ready,
    useReady: () => ready.use(),
    bind(ctx) {
      client = ctx
      const immediate = layoutOf(ctx)
      setLayout(immediate)
      try {
        ctx.inject?.(['layout'], (child) => {
          if (client !== ctx) return
          const found = layoutOf(child)
          if (found === undefined) return
          setLayout(found)
          // layout 服务自身卸载 / 换代（如 ui-layout HMR）时随子作用域撤回：只清自己这一份，不误清新实例。
          child.effect?.(
            () => () => {
              if (layout === found) setLayout(undefined)
            },
            'session-delete: panel nav layout',
          )
        })
      } catch {
        // 迟到等待本身失败：按服务缺席处理，不影响其余槽位注册。
      }
      if (typeof ctx.effect === 'function') {
        ctx.effect(
          () => () => {
            if (client !== ctx) return
            client = undefined
            setLayout(undefined)
          },
          'session-delete: panel nav',
        )
      }
    },
    selectPanel(panelId) {
      const service = layout ?? layoutOf(client)
      if (service === undefined) {
        ready.set(false)
        return false
      }
      try {
        service.selectPanel?.(panelId)
        return true
      } catch {
        // 宿主未注册面板或布局换代：退回无直达入口态，保留复制清单码与手动导入提示。
        ready.set(false)
        return false
      }
    },
    reset() {
      client = undefined
      layout = undefined
      ready.reset()
    },
  }
  return scene
}
