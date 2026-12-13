/**
 * 客户端快照 store 的唯一实现：**订阅 / 通告归 zustand**（`zustand/vanilla` 的 store + React 侧
 * `useStore`），本文件只保留业务语义与三件派生工具。
 *
 * 为什么用 zustand（不手写自定义 store 订阅脚手架）：
 * 订阅 / 退订 / 批量通告 / React 绑定这些语义都该由库承担；本仓只写「值 + 递增 seq」这层业务形状。
 * 每份现场都是**每场景一份实例**（`scene.ts` 装配，ADR-0067 不翻，测试每例换新）：zustand 在这里是
 * 实例化原语，不是全局单例——不建模块级 store、不引 `zustand/middleware`。
 *
 * 对外语义（`tests/client/state/value-store.test.ts` 钉住）：
 * - `set` / `update` 用 `Object.is` 判变，同引用不发通告；
 * - `publish` 每次递增本实例 seq 且**总是**通告（seq 是重挂载 key，不是版本号）；seq 住闭包，
 *   不进 React 快照，所以「同值再 publish」照样通告而界面不重渲；
 * - `reset` 回初值并把 seq 清零；值本来就在初值时不通告；
 * - `use()` 走 zustand 的 `useStore`，不再手写 `useSyncExternalStore`。
 */
import { useLayoutEffect, useRef } from 'react'
import { useStore } from 'zustand'
import { createStore as createVanillaStore } from 'zustand/vanilla'

/** zustand 里承载快照的那一格；seq 故意不在状态里（见文件头）。 */
interface ValueState<T> {
  readonly value: T
}

export interface ClientStore<T> {
  get(): T
  set(next: T): void
  update(next: (current: T) => T): boolean
  /** 以本次递增的 seq 造新值并通告（值没变也通告）；`make` 回的值**必须把 seq 带上**，订阅方靠它重挂载。 */
  publish(make: (seq: number) => T): void
  subscribe(listener: () => void): () => void
  use(): T
  useSelector<U>(selector: (value: T) => U): U
  reset(): void
}

export function createStore<T>(initial: T): ClientStore<T> {
  const api = createVanillaStore<ValueState<T>>(() => ({ value: initial }))
  /** 本实例的重挂载序号：只给 `publish` 用，`set` / `update` 不占号。 */
  let seq = 0

  return {
    get(): T {
      return api.getState().value
    },
    set(next: T): void {
      if (Object.is(next, api.getState().value)) return
      api.setState({ value: next })
    },
    update(next: (current: T) => T): boolean {
      const current = api.getState().value
      const candidate = next(current)
      if (Object.is(candidate, current)) return false
      api.setState({ value: candidate })
      return true
    },
    publish(make: (seq: number) => T): void {
      seq += 1
      // 每次都是新状态对象 ⇒ zustand 必然通告；值相同也发，React 侧按选择器结果不重渲。
      api.setState({ value: make(seq) })
    },
    subscribe(listener: () => void): () => void {
      return api.subscribe(listener)
    },
    use(): T {
      return useStore(api, (state) => state.value)
    },
    useSelector<U>(selector: (value: T) => U): U {
      return useStore(api, (state) => selector(state.value))
    },
    reset(): void {
      seq = 0
      if (Object.is(initial, api.getState().value)) return
      api.setState({ value: initial })
    },
  }
}

/** 懒读快照：`get()` 只在脏了时调用 `read()`，干净时回同一个引用（React snapshot 契约）。 */
export interface LazyStore<T> {
  /** 属性声明：`get` / `subscribe` 会被摘下来直接交给 `useSyncExternalStore`；方法简写会给隐式 `this`，触发 `unbound-method` 误报。 */
  get: () => T
  invalidate: () => void
  subscribe: (listener: () => void) => () => void
}

export function createLazyStore<T>(initial: T, read: () => T): LazyStore<T> {
  // 订阅面交给 zustand：状态里只放一个版本号，真正的快照仍住闭包（读发生在 `get()`，不在 state 里）。
  const api = createVanillaStore<{ readonly version: number }>(() => ({ version: 0 }))
  let cached = initial
  let dirty = true
  let subscribers = 0

  return {
    get: (): T => {
      if (!dirty) return cached
      cached = read()
      dirty = false
      return cached
    },
    invalidate: (): void => {
      dirty = true
      api.setState((state) => ({ version: state.version + 1 }))
    },
    subscribe: (listener: () => void): (() => void) => {
      // 只在从「无人订阅」重新挂上来时标脏：有订阅者在场时外部变更已由 `invalidate` 通告过，不然会白多一次重读。
      if (subscribers === 0) dirty = true
      subscribers += 1
      const off = api.subscribe(listener)
      return () => {
        subscribers -= 1
        off()
        // 没人订阅时缓存不再自证新鲜（外部源可能在无订阅期间变过）：下次挂载首帧先重读。
        if (subscribers === 0) dirty = true
      }
    },
  }
}

/** 最新票句柄：异步读落地前问 `ticket.current`，旧读不会盖掉新状态；只拥有 compare-and-set，防抖/轮询/焦点策略仍归调用方。
 *  组件里取同一枚句柄用 `useState(createLatestWins)`，不要 `useMemo`：React 允许丢缓存，丢了就是两张各自记数的票台。 */
export interface LatestWinsTicket {
  readonly current: boolean
}

export interface LatestWins {
  issue(): LatestWinsTicket
  invalidate(): void
}

export function createLatestWins(): LatestWins {
  let seq = 0
  return {
    issue(): LatestWinsTicket {
      const token = ++seq
      return {
        get current(): boolean {
          return token === seq
        },
      }
    },
    invalidate(): void {
      seq += 1
    },
  }
}

/** 引用归一：回调只经这份 ref 读最新值，身份恒稳、可进 effect 依赖（layout 阶段写回：既遵守渲染期只读约定，又保证同帧后续 layout effect 与事件处理都能直接读到最新输入）。
 *  别在调用方再手写「useRef + 每渲染写回」（issue #8 第 3 条）。 */
export function useLatest<T>(value: T): { readonly current: T } {
  const ref = useRef(value)
  useLayoutEffect(() => {
    ref.current = value
  })
  return ref
}
