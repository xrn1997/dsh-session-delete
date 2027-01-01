// 浏览器半入口（`apply` 的装配面）——**之前零覆盖的那一块**
//
// 这一层用**假的 `ctx`**（只给槽位注册表）与**假的 `fetch`**（我们自己的前缀路由）跑真的 `apply`，
// 再把注册表里的贡献按**真宿主的形状**装起来（`Scene`：会话菜单动作用支持层的 `SessionMenu` 走生产
// `createSessionMenuContribution(...).resolve`，overlay 槽的贡献全挂上）。钉住四件事：
// 1. **取数通道的探测是注册的前提**：探测通过才七次 `slots.inject`（槽位名、插件专属 id、order、
//    以及 `main` 的 key 与 `sidebar.panellist` 的 id 同字）；探测不过 ⇒ 零注册、零抛错、`apply` 正常返回；
// 2. **deps 装配**：HTTP 回的是我们的信封（`{ ok: true, value }` / `{ ok: false, error }`，与官方
//    unary 面同形），浏览器半把它解析成 `RemoteOutcome`；《remote.test.ts》钉形状，这里钉**端到端的
//    可见后果**（原文上屏 / 面板不 TypeError）；
// 3. **两个座位的形状**：回收站入口占的全局面板是一对座位——`sidebar.panellist` 出一个只吃
//    `{ size, active }` 的 glyph（行本体归宿主：按钮、名字、选中态、折叠 tooltip 都不归我们），
//    `main` 的同字 key 出面板本体。两条**必须同一拍注册**：官方 `ctx.layout.selectPanel` 逐字
//    `if (panelId !== null && !this.hasMainPanel(panelId)) throw new Error(...)`，只有行没有面板时
//    点一下就是运行期抛错；
// 4. **菜单动作不寄生在行子树上**：`resolve` 只把移入现场写进 `state/delete-action.ts`，请求由 overlay 上的
//    动作宿主发出；宿主收起菜单、动作那一行卸载，都带不走这条请求。
import { must } from '../support/fixture.js'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { type ComponentType, type ReactElement, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply, inject as requiredServices } from '../../src/client/index.js'
import { SessionMenu } from './support/session-menu.js'
import { getDefaultClientScene } from '../../src/client/scene.js'
import { createStore } from '../../src/client/state/value-store.js'
import type { MenuContributionLike } from '../../src/client/features/host/context-menu-actions.js'
import type { ApplyOutcome } from '../../src/shared/wire.js'
import type { ApplyAction } from '../../src/shared/routes.js'
import type { TrashDetailLike, TrashEntryLike } from '../../src/client/api/remote.js'

import { DEFAULT_CONFIG } from '../../src/server/config.js'
import {
  type AttachmentCleanupWire,
  type AttachmentOrphanReportWire,
  type OrphanReportWire,
  type PurgeStatsWire,
  type RemoteResult,
} from '../../src/shared/wire.js'
import { ROUTES, OFFICIAL_SESSION_DELETE_API_PREFIX } from '../../src/shared/routes.js'

beforeEach(() => {
  // 归档旁路观察的可选服务缺席在激活期会 `console.info` 留因（安静降级）；这组用例只看入口注册，
  // 不把降级提示刷进测试输出。
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
})

const MENU_SLOT = 'sidebar.workspaces.session.menu.item'
/** 会话行首 16px 格（状态点缺席时归第三方装饰）；批量移入回收站的主勾选框住这里。 */
const LEADING_SLOT = 'sidebar.session.row.leading'
/** 会话行尾悬停排的座位（状态点/归档行的兜底勾选开关住这里，宿主自己的归档/置顶也在这里）。 */
const ROW_ACTION_SLOT = 'sidebar.workspaces.session.row.action'
const OVERLAY_SLOT = 'shell.overlay'
const PANEL_SLOT = 'sidebar.panellist'
const MAIN_SLOT = 'main'
const TOOL_CALL_SLOT = 'tool.call.toolview'
/** 面板 id 与 `main` 的 key 是**同一个字**（官方：list id 寻址同 id 的中央面板）。 */
const PANEL_ID = '@xrn1997/dsh-session-delete.trash'

type SlotComponent = (props: Record<string, unknown>) => ReactElement
type Props = Record<string, unknown>
type RowState = { byId?: Record<string, { running?: boolean; title?: string } | undefined> }

interface Registration {
  name: string
  /** list 座位的占用者 id；`main`（keyed）用它自己的 `key`，两者同字。 */
  id?: string
  key?: string
  order?: number
  priority?: number
  locale?: string
  label?: string | (() => string)
  inject?: () => Props
  component: ComponentType<Record<string, unknown>>
}

import { trashRow, EMPTY_ORPHANS, undoRevisionOf } from './support/fixtures.js'

const ROW: TrashEntryLike = trashRow({ title: '/code-review', sizeBytes: 224 * 1024, groupBytes: 224 * 1024 })

const DETAIL: TrashDetailLike = {
  entryId: 'a',
  cwd: 'C:/develop/p',
  createdAt: 1,
  lastActivity: 2,
  logTitle: '/code-review',
  models: ['m-1'],
  turnCount: 1,
  userMessageCount: 1,
  assistantMessageCount: 1,
  toolCallCount: 3,
  injectedCount: 7,
  blocks: [
    { kind: 'user', id: '0', time: 1, text: '先看改动', truncated: false, attachments: [] },
    { kind: 'assistant', id: '1', time: 2, text: '改动分四层', truncated: false, attachments: [] },
  ],
  olderCursor: null,
}

/** 一次 `apply` 的逐条成功结果（判别联合要的是**字面量**动作，所以按动作分支造，不靠展开）。 */
function okOutcomes(action: ApplyAction, ids: readonly string[]): ApplyOutcome[] {
  return ids.map((id) => {
    if (action === 'count') return { id, action, ok: true as const, value: 0 }
    if (action === 'purge') return { id, action, ok: true as const, value: { removed: 1, freedBytes: 224 * 1024 } }
    if (action === 'orphan-clean')
      return { id, action, ok: true as const, value: { removed: 1, freedBytes: 224 * 1024 } }
    if (action === 'unarchive') return { id, action, ok: true as const, value: 1 }
    if (action === 'delete')
      return { id, action, ok: true as const, value: { ...ROW, undoRevision: undoRevisionOf(ROW.id) } }
    return { id, action, ok: true as const, value: ROW }
  })
}

/** 假 `fetch` 的**线上面**：按段回信封。它不是浏览器半的通道 interface——那一条由生产实现
 *  解析这一层；这里只模拟宿主 `/api` 真正发回来的 JSON。 */
interface EnvelopeRemote {
  list(): Promise<RemoteResult<{ rows: TrashEntryLike[]; revision: string }>>
  ping(): Promise<RemoteResult<string>>
  capabilities(): Promise<RemoteResult<{ warm: boolean }>>
  orphans(): Promise<RemoteResult<OrphanReportWire>>
  detail(entryId: string, before?: number): Promise<RemoteResult<TrashDetailLike>>
  apply(action: ApplyAction, ids: readonly string[]): Promise<RemoteResult<ApplyOutcome[]>>
  empty(): Promise<RemoteResult<PurgeStatsWire>>
  attachmentOrphans(): Promise<RemoteResult<AttachmentOrphanReportWire>>
  attachmentClean(): Promise<RemoteResult<AttachmentCleanupWire>>
}

/** 一个**与实现同形**的线上面：九个 JSON 段各回一个信封（写动词全走 `apply`；附件字节段是二进制，不经这层）。 */
function rawRemote(overrides: Partial<EnvelopeRemote> = {}): EnvelopeRemote {
  return {
    list: async () => ({ ok: true, value: { rows: [ROW], revision: 'l'.repeat(43) } }),
    ping: async () => ({ ok: true, value: 'pong' }),
    // 缺省「有能力」：既有用例都在补暖区里找按钮；要测隐藏就覆盖成 `{ warm: false }`。
    capabilities: async () => ({ ok: true, value: { warm: true } }),
    orphans: async () => ({
      ok: true,
      value: EMPTY_ORPHANS,
    }),
    detail: async () => ({ ok: true, value: DETAIL }),
    apply: async (action, ids) => ({ ok: true, value: okOutcomes(action, ids) }),
    empty: async () => ({ ok: true, value: { removed: 1, freedBytes: 224 * 1024 } }),
    attachmentOrphans: async () => ({ ok: true, value: { count: 0, totalBytes: 0, items: [] } }),
    attachmentClean: async () => ({ ok: true, value: { removed: 0, freedBytes: 0, failed: 0 } }),
    ...overrides,
  }
}

describe('宿主删除入口', () => {
  async function host(
    enabled = true,
    overlay: 'official' | 'absent' | 'occupied' | 'late' | 'lateSessions' = 'official',
  ) {
    const raw = rawRemote()
    const write = vi.spyOn(raw, 'apply')
    installFetch(raw)
    const target = { sessionId: 'session-a', displayTitle: '示例' }
    const pending = createStore<{ sessionId: string; title: string; sideConversation: boolean; blank: boolean } | null>(
      null,
    )
    const flag = createStore(enabled)
    const permission = createStore(true)
    const list = createStore({ capabilities: { sessionDelete: overlay !== 'late' }, archivedSessionIds: [] })
    const sessions = createStore<RowState>({ byId: { 'session-a': { running: false }, 'session-b': {} } })
    const native = vi.fn()
    const dialogId = 'workspace.session-delete'
    const dialog = {
      options: { id: dialogId },
      module: '@deepseek-ai/dsh-client-ui-workspace',
      locale: 'workspace',
      component: () => <div>原生确认</div>,
      inject: () => ({
        hooks: {
          deleteRequest: { getSnapshot: () => pending.get(), subscribe: (fn: () => void) => pending.subscribe(fn) },
        },
        settleSessionDelete: () => pending.set(null),
        deleteSession: native,
      }),
    }
    const entries: {
      options: { id?: string; priority?: number }
      module?: string
      locale?: string
      component: unknown
      inject?: () => unknown
    }[] = overlay === 'absent' ? [] : [dialog]
    if (overlay === 'occupied') entries.unshift({ ...dialog, module: 'other-plugin' })
    const slotListeners = new Map<string, Set<() => void>>()
    const notifySlot = (name: string) => {
      for (const listener of [...(slotListeners.get(name) ?? [])]) listener()
    }
    const menus: MenuContributionLike[] = []
    const services: Record<string, unknown> = {
      contextMenus: {
        register: (menu: MenuContributionLike) => {
          menus.push(menu)
          return () => {
            menus.splice(menus.indexOf(menu), 1)
          }
        },
      },
      workspaces: { list: { getSnapshot: () => list.get(), subscribe: (fn: () => void) => list.subscribe(fn) } },
      remoteAccess: {
        source: () => ({
          getSnapshot: () => permission.get(),
          subscribe: (fn: () => void) => permission.subscribe(fn),
        }),
      },
      sessions: { list: { getSnapshot: () => sessions.get(), subscribe: (fn: () => void) => sessions.subscribe(fn) } },
      uiWorkspace: { requestSessionDelete: () => {} },
    }
    const registered: Registration[] = []
    const cleanups: (() => unknown)[] = []
    const sessionService = services.sessions
    const onSessions: (() => void)[] = []
    if (overlay === 'lateSessions') delete services.sessions
    const ctx = {
      slots: {
        entries: (name?: string) => (name === undefined || name === OVERLAY_SLOT ? entries : []),
        subscribe: (name: string, listener: () => void) => {
          const set = slotListeners.get(name) ?? new Set<() => void>()
          set.add(listener)
          slotListeners.set(name, set)
          return () => {
            set.delete(listener)
          }
        },
        register: (spec: Registration, component: Registration['component']) => {
          const item = { ...spec, component }
          registered.push(item)
          const entry =
            spec.name === OVERLAY_SLOT
              ? {
                  options: {
                    ...(spec.id === undefined ? {} : { id: spec.id }),
                    ...(spec.priority === undefined ? {} : { priority: spec.priority }),
                  },
                  module: '@xrn1997/dsh-session-delete',
                  ...(spec.locale === undefined ? {} : { locale: spec.locale }),
                  component,
                  ...(spec.inject === undefined ? {} : { inject: spec.inject }),
                }
              : undefined
          if (entry) {
            entries.push(entry)
            entries.sort((a, b) => (a.options.priority ?? 0) - (b.options.priority ?? 0))
            notifySlot(spec.name)
          }
          return () => {
            const index = registered.indexOf(item)
            if (index >= 0) registered.splice(index, 1)
            if (entry) {
              const entryIndex = entries.indexOf(entry)
              if (entryIndex >= 0) entries.splice(entryIndex, 1)
              notifySlot(spec.name)
            }
          }
        },
        inject: (_name: string, fn: () => unknown) => fn(),
      },
      get: (key: string) => {
        const value = services[key]
        if (value instanceof Error) throw value
        return value
      },
      inject: (keys: string[], fn: (child: unknown) => void) => {
        if (keys.every((key) => services[key] && !(services[key] instanceof Error))) fn(ctx)
        else if (keys.length === 1 && keys[0] === 'sessions') onSessions.push(() => fn(ctx))
      },
      effect: (fn: () => () => unknown) => {
        cleanups.push(fn())
      },
    }
    apply(ctx, { takeOverDelete: flag })
    await settle()
    const menu = () =>
      must(menus[0], '菜单')
        .resolve(target)
        .map((x) => x.id)
    const ask = (sideConversation = false) =>
      act(() =>
        pending.set({ sessionId: target.sessionId, title: target.displayTitle, sideConversation, blank: false }),
      )
    const mount = () =>
      render(
        <>
          {registered
            .filter((x) => x.name === OVERLAY_SLOT)
            .map(({ component: Component, id, inject }) => (
              <Component
                key={id}
                {...inject?.()}
                useSessions={(select: (s: RowState) => unknown) => select(sessions.use())}
              />
            ))}
        </>,
      )
    return {
      ask,
      menu,
      get order() {
        return must(menus[0], '菜单').order
      },
      get overlayCount() {
        return registered.filter((x) => x.name === OVERLAY_SLOT && x.id === dialogId).length
      },
      list,
      mount,
      flag,
      native,
      write,
      pending,
      permission,
      sessions,
      services,
      publishSessions() {
        services.sessions = sessionService
        for (const notify of onSessions) notify()
      },
      dispose: () => {
        for (const off of cleanups.reverse()) off()
      },
    }
  }

  it.each(['absent', 'occupied'] as const)('宿主确认框 %s 时沿用旧菜单，不接管', async (overlay) => {
    const b = await host(true, overlay)
    expect(b.menu()).toEqual(['batch-select', 'delete'])
    expect(b.order).toBe(700)
    b.mount()
    b.ask()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(b.write).not.toHaveBeenCalled()
    b.dispose()
  })

  it('宿主稍后才公布删除能力时，独立移入仍排在归档和永久删除之前', async () => {
    const b = await host(false, 'late')
    expect(b.order).toBe(700)
    act(() => b.list.set({ capabilities: { sessionDelete: true }, archivedSessionIds: [] }))
    expect(b.order).toBeLessThan(600)
    expect(b.menu()).toEqual(['batch-select', 'delete'])
    act(() => b.flag.set(true))
    expect(b.order).toBeLessThan(600)
    expect(b.menu()).toEqual(['batch-select'])
    b.dispose()
  })

  it.each([false, true])('接管为 %s 时另一窗口移走目标立即撤销旧确认，恢复同 ID 不重放', async (enabled) => {
    const b = await host(enabled)
    b.mount()
    b.ask()
    act(() => b.sessions.set({ byId: { 'session-a': { running: false } } }))
    expect(b.pending.get()?.sessionId).toBe('session-a')
    act(() => b.sessions.set({ byId: {} }))
    expect(b.pending.get()).toBeNull()
    act(() => b.sessions.set({ byId: { 'session-a': {} } }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(b.native).not.toHaveBeenCalled()
    expect(b.write).not.toHaveBeenCalled()
    b.ask()
    expect(b.pending.get()?.sessionId).toBe('session-a')
    act(() => b.pending.set(null))
    b.dispose()
  })

  it.each([true, false])('会话列表迟到后也能撤销跨窗口旧确认（接管 %s）', async (enabled) => {
    const b = await host(enabled, 'lateSessions')
    b.mount()
    b.ask()
    act(() => b.publishSessions())
    act(() => b.sessions.set({ byId: {} }))
    expect(b.pending.get()).toBeNull()
    expect(b.native).not.toHaveBeenCalled()
    expect(b.write).not.toHaveBeenCalled()
    b.dispose()
  })

  it('快速取消接管确认时，焦点回到原会话，不落到退场中的菜单项', async () => {
    const b = await host()
    b.mount()
    render(
      <>
        <button type="button">原会话</button>
        <div role="menu">
          <button type="button" role="menuitem">
            删除
          </button>
        </div>
      </>,
    )
    const row = screen.getByRole('button', { name: '原会话' })
    const menu = screen.getByRole('menu')
    screen.getByRole('menuitem', { name: '删除' }).focus()
    // DSH 选完菜单项后在微任务中把尚在菜单内的焦点还给触发者。
    queueMicrotask(() => {
      if (menu.contains(document.activeElement)) row.focus()
    })
    menu.removeAttribute('role')
    menu.setAttribute('aria-hidden', 'true')
    b.ask()
    await Promise.resolve()
    const cancel = screen.getByRole('button', { name: '取消' })
    expect(cancel).toHaveFocus()
    fireEvent.click(cancel)
    expect(row).toHaveFocus()
    expect(b.write).not.toHaveBeenCalled()
    expect(b.native).not.toHaveBeenCalled()
    b.dispose()
  })

  it('无权使用原生入口时保留独立移入，运行中禁止确认', async () => {
    const b = await host()
    b.permission.set(false)
    expect(b.menu()).toEqual(['batch-select', 'delete'])
    b.permission.set(true)
    expect(b.menu()).toEqual(['batch-select'])
    b.mount()
    b.ask()
    act(() => b.sessions.set({ byId: { 'session-a': { running: true } } }))
    expect(screen.getByRole('button', { name: /移入回收站/ })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(b.native).not.toHaveBeenCalled()
    expect(b.write).not.toHaveBeenCalled()
    b.dispose()
  })

  it('宿主删除权限读数抛错时保留多选和独立移入', async () => {
    const b = await host()
    vi.spyOn(b.permission, 'get').mockImplementationOnce(() => {
      throw new Error('access unavailable')
    })
    expect(b.menu()).toEqual(['batch-select', 'delete'])
    expect(b.menu()).toEqual(['batch-select'])
    b.dispose()
  })

  it.each(['订阅', '退订'])('会话列表%s抛错不打断确认或卸载', async (phase) => {
    const b = await host(false)
    const fail = () => {
      throw new Error('sessions unavailable')
    }
    b.services.sessions = {
      list: { getSnapshot: () => b.sessions.get(), subscribe: phase === '订阅' ? fail : () => fail },
    }
    act(() => b.flag.set(true))
    b.mount()
    b.ask()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    act(() => b.flag.set(false))
    expect(b.pending.get()).toBeNull()
    expect(b.overlayCount).toBe(0)
    b.dispose()
  })

  it('关闭时恢复独立移入，切换双向取消原请求，不自动执行', async () => {
    const b = await host(false)
    expect(b.menu()).toEqual(['batch-select', 'delete'])
    expect(b.overlayCount).toBe(0)
    b.ask()
    act(() => b.flag.set(true))
    expect(b.pending.get()).toBeNull()
    expect(b.menu()).toEqual(['batch-select'])
    expect(b.overlayCount).toBe(1)
    b.mount()
    b.ask()
    act(() => b.flag.set(false))
    expect(b.pending.get()).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(b.menu()).toEqual(['batch-select', 'delete'])
    expect(b.overlayCount).toBe(0)
    expect(b.write).not.toHaveBeenCalled()
    expect(b.native).not.toHaveBeenCalled()
    b.dispose()
  })

  it('可选 sessions 服务读取抛错时仅降级跳过跨窗口观察，不影响接管确认框', async () => {
    const b = await host(false)
    b.services.sessions = new Error('sandbox denied')
    act(() => b.flag.set(true))
    expect(b.menu()).toEqual(['batch-select'])
    expect(b.overlayCount).toBe(1)
    b.mount()
    b.ask()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(b.pending.get()).toBeNull()
    b.dispose()
  })

  it.each([false, true])('宿主撤下删除能力时取消待确认请求（接管 %s）', async (enabled) => {
    const b = await host(enabled)
    b.mount()
    b.ask()
    act(() => b.list.set({ capabilities: { sessionDelete: false }, archivedSessionIds: [] }))
    expect(b.pending.get()).toBeNull()
    expect(b.write).not.toHaveBeenCalled()
    b.dispose()
  })

  it('确认移入后若被服务端拒绝，只报告失败，不回退到永久删除', async () => {
    const b = await host()
    b.write.mockResolvedValueOnce({ ok: false, error: { code: 'sessiondelete/live', message: '会话正在运行' } })
    b.mount()
    b.ask()
    fireEvent.click(screen.getByRole('button', { name: '移入回收站' }))
    expect(await screen.findByText(/会话正在运行/)).toBeInTheDocument()
    expect(b.pending.get()).toBeNull()
    expect(b.write).toHaveBeenCalledTimes(1)
    expect(b.native).not.toHaveBeenCalled()
    b.dispose()
  })

  it('默认只保留官方删除，取消不写，确认只移入原会话，侧边对话沿用原框', async () => {
    const b = await host()
    expect(b.menu()).toEqual(['batch-select'])
    b.mount()
    b.ask(true)
    expect(screen.getByText('原生确认')).toBeInTheDocument()
    b.ask()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(b.pending.get()).toBeNull()
    expect(b.write).not.toHaveBeenCalled()
    b.ask()
    fireEvent.click(screen.getByRole('button', { name: '移入回收站' }))
    await waitFor(() => expect(b.write).toHaveBeenCalledWith('delete', ['session-a']))
    expect(b.native).not.toHaveBeenCalled()
    b.dispose()
  })

  it('sessions.list.getSnapshot 返回空或抛错时仅跳过跨窗口观察，不影响确认框接管', async () => {
    const b = await host(false)
    b.services.sessions = {
      list: {
        getSnapshot: () => {
          throw new Error('snapshot broken')
        },
        subscribe: () => () => {},
      },
    }
    act(() => b.flag.set(true))
    expect(b.overlayCount).toBe(1)
    b.mount()
    b.ask()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(b.pending.get()).toBeNull()
    b.dispose()
  })

  it('卸载清理时宿主 settleSessionDelete 抛错不中断释放槽位', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const b = await host(true)
      b.mount()
      b.ask()
      vi.spyOn(b.pending, 'set').mockImplementation(() => {
        throw new Error('host already disposed')
      })
      expect(() => b.dispose()).not.toThrow()
      expect(b.overlayCount).toBe(0)
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

/**
 * 取数通道的三种状态。
 * - `up`：九个 JSON 段按井号回信封（**探测过**；附件字节段不经这层）；
 * - `throwing`：`fetch` 直接 reject（路由不在、宿主没起来）——探测不过；
 * - `not-json`：回的是 SPA 的 index.html（前缀路由没注册时落到兜底处理器）——探测也不过。
 */
type Channel = 'up' | 'throwing' | 'not-json'

interface FetchCall {
  path: string
  method: string
  body: unknown
}

/** 假 `fetch`：只认我们自己的前缀路由，把 HTTP 一层折成"方法 + 段名 + body"。 */
function installFetch(raw: EnvelopeRemote, channel: Channel = 'up') {
  const calls: FetchCall[] = []
  const aborted: string[] = []
  const handler: Record<string, (body: Record<string, unknown>) => Promise<unknown>> = {
    [OFFICIAL_SESSION_DELETE_API_PREFIX + ROUTES.list.path]: async () => raw.list(),
    // 探测走这一问（不再每次页面加载都跑一遍全表对账）
    [OFFICIAL_SESSION_DELETE_API_PREFIX + ROUTES.ping.path]: async () => raw.ping(),
    [OFFICIAL_SESSION_DELETE_API_PREFIX + ROUTES.capabilities.path]: async () => raw.capabilities(),
    // 两条纯读要有座位：面板挂载读详情、批量浮条防抖问一次计数
    [OFFICIAL_SESSION_DELETE_API_PREFIX + ROUTES.detail.path]: async (body) =>
      raw.detail(body['entryId'] as string, body['before'] as number | undefined),
    [OFFICIAL_SESSION_DELETE_API_PREFIX + ROUTES.apply.path]: async (body) =>
      raw.apply(body['action'] as never, body['ids'] as string[]),
    [OFFICIAL_SESSION_DELETE_API_PREFIX + ROUTES.empty.path]: async () => raw.empty(),
    [OFFICIAL_SESSION_DELETE_API_PREFIX + ROUTES.orphans.path]: async () => raw.orphans(),
    // 维护卡的孤儿附件：报告纯读、清理聚合写
    [OFFICIAL_SESSION_DELETE_API_PREFIX + ROUTES.attachmentOrphans.path]: async () => raw.attachmentOrphans(),
    [OFFICIAL_SESSION_DELETE_API_PREFIX + ROUTES.attachmentClean.path]: async () => raw.attachmentClean(),
  }
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string; signal?: AbortSignal }) => {
    const path = String(input)
    const method = init?.method ?? 'GET'
    const body = init?.body === undefined ? {} : (JSON.parse(init.body) as Record<string, unknown>)
    calls.push({ path, method, body })
    init?.signal?.addEventListener('abort', () => aborted.push(path), { once: true })
    if (channel === 'throwing') throw new TypeError('Failed to fetch')
    if (channel === 'not-json') {
      return {
        status: 200,
        ok: true,
        json: async () => {
          throw new SyntaxError('Unexpected token <')
        },
      }
    }
    const run = handler[path]
    if (run === undefined) throw new Error(`假 fetch 不认这条路径：${path}`)
    const envelope = await run(body)
    return { status: 200, ok: true, json: async () => envelope }
  }) as never
  return { calls, aborted }
}

/** 等探测那一拍落地（`apply` 是同步返回的，注册在 fetch 的续拍上）。 */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * 跑一次真的 `apply`（假 ctx 只有**槽位注册表**一个成员——`slots` 是唯一写进 `inject` 的服务），
 * 把 inject / register 记下来。
 */
async function bootstrap(
  raw: EnvelopeRemote = rawRemote(),
  channel: Channel = 'up',
  uiWorkspace?: unknown,
  services: { contextMenus?: unknown; sessions?: unknown; getThrows?: boolean; fiber?: { signal: AbortSignal } } = {},
) {
  const { calls: fetchCalls, aborted } = installFetch(raw, channel)
  const injected: string[] = []
  const registered: Registration[] = []
  /** `ctx.effect` 交回的清理函数（真宿主按逆序在卸载时调用）；`disposeAll` 就是卸载那一刻。 */
  const cleanups: (() => unknown)[] = []
  /** `ctx.inject` 的等待队列：服务迟到时测试手动触发。 */
  const lateInject: Array<{ deps: readonly string[]; callback: (child: unknown) => unknown }> = []
  const ctx = {
    ...(services.fiber && { fiber: services.fiber }),
    slots: {
      inject(key: string, contribute: () => unknown): unknown {
        injected.push(key)
        const before = registered.length
        contribute()
        const added = registered.slice(before)
        // 按**行对象**摘，不按注册时的下标：先摘一条会让后面那条的下标前移。
        return () => {
          for (const row of added) {
            const index = registered.indexOf(row)
            if (index >= 0) registered.splice(index, 1)
          }
        }
      },
      register(options: Omit<Registration, 'component'>, component: unknown): unknown {
        registered.push({ ...options, component: component as Registration['component'] })
        return component
      },
    },
    get: (name: string) => {
      if (services.getThrows === true) throw new Error('动态包沙箱拒绝未放行的成员')
      if (name === 'uiWorkspace') return uiWorkspace
      if (name === 'contextMenus') return services.contextMenus
      if (name === 'sessions') return services.sessions
      return undefined
    },
    inject: (deps: readonly string[], callback: (child: unknown) => unknown) => {
      lateInject.push({ deps, callback })
      return () => undefined
    },
    effect: (execute: () => unknown) => {
      cleanups.push(execute() as () => unknown)
      return undefined
    },
  }
  apply(ctx)
  await settle()
  const slot = (name: string): Registration => {
    const found = registered.find((row) => row.name === name)
    if (found === undefined) throw new Error(`槽位 ${name} 没有注册`)
    return found
  }
  return {
    injected,
    registered,
    fetchCalls,
    aborted,
    lateInject,
    provideShortcuts: (service: unknown) => {
      const pending = must(
        lateInject.find((row) => row.deps.includes('shortcuts')),
        '等待 shortcuts',
      )
      pending.callback({ ...ctx, get: () => service })
    },
    /** 手动让一个迟到的 `contextMenus` 就绪：模拟 `ui-context-menu` 晚于本条目激活。 */
    provideContextMenus: (menus: unknown): void => {
      const index = lateInject.findIndex((row) => row.deps.includes('contextMenus'))
      if (index < 0) throw new Error('没有在等 contextMenus')
      const pending = must(lateInject.splice(index, 1)[0], 'contextMenus')
      pending.callback({
        slots: ctx.slots,
        get: (name: string) => (name === 'contextMenus' ? menus : name === 'sessions' ? services.sessions : undefined),
        effect: ctx.effect,
      })
    },
    /** 手动让迟到的 `layout` 服务就绪（工具回执直达入口按它就绪态显隐）。 */
    provideLayout: (layout: unknown): void => {
      const index = lateInject.findIndex((row) => row.deps.includes('layout'))
      if (index < 0) throw new Error('没有在等 layout')
      const pending = must(lateInject.splice(index, 1)[0], 'layout')
      pending.callback({ ...ctx, get: (name: string) => (name === 'layout' ? layout : ctx.get(name)) })
    },
    /** 卸载这一刻：真宿主按登记逆序调用清理函数（`bindMainView` 与激活守卫都挂在这上面）。 */
    disposeAll: async () => {
      for (const cleanup of cleanups.reverse()) await cleanup()
    },
    /** 取某个槽位贡献的组件与它的注入面 props。 */
    seat: (name: string): { Component: SlotComponent; props: Props } => {
      const found = slot(name)
      return {
        Component: found.component as unknown as SlotComponent,
        props: found.inject?.() ?? {},
      }
    },
  }
}

/**
 * 把 `apply` 注册出来的贡献按**真宿主的形状**装起来：
 * 菜单动作执行后，宿主卸载菜单，overlay 继续处理请求。
 * - overlay 槽的**全部**贡献都挂上（宿主就是这样渲染 `shell.overlay` 的）。
 */
function Scene({ registered, rowProps = {} }: { registered: Registration[]; rowProps?: Props }) {
  const [open, setOpen] = useState(true)
  const overlays = registered.filter((row) => row.name === OVERLAY_SLOT)
  // 行首 16px 格：真宿主只投 `sessionId`，标题由 root hook 读（这里给同形的假 hook）
  const leading = registered.find((row) => row.name === LEADING_SLOT)
  const PickLeading = leading?.component as SlotComponent | undefined
  const useSessionsForRow = (select: (state: RowState) => unknown): unknown =>
    select({ byId: { 'session-a': { running: false, title: '/code-review' } } })
  // 行尾悬停排：真宿主把它渲染在会话行末尾（`rowActions` 那层自己挡住点击冒泡）
  const pick = registered.find((row) => row.name === ROW_ACTION_SLOT)
  const PickRow = pick?.component as SlotComponent | undefined
  return (
    <>
      <div data-slot="fake-row" data-row-key="session:session-a">
        <div data-slot="fake-row-leading">
          {PickLeading !== undefined ? (
            <PickLeading
              {...(leading?.inject?.() ?? {})}
              sessionId="session-a"
              useSessions={useSessionsForRow}
              {...rowProps}
            />
          ) : null}
        </div>
        <div data-slot="fake-row-strip">
          {PickRow !== undefined ? (
            <PickRow {...(pick?.inject?.() ?? {})} sessionId="session-a" displayTitle="/code-review" {...rowProps} />
          ) : null}
        </div>
      </div>
      <div data-slot="fake-menu">
        {open ? <SessionMenu sessionId="session-a" title="/code-review" close={() => setOpen(false)} /> : null}
      </div>
      {overlays.map((entry) => {
        const Overlay = entry.component as SlotComponent
        return <Overlay key={entry.id} {...(entry.inject?.() ?? {})} />
      })}
    </>
  )
}

describe('apply 的装配面', () => {
  it('取数通道可用时：行首格与行尾排各一次、overlay 槽三次（提示 + 单删动作 + 浮条）、面板行与中央面板各一次、dsd_purge 工具回执一次；不再注册 plugins.bundle.config；面板 id 与 main 的 key 同字', async () => {
    const { injected, registered } = await bootstrap()
    // 同一个槽位 key 多次 `slots.inject` 是官方写法本身（宿主对 `conversation.chat.node`
    // 就连写十几次 inject，每次一个贡献），overlay 上的三样东西各是各的贡献。
    expect(injected).toEqual([
      LEADING_SLOT,
      ROW_ACTION_SLOT,
      OVERLAY_SLOT,
      OVERLAY_SLOT,
      OVERLAY_SLOT,
      PANEL_SLOT,
      MAIN_SLOT,
      TOOL_CALL_SLOT,
    ])
    expect(registered.map((row) => row.id)).toEqual([
      '@xrn1997/dsh-session-delete.batch-pick-leading',
      '@xrn1997/dsh-session-delete.batch-pick',
      '@xrn1997/dsh-session-delete.undo-toast',
      '@xrn1997/dsh-session-delete.delete-action',
      '@xrn1997/dsh-session-delete.batch-bar',
      PANEL_ID,
      undefined,
      undefined,
    ])
    // 工具回执只接管 dsd_purge 的 keyed key，其余工具仍走宿主原生行。
    const toolview = registered.find((row) => row.name === TOOL_CALL_SLOT)
    expect(toolview?.key).toBe('dsd_purge')
    expect(toolview?.id).toBeUndefined()
    // 一对座位：`sidebar.panellist` 的 id 与 `main` 的 key 必须同字（官方 selectPanel 按 id
    // 去 main 里找占用者，找不着就抛）。
    const panelRow = registered.find((row) => row.id === PANEL_ID)
    const panelMain = registered.find((row) => row.id === undefined && row.key === PANEL_ID)
    expect(panelMain?.key).toBe(PANEL_ID)
    // 行的名字由**注册元数据**给（宿主 `resolveSlotLabel(options.label)` 解析后画在行上），
    // 不是我们组件里写的字——所以这条必须钉在注册项上。**给的是 thunk**：官方
    // `resolveSlotLabel` 逐字按「函数就调用、否则取原值」收口，其 JSDoc 即
    // "thunks follow the active locale"，而宿主又挂了 `ctx.locale.subscribe(syncPanels)`
    // ⇒ 切语言时这一行跟着走（`copy.ts` 头注）。
    const label = panelRow?.label
    expect(typeof label).toBe('function')
    expect(typeof label === 'function' ? label() : label).toBe('回收站')
    expect(registered[0]?.order).toBe(300)
    expect(registered[1]?.order).toBe(300)
    expect(panelRow?.order).toBe(900)
    // 维护与可调项已迁入回收站主面板，不再占用宿主插件详情页 `plugins.bundle.config` 槽位。
    expect(registered.find((row) => row.name === 'plugins.bundle.config')).toBeUndefined()
  })

  it('每条槽位贡献都包在错误边界里（单条目渲染崩溃只收起那一格，不空白宿主）', async () => {
    const { registered } = await bootstrap()
    for (const row of registered) {
      expect(row.component.displayName, `${row.name} 未包错误边界`).toMatch(/^withErrorBoundary\(/)
    }
  })

  it('0.2.2+：两行菜单改注册为 contextMenus 数据动作，legacy 菜单槽不再占用', async () => {
    interface Contribution {
      id: string
      target: string
      order: number
      observe?: (target: { sessionId: string; displayTitle: string }) => readonly unknown[]
      resolve: (target: { sessionId: string; displayTitle: string }) => readonly Record<string, unknown>[]
    }
    const contributions: Contribution[] = []
    const contextMenus = {
      register(contribution: Contribution): () => void {
        contributions.push(contribution)
        return () => undefined
      },
    }
    let running = false
    const sessions = {
      list: {
        getSnapshot: () => ({ byId: { 'session-a': { running } } }),
        subscribe: () => () => undefined,
      },
    }
    const { injected, registered } = await bootstrap(rawRemote(), 'up', undefined, {
      contextMenus,
      sessions,
    })

    // 数据动作路径不再注册 legacy 菜单行；图标座位各注册一次。
    expect(injected).not.toContain(MENU_SLOT)
    expect(injected.filter((key) => key === 'contextMenu.icon')).toHaveLength(2)
    expect(registered.filter((row) => row.name === MENU_SLOT)).toHaveLength(0)
    // 两个 icon 贡献也各自包一层边界（context-menu-actions 的注册处同样是"单条目"）。
    const iconRows = registered.filter((row) => row.name === 'contextMenu.icon')
    expect(iconRows).toHaveLength(2)
    for (const iconRow of iconRows) expect(iconRow.component.displayName).toMatch(/^withErrorBoundary\(/)

    expect(contributions).toHaveLength(1)
    const contribution = contributions[0]
    if (contribution === undefined) throw new Error('没有注册 contextMenus 贡献')
    expect(contribution.target).toBe('session')
    expect(contribution.order).toBe(700)
    expect(contribution.observe?.({ sessionId: 'session-a', displayTitle: '/code-review' })).toEqual([sessions.list])

    const actions = contribution.resolve({ sessionId: 'session-a', displayTitle: '/code-review' })
    expect(actions.map((action) => action['id'])).toEqual(['batch-select', 'delete'])
    const batchIcon: unknown = actions[0]?.['icon']
    expect(actions[0]).toMatchObject({
      label: '多选',
      afterContent: true,
      separatorBefore: true,
    })
    expect(batchIcon).toHaveProperty('key')
    const batchKey = (batchIcon as { key?: unknown }).key
    expect(typeof batchKey).toBe('string')
    expect(actions[1]).toMatchObject({
      label: '移入回收站',
      disabled: false,
      danger: true,
      afterContent: true,
    })

    running = true
    const live = contribution.resolve({ sessionId: 'session-a', displayTitle: '/code-review' })
    expect(live[1]).toMatchObject({ label: '移入回收站（运行中）', disabled: true })
  })

  it('ctx.get 抛错按服务缺席处理：跳过菜单，拖不垮其余座位', async () => {
    // `ctx.get` 在动态包沙箱 / 换代宿主上可能抛（`copy.ts` / `main-view.ts` 早就按这条兜）。
    // 它跑在任何槽位注册之前：这里若把异常放出去，整个客户端条目会零注册（页面里插件直接消失）。
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const { injected, registered } = await bootstrap(rawRemote(), 'up', undefined, { getThrows: true })
      expect(injected).toEqual([
        LEADING_SLOT,
        ROW_ACTION_SLOT,
        OVERLAY_SLOT,
        OVERLAY_SLOT,
        OVERLAY_SLOT,
        PANEL_SLOT,
        MAIN_SLOT,
        TOOL_CALL_SLOT,
      ])
      expect(registered.filter((row) => row.name === MENU_SLOT)).toHaveLength(0)
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('contextMenus 迟到：服务就绪后注册数据动作', async () => {
    const { injected, registered, provideContextMenus } = await bootstrap()
    expect(registered.filter((row) => row.name === MENU_SLOT)).toHaveLength(0)

    const register = vi.fn(() => () => undefined)
    provideContextMenus({ register })

    expect(register).toHaveBeenCalledTimes(1)
    expect(registered.filter((row) => row.name === MENU_SLOT)).toHaveLength(0)
    expect(injected.filter((key) => key === 'contextMenu.icon')).toHaveLength(2)
  })

  it('探测通过后读一次 /capabilities：warm 与 purgeSelection 落到场景', async () => {
    await bootstrap(
      rawRemote({ capabilities: async () => ({ ok: true, value: { warm: false, purgeSelection: true } }) }),
    )
    expect(getDefaultClientScene().capabilities.warm()).toBe(false)
    expect(getDefaultClientScene().capabilities.purgeSelection()).toBe(true)
  })

  it('迟到的 layout 服务就绪后绑定到场景，工具回执直达入口按它就绪态工作', async () => {
    const env = await bootstrap()
    expect(getDefaultClientScene().panelNav.ready.get()).toBe(false)
    const selectPanel = vi.fn()
    env.provideLayout({ selectPanel })
    expect(getDefaultClientScene().panelNav.ready.get()).toBe(true)
    expect(getDefaultClientScene().panelNav.selectPanel(PANEL_ID)).toBe(true)
    expect(selectPanel).toHaveBeenCalledWith(PANEL_ID)
  })

  it('样式随激活装、随卸载摘：入口 effect 拥有 style 标签（工厂零副作用）', async () => {
    const env = await bootstrap()
    const selector = 'style[data-dsh-session-delete="dsh-session-delete"]'
    expect(document.head.querySelectorAll(selector)).toHaveLength(1)
    await env.disposeAll()
    expect(document.head.querySelectorAll(selector)).toHaveLength(0)
  })

  it('激活时只探测连通性，移入和撤销各提交一次', async () => {
    const apply = vi.fn(async (action: ApplyAction, ids: readonly string[]) => ({
      ok: true as const,
      value: okOutcomes(action, ids),
    }))
    const { registered, fetchCalls } = await bootstrap(rawRemote({ apply }))
    // 探测那一次：最便宜的在/不在
    expect(fetchCalls[0]).toEqual({
      path: `${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.ping.path}`,
      method: 'GET',
      body: {},
    })

    render(<Scene registered={registered} />)
    fireEvent.click(screen.getByRole('menuitem', { name: '移入回收站' }))
    await waitFor(() => expect(apply).toHaveBeenCalledWith('delete', ['session-a']))
    fireEvent.click(await screen.findByRole('button', { name: '撤销' }))
    await waitFor(() => expect(apply).toHaveBeenCalledWith('restore', ['a']))

    const posted = fetchCalls.filter((c) => c.method === 'POST')
    // 一段管所有动作：两次请求都打同一条路径，**动作住在 body 里**。
    expect(posted).toEqual([
      {
        path: `${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.apply.path}`,
        method: 'POST',
        body: { action: 'delete', ids: ['session-a'] },
      },
      {
        path: `${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.apply.path}`,
        method: 'POST',
        body: { action: 'restore', ids: ['a'], undoRevisions: [undoRevisionOf(ROW.id)] },
      },
    ])
  })

  // 真机（2026-10-21）：宿主客户端的常驻 Session 把 `removed` 粘住，`api-session/added` 不清它
  // ⇒ 恢复后输入框仍是「会话不可用」。删除当前主视图时关掉它（宿主归档也是这么做的），
  // 撤销恢复成功后等摘要落地再把会话重开（新实例 removed=false）。
  it('删除当前主视图 → 关掉它；撤销恢复 → 重开它', async () => {
    let selected: { sessionId?: string } = { sessionId: 'session-a' }
    const clearMain = vi.fn(() => {
      selected = {}
    })
    const openSession = vi.fn()
    const uiWorkspace = {
      selection: { getSnapshot: () => selected },
      sessions: { list: { getSnapshot: () => ({ byId: { 'session-a': {} } }) } },
      clearMain,
      openSession,
    }
    const apply = vi.fn(async (action: ApplyAction, ids: readonly string[]) => ({
      ok: true as const,
      value: okOutcomes(action, ids),
    }))
    const { registered } = await bootstrap(rawRemote({ apply }), 'up', uiWorkspace)
    render(<Scene registered={registered} />)

    fireEvent.click(screen.getByRole('menuitem', { name: '移入回收站' }))
    await waitFor(() => expect(clearMain).toHaveBeenCalledTimes(1))

    fireEvent.click(await screen.findByRole('button', { name: '撤销' }))
    await waitFor(() => expect(openSession).toHaveBeenCalledWith('session-a'))
  })

  // 批量移入回收站走另一条写入座位——同一条主视图收尾也要接上。

  // 宿主列表批量移入回收站的端到端形状：「⋯ → 多选」进入模式 → 行首勾选 → 浮条即执行。
  it('⋯ 多选 → 行首勾选 → 浮条即删 → 批量撤销横幅 → 撤销发一次批量 restore', async () => {
    const apply = vi.fn(async (action: ApplyAction, ids: readonly string[]) => ({
      ok: true as const,
      value: okOutcomes(action, ids),
    }))
    const { registered, fetchCalls } = await bootstrap(rawRemote({ apply }))
    render(<Scene registered={registered} />)
    fireEvent.click(screen.getByRole('menuitem', { name: '多选' }))
    expect(screen.getByText('已选 1 条')).toBeInTheDocument()
    const pickBox = screen.getByRole('checkbox', { name: '勾选「/code-review」以批量移入回收站' })
    expect(pickBox).toBeChecked()
    fireEvent.click(pickBox)
    expect(screen.getByText('点击会话行选择 · Shift 连选 · Esc 退出')).toBeInTheDocument()
    fireEvent.click(pickBox)
    // 浮条点击即移入回收站。
    fireEvent.click(await screen.findByRole('button', { name: '移入回收站 1 条' }))
    await waitFor(() => expect(apply).toHaveBeenCalledWith('delete', ['session-a']))
    expect(screen.getByText('1 条会话已移入回收站')).toBeInTheDocument()
    const posted = fetchCalls.filter((c) => c.method === 'POST').map((c) => (c.body as { action: string }).action)
    expect(posted).toContain('delete')
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await waitFor(() => expect(apply).toHaveBeenLastCalledWith('restore', ['a']))
  })

  // 真机反馈：删完在侧栏菜单里，中央的回收站面板**不切走再回来就不更新**（面板是挂载时取一次数）。
  // 这条端到端钉住"删除成功后清单立刻把它读出来"——两侧都是真的：真 apply 注册出来的组件 +
  // 真的场景实例与失效通告台。
  it('删除成功后回收站面板立刻刷新出那一条（不用切走再回来）', async () => {
    let rows: TrashEntryLike[] = []
    const list = vi.fn(async () => ({ ok: true, value: { rows, revision: 'l'.repeat(43) } }) as const)
    const { registered } = await bootstrap(
      rawRemote({
        list,
        apply: async (action) => {
          if (action === 'delete') rows = [ROW]
          return { ok: true as const, value: okOutcomes('delete', ['session-a']) }
        },
      }),
    )
    const panel = registered.find((row) => row.name === MAIN_SLOT)
    const Panel = panel?.component as SlotComponent
    render(
      <>
        <Scene registered={registered} />
        <Panel {...(panel?.inject?.() ?? {})} />
      </>,
    )
    expect(await screen.findByText('回收站是空的')).toBeInTheDocument()
    // 一次：面板挂载那一次（探测走 `/ping`，不再读清单——2026-10-17）
    expect(list).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('menuitem', { name: '移入回收站' }))

    // 第二次 = 删除成功后的那次重读（本轮修的就是它）
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('/code-review')).toBeInTheDocument()
    expect(screen.queryByText('回收站是空的')).not.toBeInTheDocument()
  })
})

// **探测在飞时插件可能已经被卸载**（宿主 HMR、条目销毁）。探测是一次往返（有 5s 上限，
// 但这道守卫不拿它当卸载信号），这段窗口仍可能跨过卸载；续拍再注册就是把贡献写进已销毁的
// 注册表。守卫钉在探测之前登记，探测回来后先看它——不是拿探测失败冒充卸载。
describe('激活前或探测期间插件被卸载', () => {
  it('激活时信号已中止，不发起探测', async () => {
    const env = await bootstrap(rawRemote(), 'up', undefined, { fiber: { signal: AbortSignal.abort() } })
    expect(env.fetchCalls).toEqual([])
    expect(env.injected).toEqual([])
    await env.disposeAll()
  })

  it.each(['ping', 'capabilities'] as const)(
    '%s 返回时 fiber 已开始卸载，清理前也不再注册或更新能力',
    async (stage) => {
      const controller = new AbortController()
      // 重启复用同一个 fiber，旧探测回来时，现场读取到的可能已是下一次激活的信号。
      const fiber = { signal: controller.signal }
      const restart = () => {
        controller.abort()
        fiber.signal = new AbortController().signal
      }
      const raw = rawRemote({
        ping: async () => {
          if (stage === 'ping') restart()
          return { ok: true, value: 'pong' }
        },
        capabilities: async () => {
          if (stage === 'capabilities') restart()
          return { ok: true, value: { warm: false } }
        },
      })
      const env = await bootstrap(raw, 'up', undefined, { fiber })
      expect(controller.signal.aborted).toBe(true)
      expect(env.fetchCalls).toHaveLength(stage === 'ping' ? 1 : 2)
      expect(env.aborted).toEqual([OFFICIAL_SESSION_DELETE_API_PREFIX + ROUTES[stage].path])
      expect(env.injected).toEqual([])
      expect(getDefaultClientScene().capabilities.warm()).toBeUndefined()
      await env.disposeAll()
    },
  )

  it('卸载时的探测失败不再报告通道故障', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = new AbortController()
    try {
      const raw = rawRemote({
        ping: async () => {
          controller.abort()
          throw new Error('aborted')
        },
      })
      const env = await bootstrap(raw, 'up', undefined, { fiber: { signal: controller.signal } })
      expect(env.fetchCalls).toHaveLength(1)
      expect(warn).not.toHaveBeenCalled()
      await env.disposeAll()
    } finally {
      warn.mockRestore()
    }
  })

  it('探测期间插件被卸载：后续不再注册任何槽位', async () => {
    let resolvePing!: (value: unknown) => void
    const pendingPing = new Promise((resolve) => {
      resolvePing = resolve
    })
    const env = await bootstrap(rawRemote({ ping: () => pendingPing as never }))
    // 探测还挂着：一条贡献都没有。
    expect(env.registered).toEqual([])
    await env.disposeAll()
    expect(env.aborted).toEqual([OFFICIAL_SESSION_DELETE_API_PREFIX + ROUTES.ping.path])
    resolvePing({ ok: true, value: 'pong' })
    await settle()
    expect(env.registered).toEqual([])
    expect(env.injected).toEqual([])
  })
})

// **探测不过 ⇒ 一个槽位贡献都不注册**（通道换了几版，这条形状不变）。
// 为什么必须如此：前端启动自检对「有客户端模块但没激活成功」走的是致命路径
// （`web boot: N entry did not activate` ⇒ 桌面壳 `reportFatal`，整个进程结束）。
// 前缀路由缺席时（Node 半没接线、宿主没起来）本插件就是"不存在"，不是一个能让外壳死掉的理由。
describe('取数通道探测不过（路由缺席态）', () => {
  /** 探测失败会 `console.warn` 留诊断；这一组只验入口不出现，别把警告刷进测试输出。 */
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('fetch 打不通（reject）：apply 正常返回、零抛错、一个槽位贡献都不注册', async () => {
    const { injected, registered } = await bootstrap(rawRemote(), 'throwing')
    expect(injected).toEqual([])
    expect(registered).toEqual([])
  })
})

describe('deps 装配：信封的失败支落到界面上的后果', () => {
  it('delete 回 { ok: false, error } 时原文上屏——不走「已移入回收站」那条成功路径', async () => {
    const { registered } = await bootstrap(
      rawRemote({
        apply: async () => ({ ok: false, error: { code: 'sessiondelete/live', message: '会话正在运行' } }) as const,
      }),
    )
    render(<Scene registered={registered} />)

    fireEvent.click(screen.getByRole('menuitem', { name: '移入回收站' }))

    expect(await screen.findByText(/会话正在运行/)).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByText(/已移入回收站/)).not.toBeInTheDocument()
  })

  it('list 回 { ok: false } 时原文摆上面板——不是空态、也不是 TypeError', async () => {
    const { seat } = await bootstrap(
      rawRemote({
        list: async () => ({ ok: false, error: { code: 'sessiondelete/io', message: '回收站清单损坏' } }),
      }),
    )
    const { Component, props } = seat(MAIN_SLOT)
    render(<Component {...props} />)

    expect(await screen.findByText(/回收站清单损坏/)).toBeInTheDocument()
    expect(screen.queryByText('回收站是空的')).not.toBeInTheDocument()
    expect(screen.queryByText('undefined')).not.toBeInTheDocument()
  })

  it('单条支展成裸值时撤销拿到真的条目 id（不是信封本体）', async () => {
    const apply = vi.fn(async (action: ApplyAction, ids: readonly string[]) => ({
      ok: true as const,
      value: okOutcomes(action, ids),
    }))
    const { registered } = await bootstrap(rawRemote({ apply }))
    render(<Scene registered={registered} />)
    fireEvent.click(screen.getByRole('menuitem', { name: '移入回收站' }))
    expect(await screen.findByText(/\/code-review 已移入回收站/)).toBeInTheDocument()

    // 展开前 `outcome.value` 是 `{ ok, value }`，拿 `.id` 会得到 undefined——撤销会去打 restore(undefined)。
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await waitFor(() => expect(apply).toHaveBeenCalledWith('restore', ['a']))
  })
})

describe('全局面板行（`sidebar.panellist` 的占用者）', () => {
  it('只出 glyph：按 owner 给的 size 画回收站图标；按钮、名字、选中态、折叠 tooltip 全归宿主', async () => {
    const { seat } = await bootstrap()
    const { Component, props } = seat(PANEL_SLOT)
    const { container } = render(<Component {...props} size={18} active />)

    const glyph = container.querySelector('svg')
    expect(glyph).not.toBeNull()
    expect(glyph?.getAttribute('width')).toBe('18')
    expect(glyph?.getAttribute('height')).toBe('18')
    // 行本体（宿主的 `<button class=panelRow>` + `.panelTitle` + Tooltip + aria-current）不归我们，
    // 所以这条贡献里一个按钮都不该有——有了就是又画了一行，与「插件/任务/小说」三行必然错位。
    expect(container.querySelector('button')).toBeNull()
    expect(screen.queryByText('回收站')).not.toBeInTheDocument()
  })
})

describe('中央面板（`main` 的占用者）', () => {
  it('迟到的检索命令跟随宿主改绑，仅在面板可检索时接管，卸载时撤销', async () => {
    const { seat, provideShortcuts, disposeAll } = await bootstrap()
    type Command = {
      id: string
      defaults: object
      resolve(ctx: { region: string; modal: string | null }): { status: 'pass' } | { status: 'handled'; run(): void }
    }
    const unregister = vi.fn()
    const unsubscribe = vi.fn()
    let commands: Command[] = []
    let listeners: (() => void)[] = []
    let conflicts: string[] = []
    provideShortcuts({
      register(command: Command) {
        commands = [command]
        return unregister
      },
      catalog: {
        getSnapshot: () => commands.map(({ id }) => ({ id, keys: ['⌘', 'J'], aria: 'Meta+J', issue: null, conflicts })),
        subscribe(listener: () => void) {
          listeners = [listener]
          return unsubscribe
        },
      },
    })
    const command = must(commands.at(0), '检索命令')
    expect(command.defaults).toEqual({})
    const page = { region: 'page', modal: null }
    expect(command.resolve(page).status).toBe('pass')
    const { Component, props } = seat(MAIN_SLOT)
    const view = render(<Component {...props} />)
    const input = await screen.findByRole('searchbox')
    expect(input).toHaveAttribute('aria-keyshortcuts', 'Meta+J')
    expect(command.resolve({ ...page, modal: 'other' }).status).toBe('pass')
    expect(command.resolve({ ...page, region: 'terminal' }).status).toBe('pass')
    const result = command.resolve(page)
    if (result.status !== 'handled') throw new Error('未接管检索')
    act(() => result.run())
    expect(input).toHaveFocus()
    conflicts = ['session.search']
    act(must(listeners.at(0), '目录监听'))
    await waitFor(() => expect(input).not.toHaveAttribute('aria-keyshortcuts'))
    fireEvent.click(screen.getByRole('button', { name: '维护' }))
    expect(command.resolve(page).status).toBe('pass')
    view.unmount()
    expect(command.resolve(page).status).toBe('pass')
    await disposeAll()
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(unregister).toHaveBeenCalledOnce()
  })

  it('渲染回收站清单本体：标题在、行读得到', async () => {
    const { seat } = await bootstrap()
    const { Component, props } = seat(MAIN_SLOT)
    render(<Component {...props} />)

    expect(await screen.findByText('/code-review')).toBeInTheDocument()
    expect(screen.getByText('回收站')).toBeInTheDocument()
  })

  function settingsForms() {
    const snapshot = { status: 'ready', writable: true, value: DEFAULT_CONFIG, revision: 0 }
    return {
      get: vi.fn(() => ({ getSnapshot: () => snapshot, subscribe: () => () => {}, mutate: vi.fn() })),
      describe: () => ({ getSnapshot: () => ({ error: null }), subscribe: () => () => {}, ensure: vi.fn() }),
    }
  }

  it('未提供 configForms 时保留文件指引，服务迟到和卸载都会更新当前权限页', async () => {
    const { seat, lateInject } = await bootstrap()
    const { Component, props } = seat(MAIN_SLOT)
    render(<Component {...props} />)
    await screen.findByText('/code-review')
    fireEvent.click(screen.getByRole('button', { name: '维护' }))
    fireEvent.click(screen.getByRole('button', { name: 'Agent 权限' }))
    expect(screen.getByText(/cordis\.patch\.yml/)).toBeInTheDocument()
    const pending = must(
      lateInject.find((row) => row.deps.includes('configForms')),
      '等待宿主设置',
    )
    const forms = settingsForms()
    let dispose = () => {}
    act(() => {
      pending.callback({
        get: () => forms,
        effect: (install: () => () => void) => {
          dispose = install()
        },
      })
    })
    expect(await screen.findByRole('switch')).toBeInTheDocument()
    expect(forms.get).toHaveBeenCalledWith('xrn1997-session-delete')
    act(() => dispose())
    expect(screen.getByText(/cordis\.patch\.yml/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
  })

  it('主面板「维护」档：切进维护零扫描且不读 config，点进左栏「可调项」才读一次', async () => {
    const { seat, fetchCalls, lateInject } = await bootstrap()
    const { Component, props } = seat(MAIN_SLOT)
    render(<Component {...props} />)

    expect(await screen.findByText('/code-review')).toBeInTheDocument()
    expect(fetchCalls.map((call) => call.path)).toEqual([
      `${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.ping.path}`,
      `${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.capabilities.path}`,
      `${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.list.path}`,
    ])

    fireEvent.click(screen.getByRole('button', { name: '维护' }))
    const nav = within(screen.getByRole('navigation', { name: '维护项目' }))
    expect(nav.getByRole('button', { name: '按条件移入回收站' })).toBeInTheDocument()
    expect(nav.getByRole('button', { name: '孤儿会话' })).toBeInTheDocument()
    expect(nav.getByRole('button', { name: '孤儿附件' })).toBeInTheDocument()
    expect(nav.getByRole('button', { name: '投影缓存' })).toBeInTheDocument()
    expect(nav.getByRole('button', { name: '可调项' })).toBeInTheDocument()
    // 左栏按用途分组，每个项目带一行提示与状态；提示不进可及名（按钮名仍是项目名），但视觉上随项目展示。
    expect(nav.getByText('批量操作')).toBeInTheDocument()
    expect(nav.getByText('检查与清理')).toBeInTheDocument()
    expect(nav.getByText('设置')).toBeInTheDocument()
    expect(nav.getByRole('button', { name: '孤儿会话' })).toHaveAttribute(
      'title',
      '父会话已不在会话列表或回收站里的子会话。检查只读，不会自动运行。',
    )
    expect(nav.getByText('缺少父会话的子会话')).toBeInTheDocument()
    expect(nav.getAllByText('未检查')).toHaveLength(3)
    expect(nav.getByText('未筛选')).toBeInTheDocument()
    expect(fetchCalls.map((call) => call.path)).toEqual([
      `${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.ping.path}`,
      `${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.capabilities.path}`,
      `${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.list.path}`,
    ])

    const forms = settingsForms()
    const pending = must(
      lateInject.find((row) => row.deps.includes('configForms')),
      '等待宿主设置',
    )
    pending.callback({ get: () => forms })
    expect(forms.get).not.toHaveBeenCalled()
    fireEvent.click(nav.getByRole('button', { name: '可调项' }))
    expect(forms.get).toHaveBeenCalledOnce()
    expect(await screen.findByLabelText('孤儿附件预览条数')).toBeInTheDocument()
    expect(fetchCalls.map((call) => call.path)).toEqual([
      `${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.ping.path}`,
      `${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.capabilities.path}`,
      `${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.list.path}`,
    ])
  })
})

it('浏览器入口只要求宿主提供 slots', () => {
  expect(requiredServices).toEqual(['slots'])
})
