/**
 * 主视图收尾回归。事故 2026-10-21（v0.3.0）：「删除当前正打开的会话」后对话停在「会话不可用」，
 * 点撤销不重开；2026-11-04（v0.6.0）改成等宿主摘要落地再重开。判据：删的若是当前视图就关掉并记住，
 * 撤销后摘要一落地就重开且只开一次，等不到就放弃（行还在，可手动点开）。
 */
import { describe, expect, it, vi } from 'vitest'
import type { ClientContextLike } from '../../../../src/client/lib/context.js'
import { afterDelete, afterRestore, bindMainView, resetMainView } from '../../../../src/client/state/main-view.js'

function ctxWith(ui: unknown): ClientContextLike {
  return { slots: {} as never, get: (name: string) => (name === 'uiWorkspace' ? ui : undefined) }
}

/** 假 snapshot store：`notify()` 表达「宿主摘要落地」。 */
function listStore(getById: () => Record<string, unknown>) {
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => ({ byId: getById() }),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    notify: () => {
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

describe('删除当前视图会话再撤销 · main-view 收尾', () => {
  // 2026-10-21 · 删除当前会话后撤销不重开，停在「会话不可用」；判据：摘要落地后只重开一次。
  it('移入回收站关掉当前对话；撤销后摘要落地才重开，且只开一次', () => {
    vi.useFakeTimers()
    try {
      resetMainView()
      let selected: { sessionId?: string } = { sessionId: 'session-a' }
      let byId: Record<string, unknown> = {}
      const list = listStore(() => byId)
      const clearMain = vi.fn(() => {
        selected = {}
      })
      const openSession = vi.fn()
      bindMainView(
        ctxWith({
          selection: { getSnapshot: () => selected },
          sessions: { list },
          clearMain,
          openSession,
        }),
      )

      // 把当前视图会话移入回收站：关掉对话，记住「这一条是我们关的」。
      afterDelete(['session-a'])
      expect(clearMain).toHaveBeenCalledTimes(1)
      // 撤销：摘要还没落地 ⇒ 不能拿不存在的目标去 openSession（宿主会抛 unknown session）。
      afterRestore(['session-a'])
      expect(openSession).not.toHaveBeenCalled()
      // 摘要落地 ⇒ 重开一次；重复 notify 不再重开。
      byId = { 'session-a': {} }
      list.notify()
      list.notify()
      expect(openSession).toHaveBeenCalledTimes(1)
      expect(openSession).toHaveBeenCalledWith('session-a')
    } finally {
      vi.useRealTimers()
    }
  })

  // 2026-10-21 · 摘要一直不落地时轮询 / 留订阅；判据：2 秒放弃、不留订阅、不误开。
  it('等不到摘要落地 ⇒ 2 秒放弃这次重开，不轮询、不留订阅', () => {
    vi.useFakeTimers()
    try {
      resetMainView()
      const list = listStore(() => ({}))
      const openSession = vi.fn()
      bindMainView(
        ctxWith({
          selection: { getSnapshot: () => ({ sessionId: 'session-a' }) },
          sessions: { list },
          clearMain: () => {},
          openSession,
        }),
      )
      afterDelete(['session-a'])
      afterRestore(['session-a'])
      vi.advanceTimersByTime(2000)
      expect(openSession).not.toHaveBeenCalled()
      expect(list.listenerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
