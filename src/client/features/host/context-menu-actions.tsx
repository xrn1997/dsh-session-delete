/**
 * 会话菜单的**注册例外**（ADR-0109）：本文件是唯一从组合根之外注册贡献的地方，`installSessionMenus`
 * 只由 `src/client/index.tsx` 的 `apply` 调一次。
 *
 * 贡献两样东西：`contextMenus` 的数据动作，以及两枚 `contextMenu.icon` 图标的 key。
 * 旧宿主 order 700；有原生删除时排在归档(600)前，避免两个动作同序。多选始终保留。
 * 图标 key 带插件专属前缀（I6）。数据动作没有 `disabledReason`（宿主 `MenuActionView` 没透传），
 * 所以「会话在跑」用 label 改文案 + `disabled` 表达。
 *
 * 服务取法同其余可选服务：`ctx.get` 读、读失败按缺席处理（一次 `console.warn`）；只有**缺席**才挂
 * `ctx.inject` 等一次迟到——服务在场但形状不符告警一次就收手，免得同一份畸形服务被再读一遍。
 * 跳过菜单不影响其余槽位。
 */
import { useSyncExternalStore, type ComponentType } from 'react'
import { enterSelection, exitSelection, isSelecting } from '../../state/batch-selection-store.js'
import { pickableRowOf } from '../../state/host-rows.js'
import type { ClientContextLike } from '../../lib/context.js'
import { requestDelete } from '../../state/delete-action.js'
import { PLUGIN_KEY_PREFIX } from '../../lib/plugin.js'
import type { Translate } from '../../lib/copy.js'
import { runningOf, type SessionsStateLike } from './session-live.js'
import { withErrorBoundary } from './guard.js'
import type { NativeDeleteMenu } from './native-delete.js'
import {
  IconCheckOutlineRegular,
  type IconProps,
  IconRecoverableTrash,
  IconTrashOutlineRegular,
} from '../../ui/icons.js'

interface MenuTarget {
  readonly sessionId: string
  readonly displayTitle: string
}

export interface MenuActionLike {
  id: string
  label: string
  disabled?: boolean
  icon?: { key: string }
  danger?: boolean
  separatorBefore?: boolean
  afterContent?: boolean
  run: () => void | Promise<void>
}

export interface ObservableSnapshotLike<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

export interface SessionsServiceLike {
  list?: ObservableSnapshotLike<SessionsStateLike>
}

export interface MenuContributionLike {
  id: string
  target: 'session'
  order: number
  observe?: (target: MenuTarget) => readonly ObservableSnapshotLike<unknown>[]
  resolve: (target: MenuTarget) => readonly MenuActionLike[]
}

export interface ContextMenusLike {
  register(contribution: MenuContributionLike): () => void
}

export const ICON_BATCH = `${PLUGIN_KEY_PREFIX}.batch-select`
export const ICON_DELETE = `${PLUGIN_KEY_PREFIX}.delete`

const CONTRIBUTION_ID = `${PLUGIN_KEY_PREFIX}.session-menu`

function deleteLabel(t: Translate, live: boolean): string {
  return live ? t('menu.deleteLive') : t('menu.delete')
}

/** 会话是否在跑；服务缺席或读数抛错都按「不知道」处理（Node 半仍会拒绝活体会话的移入回收站）。 */
function liveOf(sessionList: ObservableSnapshotLike<SessionsStateLike> | undefined, sessionId: string): boolean {
  try {
    return runningOf(sessionList?.getSnapshot(), sessionId)
  } catch {
    return false
  }
}

/** 只有宿主真的会显示「删除」且确认框已接管，才收起独立移入。 */
export function createSessionMenuContribution(
  t: Translate,
  sessionList?: ObservableSnapshotLike<SessionsStateLike>,
  native?: NativeDeleteMenu,
): MenuContributionLike {
  /** 解析器跑在宿主菜单渲染路径上：抛出去会把整张菜单打空——吞成「这两行这次不出现」，原文留给 console。 */
  const resolve = (target: MenuTarget): readonly MenuActionLike[] => {
    try {
      const batch: MenuActionLike = {
        id: 'batch-select',
        label: isSelecting() ? t('list.select.exit') : t('list.select.enter'),
        icon: { key: ICON_BATCH },
        separatorBefore: true,
        afterContent: true,
        run: () => {
          if (isSelecting()) return exitSelection()
          // 菜单展开后运行态可能变化，宿主的可选 sessions 服务也可能缺席。
          const { sessionId, displayTitle } = target
          const canPick = pickableRowOf(sessionId) !== undefined && !liveOf(sessionList, sessionId)
          enterSelection(canPick ? { sessionId, title: displayTitle } : undefined)
        },
      }
      const mode = native?.mode.getSnapshot()
      if (mode) {
        try {
          if (native?.access(target.sessionId)?.getSnapshot() === true) return [batch]
        } catch {
          // 无法确认宿主入口可用，保留两个独立动作。
        }
      }
      const live = liveOf(sessionList, target.sessionId)
      return [
        batch,
        {
          id: 'delete',
          label: deleteLabel(t, live),
          disabled: live,
          icon: { key: ICON_DELETE },
          danger: mode === undefined,
          afterContent: true,
          run: () => {
            requestDelete({ sessionId: target.sessionId, title: target.displayTitle })
          },
        },
      ]
    } catch (error) {
      console.error('[dsh-session-delete] 会话菜单动作解析失败，本次不提供这两行：', error)
      return []
    }
  }

  return {
    id: CONTRIBUTION_ID,
    target: 'session',
    order: native?.mode.getSnapshot() === undefined ? 700 : 550,
    ...(sessionList || native
      ? {
          observe: (target: MenuTarget) => {
            const sources: ObservableSnapshotLike<unknown>[] = []
            if (sessionList) sources.push(sessionList)
            if (native) {
              sources.push(native.mode)
              const access = native.mode.getSnapshot() !== undefined ? native.access(target.sessionId) : undefined
              if (access) sources.push(access)
            }
            return sources
          },
        }
      : {}),
    resolve,
  }
}

export function installSessionMenus(client: ClientContextLike, t: Translate, native?: NativeDeleteMenu): void {
  /** `absent`：服务缺席，调用方还要等它迟到；`registered` / `unusable` 都已落定，不再等。 */
  const registerData = (target: ClientContextLike): 'registered' | 'absent' | 'unusable' => {
    /**
     * 可选服务的读面：`ctx.get` 在动态包沙箱 / 换代宿主上可能对未放行的成员抛错
     * （`copy.ts` 的 `detectLocaleService` 与 `main-view.ts` 的 `uiWorkspaceOf` 同一条判据）。
     * 这里跑在**任何槽位注册之前**，读失败若往上抛，整个客户端条目会零注册——一个可选服务
     * 读不到只该跳过菜单，不该把其余座位一起拖没。
     */
    const readOptional = (name: 'contextMenus' | 'sessions'): unknown => {
      try {
        return target.get?.(name)
      } catch (error) {
        console.warn(`[dsh-session-delete] 读取可选服务 ${name} 失败，按缺席处理：`, error)
        return undefined
      }
    }
    const menus = readOptional('contextMenus') as ContextMenusLike | null | undefined
    // 缺席是正常形态（迟到会经 `ctx.inject` 回来）；只有「服务在场但形状不对」才值得出声——此时没有回退面了。
    if (menus === null || menus === undefined) return 'absent'
    if (typeof menus.register !== 'function') {
      console.warn('[dsh-session-delete] contextMenus 形状不符（缺 register），跳过会话菜单：', menus)
      return 'unusable'
    }
    const sessions = readOptional('sessions') as SessionsServiceLike | null | undefined
    let unregister: (() => void) | undefined
    try {
      if (typeof target.effect === 'function') {
        target.effect(() => {
          const contribution = () => createSessionMenuContribution(t, sessions?.list, native)
          let current = contribution()
          unregister = menus.register(current)
          // 宿主在 register 时拷贝 order。工作区能力可能稍后才到，单靠 resolve 无法重排。
          const off = native?.mode.subscribe(() => {
            const next = contribution()
            if (current.order === next.order) return
            const previous = unregister
            unregister = undefined
            try {
              previous?.()
              unregister = menus.register(next)
              current = next
            } catch (error) {
              console.warn('[dsh-session-delete] 更新会话菜单顺序失败：', error)
            }
          })
          return () => {
            off?.()
            unregister?.()
          }
        }, 'session-delete: context menu actions')
      } else {
        menus.register(createSessionMenuContribution(t, sessions?.list, native))
        console.warn('[dsh-session-delete] 宿主没有 ctx.effect：菜单贡献已注册，但无法随插件卸载撤销')
      }
    } catch (error) {
      if (typeof unregister === 'function') {
        try {
          unregister()
        } catch {
          /* 清理失败不覆盖原异常 */
        }
      }
      console.warn('[dsh-session-delete] context menu 注册失败：', error)
      return 'unusable'
    }
    try {
      target.slots.inject('contextMenu.icon', () =>
        target.slots.register(
          { name: 'contextMenu.icon', key: ICON_BATCH },
          withErrorBoundary(IconCheckOutlineRegular as ComponentType<never>, t('common.renderFailed')),
        ),
      )
      const subscribeMode = (notify: () => void) => native?.mode.subscribe(notify) ?? (() => {})
      const getMode = () => native?.mode.getSnapshot()
      const MoveIcon = (props: IconProps) =>
        useSyncExternalStore(subscribeMode, getMode) === undefined ? (
          <IconTrashOutlineRegular {...props} />
        ) : (
          <IconRecoverableTrash {...props} />
        )
      target.slots.inject('contextMenu.icon', () =>
        target.slots.register(
          { name: 'contextMenu.icon', key: ICON_DELETE },
          withErrorBoundary(MoveIcon, t('common.renderFailed')),
        ),
      )
    } catch (error) {
      console.warn('[dsh-session-delete] context menu 图标注册失败：', error)
    }
    return 'registered'
  }

  if (registerData(client) !== 'absent') return
  try {
    // 先问 `in`：读成员本身也可能抛——动态包沙箱的 ctx 是只放行白名单动词的 Proxy（`has` 老实回 false）；直接调用保持 `this`。
    if ('inject' in client) {
      client.inject(['contextMenus'], (child) => {
        registerData(child)
      })
    }
  } catch (error) {
    console.warn('[dsh-session-delete] 等待 contextMenus 就绪失败：', error)
  }
}
