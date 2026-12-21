/**
 * 侧栏面板列表里的「回收站」行（`sidebar.panellist` 的占用者）：**glyph + 拖放投放标记**。
 * 行本体由宿主 `PanelRow` 画（名字来自注册元数据：宿主 `syncPanels` 的 `label`）：
 * 这里不能有按钮、文字或角标，多画一样这一行就与其它三行错位。
 *
 * 拖放（宿主行命中规则见 `ADR-0071`）：
 * 4 态 × `sourceOk` 两档、拒收是动效不是状态、全链红色。高亮与命中都认**整块面板行**——行本体是
 * 宿主 DOM，收口在 document 捕获监听（只读宿主节点与拖拽载荷，不改
 * 宿主节点）；状态投影成 span 上的 `data-dst-*` attr，`layout-overlay.css` 的 `:has` 规则
 * 把红色画在宿主行上。可删性靠三件事说话：图标开合（可删 = 开盖「张嘴等吞」）、胶囊文案、
 * drop 动效（吞入回弹 vs 抖动拒收）。胶囊 portal 到 body、fixed 锚在行下缘并按视口边界收口。
 *
 * 拖放语义（issue #9；即执行口径统一见 `ADR-0072`）：宿主会话行的原生拖拽把 session id 写进 `text/plain`
 * （宿主 `Rows.tsx` 的 `onDragStart`），drop 判定归 `trash-drop.ts`；单条/整集走既有写入座位
 * （无确认框、成功发撤销横幅、在飞由闸挡回）；运行中的行 dropBlocked 抖动拒收、写入被拒播同一动效，
 * 两者均把原因交给裸失败提示——「删不动」只有一套视觉。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { zhTranslate, type Translate } from '../../lib/copy.js'
import { useBusyGate, deleteSessionFromMenu, deleteSessionsFromBatch, type BusyGate } from '../write/index.js'
import { createDropTargetMachine, type DropTargetEvent, type DropTargetView } from './drop-machine.js'
import { pickableRowOf, registeredHostRowOf } from '../../state/host-rows.js'
import type { OneShotDeps } from '../../api/remote.js'
import { useLatest } from '../../state/value-store.js'
import { shrinkPicksToFailures } from '../../state/batch-selection-store.js'
import { resolveDropPlan, type DropPlan } from './trash-drop.js'
import { formatBatchFailureReasons, publishFailureNotice } from '../../state/undo-notices.js'
import { useClientScene, type ClientScene } from '../../scene.js'
import { clampInline, fitBlock } from '../../ui/anchor-fit.js'
import { IconTrashOpen, IconTrashOutlineRegular } from '../../ui/icons.js'

/** 宿主 `SidebarPanelIconOwnerProps`：请求的方形边长；`deps`/`t` 由 `deps+t` 注入面给。 */
export interface TrashPanelIconProps {
  // 槽位宿主显式传 undefined（`{ size }: { size?: number }` 直转）：props 面可选即含 undefined。
  size?: number | undefined
  active?: boolean
  /** 拖放移入回收站的写入链；glyph 本身不读它。 */
  deps: OneShotDeps
  /** 文案（缺省 = 内置 zh，见 `copy.ts`）。 */
  t?: Translate
}

/** 拒收胶囊自灭时长（1600ms）。 */
const SHAKE_HOLD_MS = 1600
const PILL_EDGE_MARGIN = 12
const PILL_GAP = 8

/** drop 落地：已收窄到可删分支（`single` / `batch`），把座位回执喂回状态机；写入被拒不许静默。 */
function runDrop(
  deps: OneShotDeps,
  gate: BusyGate,
  plan: Extract<DropPlan, { kind: 'single' | 'batch' }>,
  settle: (event: DropTargetEvent, text?: string) => void,
  scene: ClientScene,
): void {
  const rejectUnhandled = (error: unknown): void => {
    const message = error instanceof Error && error.message !== '' ? error.message : String(error)
    publishFailureNotice(message, scene)
    settle('writeRejected', message)
  }
  if (plan.kind === 'batch') {
    const submittedIds = plan.items.map((item) => item.sessionId)
    void deleteSessionsFromBatch(deps, submittedIds, gate, undefined, undefined, scene).then((run) => {
      if (run.kind === 'blocked') {
        settle('settled')
        return
      }
      shrinkPicksToFailures([...run.value.keys()], submittedIds)
      const text = formatBatchFailureReasons(run.value)
      if (text === undefined) {
        settle('settled')
        return
      }
      settle('writeRejected', text)
    }, rejectUnhandled)
    return
  }
  void deleteSessionFromMenu(deps, { sessionId: plan.item.sessionId, title: plan.item.title }, gate, scene).then(
    (run) => {
      if (run.kind === 'blocked') {
        settle('settled')
        return
      }
      if (run.value === null) {
        settle('settled')
        return
      }
      publishFailureNotice(run.value, scene)
      settle('writeRejected', run.value)
    },
    rejectUnhandled,
  )
}

export function TrashPanelIcon({ size = 16, deps, t = zhTranslate }: TrashPanelIconProps) {
  const scene = useClientScene()
  const gate = useBusyGate()
  const depsRef = useLatest(deps)
  const gateRef = useLatest(gate)
  const sceneRef = useLatest(scene)
  const tRef = useLatest(t)
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  const pillRef = useRef<HTMLDivElement | null>(null)
  const machineRef = useRef(createDropTargetMachine())
  const shakeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const unmountedRef = useRef(false)
  const [view, setView] = useState<DropTargetView>(() => machineRef.current.view())
  /** 胶囊锚点：宿主行下缘中央（dragover 时随行位移刷新）。 */
  const [anchor, setAnchor] = useState<{ left: number; top: number; bottom: number } | null>(null)

  useEffect(() => {
    unmountedRef.current = false
    const machine = machineRef.current
    const clearShakeTimer = (): void => {
      if (shakeTimer.current === null) return
      clearTimeout(shakeTimer.current)
      shakeTimer.current = null
    }
    const dispatch = (event: DropTargetEvent, info?: { ok?: boolean; text?: string }): boolean => {
      const ran = machine.send(event, info)
      if (ran && !unmountedRef.current) setView(machine.view())
      return ran
    }
    const armShakeEnd = (): void => {
      clearShakeTimer()
      shakeTimer.current = setTimeout(() => {
        shakeTimer.current = null
        dispatch('shakeEnd')
      }, SHAKE_HOLD_MS)
    }
    const settle = (event: DropTargetEvent, text?: string): void => {
      dispatch(event, text === undefined ? undefined : { text })
      if (event === 'writeRejected') armShakeEnd()
    }
    /** 命中判定：事件落在**含本标记**的那个宿主面板行按钮里（整块栏目任意位置都算）。 */
    const rowOf = (target: EventTarget | null): HTMLElement | null => {
      if (!(target instanceof Element)) return null
      const row = target.closest('button')
      return row !== null && wrapRef.current !== null && row.contains(wrapRef.current) ? row : null
    }
    let cachedRowRect: { readonly row: Element; readonly rect: DOMRect } | null = null
    const invalidateRect = (): void => {
      cachedRowRect = null
    }
    const onDragStart = (event: DragEvent): void => {
      cachedRowRect = null
      // 只有已登记的宿主会话行起拖才启动状态机；未登记节点与文字拖动不亮框。可删性此刻判（live 不可删）。
      const src = event.target instanceof Element ? event.target.closest('[data-row-key^="session:"]') : null
      if (src === null) return
      const sessionId = (src.getAttribute('data-row-key') ?? '').slice('session:'.length)
      if (sessionId === '' || registeredHostRowOf(sessionId) === undefined) return
      clearShakeTimer()
      dispatch('dragStart', { ok: pickableRowOf(sessionId) !== undefined })
    }
    const onDragStartBubble = (event: DragEvent): void => {
      // 若宿主自己在冒泡阶段阻止了拖动，浏览器不会发 dragend；此处立刻收起高亮。
      if (!event.defaultPrevented) return
      const state = machine.view().state
      if (state === 'armed' || state === 'over') dispatch('dragEnd')
    }
    const onDragEnd = (): void => {
      cachedRowRect = null
      dispatch('dragEnd')
    }
    const onDragOver = (event: DragEvent): void => {
      const row = rowOf(event.target)
      if (row === null || machine.view().state === 'idle') return
      event.preventDefault()
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move'
      dispatch('dragEnter')
      const rect = cachedRowRect?.row === row ? cachedRowRect.rect : row.getBoundingClientRect()
      cachedRowRect = { row, rect }
      setAnchor((current) => {
        const next = { left: rect.left + rect.width / 2, top: rect.top, bottom: rect.bottom }
        return current !== null &&
          current.left === next.left &&
          current.top === next.top &&
          current.bottom === next.bottom
          ? current
          : next
      })
    }
    const onDragLeave = (event: DragEvent): void => {
      const row = rowOf(event.target)
      if (row === null) return
      // dragleave 在 svg 子元素间会抖：只有 relatedTarget 真的离开本行才算。
      if (event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return
      cachedRowRect = null
      dispatch('dragLeave')
    }
    const onDrop = (event: DragEvent): void => {
      const row = rowOf(event.target)
      if (row === null || machine.view().state === 'idle') return
      cachedRowRect = null
      event.preventDefault()
      event.stopPropagation()
      const payload = event.dataTransfer?.getData('text/plain') ?? ''
      const plan = resolveDropPlan(payload)
      if (plan.kind === 'ignore') return
      if (plan.kind === 'refuse-live') {
        const reason = tRef.current('drop.refuseLive')
        publishFailureNotice(reason, sceneRef.current)
        settle('dropBlocked', reason)
        armShakeEnd()
        return
      }
      // dropOk 是唯一入口态转移；闸挡回（已在飞）时 send 返回 false，第二趟 drop 不再发座位。
      if (!dispatch('dropOk')) return
      runDrop(depsRef.current, gateRef.current, plan, settle, sceneRef.current)
    }
    // 捕获阶段收口五类拖放事件，不碰点击；另挂冒泡 dragstart 接住宿主取消拖动。deps/gate/t 走 useLatest，
    // 避免 gate 忙闲切换重渲染取消 1.6s 拒收定时器。
    document.addEventListener('dragstart', onDragStart, true)
    document.addEventListener('dragstart', onDragStartBubble, false)
    document.addEventListener('dragend', onDragEnd, true)
    document.addEventListener('dragover', onDragOver, true)
    document.addEventListener('dragleave', onDragLeave, true)
    document.addEventListener('drop', onDrop, true)
    window.addEventListener('scroll', invalidateRect, true)
    window.addEventListener('resize', invalidateRect)
    return () => {
      unmountedRef.current = true
      document.removeEventListener('dragstart', onDragStart, true)
      document.removeEventListener('dragstart', onDragStartBubble, false)
      document.removeEventListener('dragend', onDragEnd, true)
      document.removeEventListener('dragover', onDragOver, true)
      document.removeEventListener('dragleave', onDragLeave, true)
      document.removeEventListener('drop', onDrop, true)
      window.removeEventListener('scroll', invalidateRect, true)
      window.removeEventListener('resize', invalidateRect)
      clearShakeTimer()
    }
  }, [depsRef, gateRef, tRef, sceneRef])

  const openInvite = view.sourceOk && (view.state === 'over' || view.state === 'committing')
  const pillText = view.shake
    ? view.shakeText
    : view.state === 'over'
      ? view.sourceOk
        ? t('drop.release')
        : t('drop.refuseLive')
      : view.state === 'committing'
        ? t('drop.deleting')
        : null

  useLayoutEffect(() => {
    const el = pillRef.current
    if (pillText === null || anchor === null || el === null) return
    const rect = el.getBoundingClientRect()
    // 翻转与夹边同 Tooltip 一份数学（`ui/anchor-fit.ts`）：胶囊平移到自己的中心，所以落点要回加半个宽。
    const block = fitBlock({
      anchorTop: anchor.top,
      anchorBottom: anchor.bottom,
      blockSize: rect.height,
      preferred: 'bottom',
      gap: PILL_GAP,
      edgeMargin: PILL_EDGE_MARGIN,
      viewportBlockSize: window.innerHeight,
    })
    el.style.left = `${clampInline(anchor.left, rect.width, PILL_EDGE_MARGIN, window.innerWidth) + rect.width / 2}px`
    el.style.top = `${block.placement === 'top' ? block.boundary - rect.height : block.boundary}px`
  }, [pillText, anchor])

  return (
    <span
      ref={wrapRef}
      data-dsh-session-delete="trash-drop"
      data-dst-state={view.state}
      data-dst-ok={view.sourceOk ? 'true' : 'false'}
      data-dst-shake={view.shake ? 'true' : undefined}
      style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}
    >
      <span data-dst-icon={openInvite ? 'open' : 'closed'} style={{ display: 'inline-flex' }}>
        {openInvite ? <IconTrashOpen size={size} /> : <IconTrashOutlineRegular size={size} />}
      </span>
      {pillText === null || anchor === null
        ? null
        : createPortal(
            <div
              ref={pillRef}
              className="sd-drop-pill"
              role="status"
              style={{ left: anchor.left, top: anchor.bottom + PILL_GAP }}
            >
              {pillText}
            </div>,
            document.body,
          )}
    </span>
  )
}
