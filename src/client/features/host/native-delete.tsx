/** DSH 的 session.delete 是菜单数据动作，不能覆盖。只替换官方确认框，沿用它捕获的会话身份。
 * 原条目的 inject 是版本相关的实现细节。无法识别、已有其他覆盖或缺少实时配置时，保留独立入口。
 */
import { type ComponentType, useSyncExternalStore } from 'react'
import type { ClientContextLike, DeletePreference, SlotRegistration } from '../../lib/context.js'
import type { Translate } from '../../lib/copy.js'
import type { ClientScene } from '../../scene.js'
import { ConfirmDialog } from '../../ui/confirm-dialog.js'
import type { ObservableSnapshotLike, SessionsServiceLike } from './context-menu-actions.js'
import { withErrorBoundary } from './guard.js'
import { useSessionLive, type UseSessions } from './session-live.js'

const OVERLAY = 'shell.overlay'
const DIALOG = 'workspace.session-delete'
const OWNER = '@deepseek-ai/dsh-client-ui-workspace'

export interface NativeDeleteMenu {
  mode: ObservableSnapshotLike<boolean | undefined>
  access(id: string): ObservableSnapshotLike<boolean> | undefined
}

interface Pending {
  sessionId: string
  title: string
  sideConversation?: boolean
}
interface Confirmation {
  hooks: { deleteRequest: ObservableSnapshotLike<Pending | null> }
  settleSessionDelete: () => void
  deleteSession(id: string): void
}
type DialogProps = { useSessions?: UseSessions }
type Register = (options: SlotRegistration, component: ComponentType<DialogProps>) => () => void
type Entry = ReturnType<NonNullable<ClientContextLike['slots']['entries']>>[number]

function confirmation(entry: Entry) {
  const face = entry.inject?.() as Partial<Confirmation> | undefined
  const pending = face?.hooks?.deleteRequest
  if (
    typeof pending?.getSnapshot !== 'function' ||
    typeof pending.subscribe !== 'function' ||
    typeof face?.settleSessionDelete !== 'function' ||
    typeof face.deleteSession !== 'function'
  )
    return
  return { face, pending, settle: face.settleSessionDelete.bind(face) }
}

/** 另一窗口移走会话后，原确认已经过期。DSH 会把永久删除返回的 not-found
 * 也记成永久离场，导致同 ID 恢复后仍不可见。关闭接管时也应作废旧请求。
 * 只观察打开确认时确实在场的目标，不把缺省快照或其他行的变化当作移除。 */
function rowsOf(list: NonNullable<SessionsServiceLike['list']>) {
  try {
    return (list.getSnapshot() as { byId?: Record<string, unknown> } | null | undefined)?.byId
  } catch {
    return undefined
  }
}

function unsubscribe(off: (() => void) | undefined) {
  try {
    off?.()
  } catch {
    // 服务热卸载期间退订可能失败，仍须取消确认并释放槽位。
  }
}

function watchRemoval(ctx: ClientContextLike, { pending, settle }: NonNullable<ReturnType<typeof confirmation>>) {
  let list: SessionsServiceLike['list'] | undefined
  try {
    list = (ctx.get?.('sessions') as SessionsServiceLike | undefined)?.list
  } catch {
    return
  }
  if (typeof list?.getSnapshot !== 'function' || typeof list.subscribe !== 'function') return
  let off: (() => void) | undefined
  let active = true
  const track = () => {
    if (!active) return
    unsubscribe(off)
    off = undefined
    try {
      const request = pending.getSnapshot()
      if (!request || !rowsOf(list)?.[request.sessionId]) return
      off = list.subscribe(() => {
        if (!active) return
        try {
          const rows = rowsOf(list)
          if (rows && !rows[request.sessionId] && pending.getSnapshot() === request) settle()
        } catch (error) {
          console.warn('[dsh-session-delete] 跨窗口确认状态同步失败：', error)
        }
      })
    } catch {
      // 可选的会话列表暂不可用，不能打断宿主对其他订阅者的通知。
    }
  }
  const offPending = pending.subscribe(track)
  track()
  return () => {
    active = false
    unsubscribe(offPending)
    unsubscribe(off)
  }
}

function mount(
  entry: Entry,
  source: NonNullable<ReturnType<typeof confirmation>>,
  scene: ClientScene,
  t: Translate,
  register: Register,
) {
  const { face, pending, settle } = source
  const Original = entry.component as ComponentType<DialogProps>
  let active = true
  const subscribe = (notify: () => void) => pending.subscribe(notify)
  const read = () => pending.getSnapshot()
  function TrashConfirmation(props: DialogProps) {
    const request = useSyncExternalStore(subscribe, read)
    const running = useSessionLive(props.useSessions, request?.sessionId ?? '')
    if (!request) return null
    // 侧边对话单独删除有独立语义。原组件仍使用原条目的语言和注入面。
    if (request.sideConversation !== false || !request.sessionId) return <Original {...props} />
    const title = request.title || t('common.untitled')
    const consume = (move: boolean) => {
      if (!active || read() !== request) return
      settle()
      if (move && !running) scene.deleteAction.request({ sessionId: request.sessionId, title })
    }
    return (
      <ConfirmDialog
        title={t('menu.trashTitle')}
        closeLabel={t('common.close')}
        cancelLabel={t('common.cancel')}
        confirmLabel={t(running ? 'menu.deleteLive' : 'menu.delete')}
        busy={false}
        confirmDisabled={running}
        onCancel={() => consume(false)}
        onConfirm={() => consume(true)}
      >
        {t('menu.trashHint', { title })}
      </ConfirmDialog>
    )
  }
  const component = withErrorBoundary(TrashConfirmation, t('common.renderFailed'), scene)
  const release = register(
    { name: OVERLAY, id: DIALOG, priority: -1, locale: 'workspace', inject: () => face },
    component,
  )
  return {
    component,
    dispose() {
      active = false
      try {
        if (read()) settle()
      } catch (error) {
        console.warn('[dsh-session-delete] 取消待确认的删除失败：', error)
      } finally {
        release()
      }
    },
  }
}

export function connectNativeDelete(
  client: ClientContextLike,
  scene: ClientScene,
  t: Translate,
  flag: DeletePreference['takeOverDelete'],
  register: Register,
): NativeDeleteMenu | undefined {
  const slots = client.slots
  const mode = scene.capabilities.nativeDelete
  mode.reset()
  if (
    !client.effect ||
    !slots.entries ||
    !slots.subscribe ||
    typeof flag?.get !== 'function' ||
    typeof flag.subscribe !== 'function'
  )
    return
  type Access = { source(kind: string, id: string, action: string): ObservableSnapshotLike<boolean> }
  let access: Access | undefined
  const connect = (ctx: ClientContextLike) => {
    const workspace = ctx.get?.('workspaces') as
      | { list?: ObservableSnapshotLike<{ capabilities?: { sessionDelete?: boolean } }> }
      | undefined
    const list = workspace?.list
    const remote = ctx.get?.('remoteAccess') as Access | undefined
    if (
      typeof list?.subscribe !== 'function' ||
      typeof list.getSnapshot !== 'function' ||
      typeof remote?.source !== 'function'
    )
      return
    ctx.effect?.(() => {
      access = remote
      let current: Entry | undefined
      let mounted: ReturnType<typeof mount> | undefined
      let unwatch: (() => void) | undefined
      let lastSource: NonNullable<ReturnType<typeof confirmation>> | undefined
      let disposed = false
      let depth = 0
      const isDisposed = () => disposed
      const stop = (replacing = false) => {
        unwatch?.()
        unwatch = undefined
        const previous = mounted
        mounted = undefined
        current = undefined
        if (!replacing) mode.reset()
        const source = replacing ? undefined : lastSource
        if (!replacing) lastSource = undefined
        try {
          previous?.dispose()
        } catch (error) {
          console.warn('[dsh-session-delete] 卸载接管确认框失败：', error)
        }
        if (source) {
          try {
            if (source.pending.getSnapshot()) source.settle()
          } catch (error) {
            console.warn('[dsh-session-delete] 取消待确认的删除失败：', error)
          }
        }
      }
      const syncOnce = () => {
        try {
          // entries 按 priority 升序。跳过自己后，只有原厂条目胜出时才接管。
          const owner =
            list.getSnapshot().capabilities?.sessionDelete &&
            slots.entries?.(OVERLAY).find((e) => e.options.id === DIALOG && e.component !== mounted?.component)
          const enabled = flag.get() !== false
          if (
            !owner ||
            owner.module !== OWNER ||
            (owner.options.priority ?? 0) !== 0 ||
            owner.locale !== 'workspace' ||
            typeof owner.component !== 'function'
          ) {
            stop()
            return
          }
          if (current?.component === owner.component && current.inject === owner.inject && mode.get() === enabled)
            return
          const source = confirmation(owner)
          const changing = current !== undefined
          stop(source !== undefined)
          if (!source) return
          lastSource = source
          if ((changing || enabled) && source.pending.getSnapshot()) source.settle()
          unwatch = watchRemoval(ctx, source)
          if (enabled) mounted = mount(owner, source, scene, t, register)
          current = owner
          mode.set(enabled)
        } catch {
          stop()
        }
      }
      // register / release 可能同步触发 slots.subscribe；串行化重入，避免在 mounted 赋值前误判自身条目或重复挂载。
      const sync = () => {
        if (isDisposed()) return
        if (depth > 0) {
          depth = 2
          return
        }
        depth = 1
        try {
          do {
            syncOnce()
          } while (--depth > 0 && !isDisposed())
        } finally {
          depth = 0
        }
      }
      const off = slots.subscribe?.(OVERLAY, sync)
      const offFlag = flag.subscribe(sync)
      const offList = list.subscribe(sync)
      sync()
      // 工作区可先于会话列表就绪。迟到时也观察已经打开的请求，不重挂确认框。
      if (!unwatch) {
        try {
          ctx.inject?.(['sessions'], (child) => {
            if (!disposed && lastSource && !unwatch) unwatch = watchRemoval(child, lastSource)
          })
        } catch {
          // 可选服务缺席不影响当前接管。
        }
      }
      return () => {
        disposed = true
        unsubscribe(off)
        unsubscribe(offFlag)
        unsubscribe(offList)
        access = undefined
        stop()
      }
    }, 'session-delete: native confirmation')
  }
  try {
    if (client.get?.('workspaces') && client.get('remoteAccess')) connect(client)
    else client.inject?.(['workspaces', 'remoteAccess'], connect)
  } catch {
    return
  }
  return {
    mode: { getSnapshot: () => mode.get(), subscribe: (fn) => mode.subscribe(fn) },
    access(id) {
      try {
        return access?.source('session', id, 'workspace/deleteSession')
      } catch {
        return
      }
    },
  }
}
