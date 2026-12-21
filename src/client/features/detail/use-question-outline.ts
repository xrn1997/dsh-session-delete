/**
 * 提问目录的读侧编排：当前那句（跟着正文滚动走）、点一条之后的补页循环，以及落位那一下的滚动。
 * 四条判据：**跳转不是一次请求**（从尾往前逐页补直到进窗，上限 `JUMP_PAGE_LIMIT`；补页的滚动补偿只在
 * `use-detail-pager` 一个主人）；**落位不画高亮框**（整行套环在正文里是一个大白框）；
 * **当前那句只在已加载的块里找**；**换主体就收手**（跳转账的基线属于起跳那条，`prompts` 身份一变作废）。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { TrashDetailBlockWire, TrashDetailPromptWire } from '../../../shared/wire.js'
import { createStore, type ClientStore } from '../../state/value-store.js'
import { cssEscape } from '../../ui/css-escape.js'

/** 一次跳转最多连续补多少页（每页 30 块）：防「点最老那句」把一次点击变成几十个串行请求。 */
export const JUMP_PAGE_LIMIT = 20

/** 跳转落位时目标行离滚动容器顶的距离（px）：标题区已固定在滚动容器外，正文只需自身顶留白。 */
export const JUMP_SCROLL_MARGIN_PX = 18

/** 滚动容器顶往下这么多像素内算「这一句已经在顶上」（按 68px 的落位口径）。
 *  `update()` 若在目标那一行 `break`，当前这句会被判给上一句。 */
export const ACTIVE_EDGE_PX = 68

export type OutlineNotice = 'tooFar'

export interface OutlineHandle {
  /** 当前那句的可订阅单元：正文滚动只通知订阅它的目录组件，不把详情帧 / 面板根拖进重渲染。 */
  readonly activeId: ClientStore<string | null>
  readonly busyId: string | null
  readonly notice: OutlineNotice | null
  /** 点一条：已加载直接滚过去，没加载就补页到它进窗。 */
  readonly jump: (id: string) => void
}

interface QuestionOutlineInput {
  readonly prompts: readonly TrashDetailPromptWire[] | null
  readonly blocks: readonly TrashDetailBlockWire[]
  readonly olderCursor: number | null
  readonly loadingOlder: boolean
  /** 更早一页读失败的原文：补页循环据此收账，不然会一直等一个不会来的下一页。 */
  readonly olderFailure: string | null
  readonly onLoadOlder: () => void
  readonly scrollRef: RefObject<HTMLDivElement | null>
  /** 详情栏这一刻在不在 DOM 里：宽档常驻，窄档下钻后才画。ref 不是 state——下钻时 `scrollRef.current`
   *  才补上而 `prompts` / `blocks` 没变，只靠 ref 会漏挂滚动监听。 */
  readonly paneMounted: boolean
  /** 详情保持期：目录跟着上一条的帧顶住，但不再接受跳转（也不续页）。 */
  readonly disabled?: boolean
}

interface JumpState {
  id: string
  blocks: number
  pages: number
  sawLoading: boolean
  /** 起跳那一刻的 `prompts` 身份：换主体时它先于本 effect 变掉（清场的 passive effect 跑在 layout 之后）。 */
  prompts: readonly TrashDetailPromptWire[] | null
}

export function useQuestionOutline({
  prompts,
  blocks,
  olderCursor,
  loadingOlder,
  olderFailure,
  onLoadOlder,
  scrollRef,
  paneMounted,
  disabled = false,
}: QuestionOutlineInput): OutlineHandle {
  const [activeIdStore] = useState(() => createStore<string | null>(null))
  const [busyId, setBusyId] = useState<string | null>(null)
  const [notice, setNotice] = useState<OutlineNotice | null>(null)
  const jumpState = useRef<JumpState | null>(null)
  /** 显式跳转落到的那句：在读者自己滚动之前一直算当前句。
   *  底边 clamp / 短会话里「最后一句可见的提问」会把刚点的目标顶掉（点完被告知落在别处比不亮更糟）。 */
  const pinnedId = useRef<string | null>(null)

  /** 滚到那句：只对齐，不画落地框（与宿主同一条，判据住文件头注）。块由详情按 `data-block-id` 标出；用原生 CSS.escape 防引号/括号注入。 */
  const reveal = useCallback(
    (id: string): void => {
      const container = scrollRef.current
      if (container === null) return
      const node = container.querySelector<HTMLElement>(`[data-block-id="${cssEscape(id)}"]`)
      if (node === null) return
      // jsdom 没有 scrollIntoView；浏览器里 `scroll-margin-top` 给正文顶留白（标题区已在滚动容器外）。
      if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'start' })
      pinnedId.current = id
      activeIdStore.set(id)
    },
    [scrollRef, activeIdStore],
  )

  const jump = useCallback(
    (id: string): void => {
      if (disabled) return
      setNotice(null)
      if (blocks.some((block) => block.id === id)) {
        jumpState.current = null
        setBusyId(null)
        reveal(id)
        return
      }
      // 游标已经到顶还不在这段窗口里：索引与账本对不上（只可能在外部把日志换掉时发生），收手不报错。
      if (olderCursor === null) return
      jumpState.current = { id, blocks: blocks.length, pages: 0, sawLoading: false, prompts }
      setBusyId(id)
      onLoadOlder()
    },
    [blocks, disabled, olderCursor, onLoadOlder, prompts, reveal],
  )

  // 补页循环：每落一页看目标进窗没有；没进窗就续一页，直到进窗 / 游标耗尽 / 到上限 / 读失败。
  // **这里不补滚动位置**——prepend 的补偿只有 `use-detail-pager` 一个主人。
  useLayoutEffect(() => {
    const pending = jumpState.current
    if (pending === null) return
    // 换主体了：这一趟的块数基线属于上一条，拿去补新主体的帧只会把画面推飞；补页请求也不该替新主体发。
    if (pending.prompts !== prompts) {
      jumpState.current = null
      setBusyId(null)
      return
    }
    if (blocks.some((block) => block.id === pending.id)) {
      jumpState.current = null
      setBusyId(null)
      reveal(pending.id)
      return
    }
    if (loadingOlder) pending.sawLoading = true
    if (blocks.length === pending.blocks) {
      // 块数没长：这一页还在飞，或落地但没带来新块（失败、游标到顶、或整页为 0 新块结束）：必须收手避免 busyId 永挂。
      if (!loadingOlder && (olderFailure !== null || pending.sawLoading || olderCursor === null)) {
        jumpState.current = null
        setBusyId(null)
      }
      return
    }
    pending.blocks = blocks.length
    pending.sawLoading = false
    if (olderCursor === null) {
      jumpState.current = null
      setBusyId(null)
      return
    }
    if (pending.pages >= JUMP_PAGE_LIMIT) {
      jumpState.current = null
      setBusyId(null)
      setNotice('tooFar')
      return
    }
    pending.pages += 1
    onLoadOlder()
  }, [blocks, olderCursor, loadingOlder, olderFailure, onLoadOlder, prompts, reveal])

  // 当前那句：正文滚到哪儿，就选最后一句已经滚过视口顶的提问；已滚到底时目标可能被 clamp 在
  // 让位线之下，那一拍取最后一句仍可见的提问（见 `update` 里的 `atBottom`）。
  useEffect(() => {
    const element = scrollRef.current
    if (!paneMounted || element === null || prompts === null || prompts.length === 0) {
      activeIdStore.set(null)
      return
    }
    const ids = new Set(prompts.map((prompt) => prompt.id))
    // 缓存本页已挂载的提问 DOM 节点（只在 blocks/prompts/paneMounted 变化时重扫），避免每次 rAF 滚动都跑 querySelectorAll。
    const trackedNodes: Array<{ readonly id: string; readonly node: HTMLElement }> = []
    for (const node of element.querySelectorAll<HTMLElement>('[data-block-id]')) {
      const id = node.dataset['blockId']
      if (id !== undefined && ids.has(id)) trackedNodes.push({ id, node })
    }
    let frame = 0
    const update = (): void => {
      frame = 0
      // 跳转刚落地：目标句就是当前句，直到读者自己滚动（wheel / 触摸 / 拖滚动条 / 翻页键）。
      if (pinnedId.current !== null) {
        activeIdStore.update((prev) => (prev === pinnedId.current ? prev : pinnedId.current))
        return
      }
      const box = element.getBoundingClientRect()
      const edge = box.top + ACTIVE_EDGE_PX
      /** 已滚到底且内容真的溢出。目标句靠近页尾时 `scrollIntoView` 会被底边 clamp、停不到
       *  让位线之上；那一拍仍应把它认成当前句（点完就被告知落在别处比不亮更糟）。 */
      const atBottom =
        element.scrollHeight > element.clientHeight + 1 &&
        element.scrollTop + element.clientHeight >= element.scrollHeight - 1
      const viewportBottom = box.top + element.clientHeight
      let current: string | null = null
      for (const { id, node } of trackedNodes) {
        const top = node.getBoundingClientRect().top
        if (top <= edge) {
          current = id
          continue
        }
        // 只在「已到底」时接受让位线之下的刻度：取最后一个仍可见的提问（读者读到的是它）。
        // 否则仍按让位线截断——列表中段的目标不能因为后面还有可见刻度而被提前选中。
        if (!atBottom || top >= viewportBottom) break
        current = id
      }
      // 还没滚过让位线（短会话 / 刚打开的第一屏）：把**最早加载的那句**认成当前句——
      // 读者正看着它，目录不该在点第一句之前一条也不亮（cc-switch 的目录同样默认亮第一轮）。
      if (current === null && trackedNodes.length > 0) current = trackedNodes[0]?.id ?? null
      activeIdStore.update((prev) => (prev === current ? prev : current))
    }
    const onScroll = (): void => {
      if (frame !== 0) return
      if (typeof requestAnimationFrame !== 'function') {
        update()
        return
      }
      frame = requestAnimationFrame(update)
    }
    /** 读者自己动了滚动：解掉跳转的钉子，之后仍按让位线算当前句。 */
    const releasePin = (): void => {
      pinnedId.current = null
    }
    element.addEventListener('scroll', onScroll, { passive: true })
    element.addEventListener('wheel', releasePin, { passive: true })
    element.addEventListener('touchstart', releasePin, { passive: true })
    element.addEventListener('pointerdown', releasePin, { passive: true })
    window.addEventListener('keydown', releasePin)
    update()
    return () => {
      element.removeEventListener('scroll', onScroll)
      element.removeEventListener('wheel', releasePin)
      element.removeEventListener('touchstart', releasePin)
      element.removeEventListener('pointerdown', releasePin)
      window.removeEventListener('keydown', releasePin)
      if (frame !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
    }
  }, [scrollRef, prompts, blocks, paneMounted, activeIdStore])

  // 换主体（孩子视图 / 换选中）：这一条的分页现场整份作废。**layout 阶段**清：下一条命中账本时
  // 目录不卸载，passive 再清会让新主体首帧带上一条的当前句 / 补页现场 / 「太远」提示。
  useLayoutEffect(() => {
    jumpState.current = null
    pinnedId.current = null
    setBusyId(null)
    setNotice(null)
    activeIdStore.set(null)
  }, [prompts, activeIdStore])

  // 详情保持期整条目录禁用：在飞的补页不再续页（请求本身撤不回，但不继续多补）。
  useLayoutEffect(() => {
    if (!disabled) return
    jumpState.current = null
    setBusyId(null)
    setNotice(null)
  }, [disabled])

  return useMemo<OutlineHandle>(
    () => ({ activeId: activeIdStore, busyId, notice, jump }),
    [activeIdStore, busyId, notice, jump],
  )
}
