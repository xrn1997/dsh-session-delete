/**
 * 维护卡一段维护的**泛型状态机**：报告 / 失败 / 中性提示 / 第二回执 / 确认框 / 在飞档位 / 最新票 /
 * 清完必重查。孤儿会话、孤儿附件与投影缓存是这台机器按前缀各抄一份的三段，这里收成一台（ADR-0099）。
 * 三条承重规矩：**没有自动扫描**（不挂 effect、没有定时器）；**读不到就说读不到**（失败不折成"没发现"）；
 * **清理后必重查**，回执句子等重查赢了才落地——顺序反了，重查成功会清掉旧提示、把这一趟的后果吞掉。
 * 时序是机器的实现：`afterClean` 的 `preset` 在必发重查前摆，`plan` 在重查赢了之后摆，输家两处都不落地。
 * 不变量由构造保证：开框只有 `openPreview()`、收框只有 `cancel()`；动作不包 `useCallback`（只被点击触发）。
 */
import { useEffect, useReducer, useRef, useState } from 'react'
import { assertNever } from '../../../shared/assert-never.js'
import type { RemoteOutcome } from '../../api/remote.js'
import { createLatestWins } from '../../state/value-store.js'

/** 一段在飞的动作：检查只读，清理会写。状态行靠它分开说「检查中…」与「清理中…」；`null` = 空闲。 */
export type MaintenancePhase = 'scanning' | 'cleaning'

/** 检查的落地面：失败句由各段自己拼（`text`），机器只负责在赢票之后把它摆上屏。 */
export type MaintenanceScanOutcome<R> =
  | { readonly ok: true; readonly value: R }
  | { readonly ok: false; readonly text: string }

/** 一段维护交给界面的全部：四份读数、一个确认框、一档忙碌，加四个动作。 */
export interface MaintenanceSectionView<R> {
  /** `null` = 还没检查（或上一次检查失败——失败在 `failure` 单独一格，不折成零条）。 */
  readonly report: R | null
  readonly failure: string | null
  /** 「这一组已经不在」/ 上一趟清理的回执——不是失败：单独一条中性提示。 */
  readonly notice: string | null
  /** 同一次清理顺带产生的第二份回执（如孤儿会话清理顺手清掉的图片副本）；下一次检查赢了自然收掉。 */
  readonly secondaryNotice: string | null
  readonly confirm: boolean
  readonly phase: MaintenancePhase | null
  /** 段自己给的忙碌（在飞即忙），不再作为 prop 传递。 */
  readonly busy: boolean
  /** 从未出过读数、没有失败与回执、也不在飞：空态只在这时出现，判据由机器给，各段不各自再算一份。 */
  readonly idle: boolean
  /** 手动检查（也是失败块的重试）。 */
  scan: () => Promise<void>
  /** 唯一开门：先清旧失败与旧提示再开确认框。 */
  openPreview: () => void
  /** 清完必重查；回执句子由 config 拼。 */
  clean: () => Promise<void>
  /** 只收确认框，不碰提示 / 失败。 */
  cancel: () => void
}

/** `afterClean` 拼出的这一趟要摆的句子；**缺席的格子表示"不碰"**（重查刚摆上的状态保持原样）。 */
export interface MaintenanceSettlePlan {
  readonly notice?: string | null
  readonly failure?: string | null
  readonly secondaryNotice?: string | null
}

/** `afterClean` 的一次判读、两处用途：机器决定各自什么时候落地。 */
export interface MaintenanceAfterClean<R> {
  /** 必发重查起飞前先摆的读数（清理成功后旧报告不再可信时用）；缺席 = 不动。 */
  readonly preset?: R
  /** 重查赢了之后摆的句子；缺席 = 不碰。 */
  readonly plan?: MaintenanceSettlePlan
}

export interface MaintenanceSectionConfig<R, C> {
  /** 手动检查（也是失败块的重试）。交回的已是落地面——通道直接给 `RemoteOutcome`，不会抛。 */
  scan(): Promise<MaintenanceScanOutcome<R>>
  /** 清理写动作；入参是点击那一刻的报告（清理输入由各段自己点名）。报告没活可干时同步回 `null`：
   *  不发请求、只收确认框——"没活"的判据各段不同。交回落地面、不抛；`C` 是这一段的回执形状。 */
  clean(report: R): Promise<RemoteOutcome<C>> | null
  /** 清理落地后的**一次**判读：`preset` 交给必发重查前的读数位，`plan` 等重查赢了再摆。`report` 是这一趟
   *  点击那一刻的报告——回执要按请求名单逐条判读，段自己存名单会在两趟交错时判错。本回调必须无副作用
   *  （只算、不 set）：输赢未定时它已经被调用，副作用会落到输家身上。 */
  afterClean(outcome: RemoteOutcome<C>, report: R): MaintenanceAfterClean<R>
}

type ReportSlot<R> =
  | { readonly kind: 'empty' }
  | { readonly kind: 'ready'; readonly value: R; readonly confirm: boolean }
  | { readonly kind: 'failed'; readonly message: string }

interface MaintenanceState<R> {
  readonly reportSlot: ReportSlot<R>
  readonly failureOverride: string | null
  readonly notice: string | null
  readonly secondaryNotice: string | null
  readonly phase: MaintenancePhase | null
}

type MaintenanceAction<R> =
  | { readonly type: 'phase-start'; readonly phase: MaintenancePhase }
  | { readonly type: 'phase-end' }
  | { readonly type: 'scan-ok'; readonly value: R }
  | { readonly type: 'scan-failed'; readonly message: string }
  | { readonly type: 'clean-start' }
  | { readonly type: 'clean-preset'; readonly report: R }
  | { readonly type: 'clean-close-confirm' }
  | { readonly type: 'clean-plan'; readonly plan: MaintenanceSettlePlan }
  | { readonly type: 'open-preview' }
  | { readonly type: 'cancel' }

function reduceMaintenance<R>(state: MaintenanceState<R>, action: MaintenanceAction<R>): MaintenanceState<R> {
  switch (action.type) {
    case 'phase-start':
      return { ...state, phase: action.phase }
    case 'phase-end':
      return { ...state, phase: null }
    case 'scan-ok':
      return {
        ...state,
        reportSlot: { kind: 'ready', value: action.value, confirm: false },
        failureOverride: null,
        notice: null,
        secondaryNotice: null,
      }
    case 'scan-failed':
      return {
        ...state,
        reportSlot: { kind: 'failed', message: action.message },
        failureOverride: null,
        notice: null,
        secondaryNotice: null,
      }
    case 'clean-start':
      return {
        ...state,
        phase: 'cleaning',
        failureOverride: null,
        notice: null,
        secondaryNotice: null,
      }
    case 'clean-close-confirm':
      return state.reportSlot.kind === 'ready'
        ? { ...state, reportSlot: { ...state.reportSlot, confirm: false } }
        : state
    case 'clean-preset':
      return {
        ...state,
        reportSlot: { kind: 'ready', value: action.report, confirm: false },
      }
    case 'clean-plan':
      return {
        ...state,
        notice: action.plan.notice !== undefined ? action.plan.notice : state.notice,
        failureOverride: action.plan.failure !== undefined ? action.plan.failure : state.failureOverride,
        secondaryNotice:
          action.plan.secondaryNotice !== undefined ? action.plan.secondaryNotice : state.secondaryNotice,
      }
    case 'open-preview':
      if (state.reportSlot.kind !== 'ready') return state
      return {
        ...state,
        failureOverride: null,
        notice: null,
        secondaryNotice: null,
        reportSlot: { ...state.reportSlot, confirm: true },
      }
    case 'cancel':
      return state.reportSlot.kind === 'ready'
        ? { ...state, reportSlot: { ...state.reportSlot, confirm: false } }
        : state
    default:
      return assertNever(action, 'MaintenanceAction')
  }
}

export function useMaintenanceSection<R, C>(config: MaintenanceSectionConfig<R, C>): MaintenanceSectionView<R> {
  const [state, dispatch] = useReducer(reduceMaintenance<R>, {
    reportSlot: { kind: 'empty' },
    failureOverride: null,
    notice: null,
    secondaryNotice: null,
    phase: null,
  })
  const [latest] = useState(createLatestWins)
  const cleaningRef = useRef(false)
  const mountedRef = useRef(true)
  const isMounted = () => mountedRef.current

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  /** 一次检查（不碰 phase），回这张票是否仍是赢家：输家什么都不落地，**不许替赢家清 `phase`**——
   *  提前清会在赢家还在飞时把界面摆成空闲。 */
  async function rescan(): Promise<boolean> {
    const ticket = latest.issue()
    // config 交回的已经是落地面（通道直接给 `RemoteOutcome`、不会抛），这里不再包一层。
    const outcome = await config.scan()
    if (!mountedRef.current || !ticket.current) return false
    // 新一次检查是新的只读快照：旧失败、旧提示与上一趟的第二回执一起收掉，不冒充这一次的读数。
    if (outcome.ok) {
      dispatch({ type: 'scan-ok', value: outcome.value })
    } else {
      dispatch({ type: 'scan-failed', message: outcome.text })
    }
    return true
  }

  async function scan(): Promise<void> {
    if (cleaningRef.current) return
    dispatch({ type: 'phase-start', phase: 'scanning' })
    const ticket = latest.issue()
    try {
      const outcome = await config.scan()
      if (!mountedRef.current || !ticket.current) return
      if (outcome.ok) {
        dispatch({ type: 'scan-ok', value: outcome.value })
      } else {
        dispatch({ type: 'scan-failed', message: outcome.text })
      }
      dispatch({ type: 'phase-end' })
    } catch (error) {
      if (mountedRef.current && ticket.current) {
        dispatch({
          type: 'scan-failed',
          message: error instanceof Error ? error.message : String(error),
        })
        dispatch({ type: 'phase-end' })
      }
    }
  }

  const report = state.reportSlot.kind === 'ready' ? state.reportSlot.value : null
  const confirm = state.reportSlot.kind === 'ready' && state.reportSlot.confirm
  const baseFailure = state.reportSlot.kind === 'failed' ? state.reportSlot.message : null
  const failure = state.failureOverride ?? baseFailure

  async function clean(): Promise<void> {
    if (cleaningRef.current) return
    const before = state.reportSlot.kind === 'ready' ? state.reportSlot.value : null
    if (before === null) {
      dispatch({ type: 'clean-close-confirm' })
      return
    }
    cleaningRef.current = true
    try {
      const pending = config.clean(before)
      if (pending === null) {
        // 没活可干：不发请求、只收框；phase 一档都没进过，界面从头到尾是空闲。
        dispatch({ type: 'clean-close-confirm' })
        return
      }
      dispatch({ type: 'clean-start' })
      const outcome = await pending
      if (!mountedRef.current) return
      dispatch({ type: 'clean-close-confirm' })
      // 一次判读、两处落地：preset 赶在重查起飞前，plan 等重查赢了再摆。
      const { preset, plan } = config.afterClean(outcome, before)
      if (preset !== undefined) dispatch({ type: 'clean-preset', report: preset })
      const current = await rescan()
      if (!isMounted() || !current) return
      // 重查先落地：它会在成功时清掉旧提示；这一趟的后果必须在它之后才摆。
      if (plan !== undefined) dispatch({ type: 'clean-plan', plan })
      dispatch({ type: 'phase-end' })
    } catch (error) {
      if (mountedRef.current) {
        // 异常路径也把确认框收掉，别让它滞留在屏幕上。
        dispatch({ type: 'clean-close-confirm' })
        dispatch({
          type: 'clean-plan',
          plan: { failure: error instanceof Error ? error.message : String(error) },
        })
        dispatch({ type: 'phase-end' })
      }
    } finally {
      cleaningRef.current = false
    }
  }

  function openPreview(): void {
    dispatch({ type: 'open-preview' })
  }

  function cancel(): void {
    dispatch({ type: 'cancel' })
  }

  return {
    report,
    failure,
    notice: state.notice,
    secondaryNotice: state.secondaryNotice,
    confirm,
    phase: state.phase,
    busy: state.phase !== null,
    idle:
      report === null &&
      failure === null &&
      state.notice === null &&
      state.secondaryNotice === null &&
      state.phase === null,
    scan,
    openPreview,
    clean,
    cancel,
  }
}
