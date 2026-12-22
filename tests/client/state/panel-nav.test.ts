import { describe, expect, it, vi } from 'vitest'
import { createPanelNavScene } from '../../../src/client/state/panel-nav.js'
import type { ClientContextLike } from '../../../src/client/lib/context.js'

function ctxWith(layout: unknown, getThrows = false): ClientContextLike {
  return {
    get: (name: string) => {
      if (getThrows) throw new Error('blocked')
      return name === 'layout' ? layout : undefined
    },
  } as unknown as ClientContextLike
}

describe('panel-nav 桥', () => {
  it('绑定立刻命中 layout 时标记就绪并转交 selectPanel', () => {
    const selectPanel = vi.fn()
    const scene = createPanelNavScene()
    scene.bind(ctxWith({ selectPanel }))
    expect(scene.ready.get()).toBe(true)
    expect(scene.selectPanel('panel')).toBe(true)
    expect(selectPanel).toHaveBeenCalledWith('panel')
  })

  it('迟到服务经 ctx.inject 就绪；形状不符或宿主抛错安静回 false', () => {
    let late: ((child: ClientContextLike) => unknown) | undefined
    const selectPanel = vi.fn()
    const ctx = {
      get: () => undefined,
      inject: (_deps: readonly string[], callback: (child: ClientContextLike) => unknown) => {
        late = callback
      },
    } as unknown as ClientContextLike
    const scene = createPanelNavScene()
    scene.bind(ctx)
    expect(scene.ready.get()).toBe(false)
    expect(scene.selectPanel('panel')).toBe(false)
    late?.({ get: (name: string) => (name === 'layout' ? { selectPanel } : undefined) } as unknown as ClientContextLike)
    expect(scene.ready.get()).toBe(true)
    expect(scene.selectPanel('panel')).toBe(true)
    expect(selectPanel).toHaveBeenCalledWith('panel')

    const throwing = createPanelNavScene()
    throwing.bind(
      ctxWith({
        selectPanel: () => {
          throw new Error('not registered')
        },
      }),
    )
    expect(throwing.selectPanel('missing')).toBe(false)
    expect(throwing.ready.get()).toBe(false)
  })

  it('layout 服务自身卸载时随子作用域撤回旧桥，旧清理不误清换代后的新实例', () => {
    const cleanups: (() => void)[] = []
    const makeChild = (selectPanel: (panelId: string | null) => void): ClientContextLike =>
      ({
        get: (name: string) => (name === 'layout' ? { selectPanel } : undefined),
        effect: (execute: () => unknown) => {
          const dispose = execute()
          if (typeof dispose === 'function') cleanups.push(dispose as () => void)
        },
      }) as unknown as ClientContextLike

    let injectCb: ((child: ClientContextLike) => unknown) | undefined
    const root = {
      get: () => undefined,
      inject: (_deps: readonly string[], cb: (child: ClientContextLike) => unknown) => {
        injectCb = cb
      },
    } as unknown as ClientContextLike

    const scene = createPanelNavScene()
    scene.bind(root)
    const first = vi.fn()
    const second = vi.fn()
    injectCb?.(makeChild(first))
    expect(scene.ready.get()).toBe(true)

    injectCb?.(makeChild(second))
    expect(cleanups).toHaveLength(2)
    // 旧实例先清理：当前已指向新实例，不误清。
    cleanups[0]?.()
    expect(scene.ready.get()).toBe(true)
    expect(scene.selectPanel('panel')).toBe(true)
    expect(second).toHaveBeenCalledWith('panel')
    expect(first).not.toHaveBeenCalled()

    // 当前实例卸载：ready 撤回，不再转交旧控制器。
    cleanups[1]?.()
    expect(scene.ready.get()).toBe(false)
  })

  it('服务缺席、get 抛错与新绑定缺 layout 都退回未就绪', () => {
    const scene = createPanelNavScene()
    scene.bind(ctxWith({ selectPanel: vi.fn() }))
    expect(scene.ready.get()).toBe(true)
    scene.bind(ctxWith(undefined))
    expect(scene.ready.get()).toBe(false)
    expect(scene.selectPanel('panel')).toBe(false)
    scene.bind(ctxWith(undefined, true))
    expect(scene.ready.get()).toBe(false)
    scene.reset()
    expect(scene.ready.get()).toBe(false)
  })
})
