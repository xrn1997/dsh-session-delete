/**
 * 菜单「移入回收站」的常驻动作宿主（挂 `shell.overlay`，不画界面）：
 * - 按 `handledRef` 认同一个请求对象引用，挡住 React StrictMode 对同一请求的二次 effect；
 * - 按 `inFlightRef` 维护跨 tick 的单会话单飞，同一会话在飞时再点菜单不发第二趟写；
 * - 错误兜底 + finally 清请求，防止 unhandled rejection 或请求悬挂。
 *
 * 请求现场与类型住 `state/delete-action.ts`（现场属于场景层）；这一层只认领请求、跑写链、清场。
 */
import { useEffect, useRef } from 'react'
import type { OneShotDeps } from '../../api/remote.js'
import { useLatest } from '../../state/value-store.js'
import { useClientScene } from '../../scene.js'
import { useDeleteActionRequest, type DeleteActionRequest } from '../../state/delete-action.js'
import type { BusyGate } from './busy-gate.js'
import { deleteSessionFromMenu } from './write-seats.js'

export function DeleteActionHost({ deps }: { deps: OneShotDeps }): null {
  const current = useDeleteActionRequest()
  const scene = useClientScene()
  const depsRef = useLatest(deps)
  const handledRef = useRef<DeleteActionRequest | null>(null)
  const inFlightRef = useRef(new Set<string>())

  useEffect(() => {
    if (current === null || handledRef.current === current) return
    handledRef.current = current
    const request = current
    const around: BusyGate['around'] = async (task) => {
      if (inFlightRef.current.has(request.sessionId)) return { kind: 'blocked' }
      inFlightRef.current.add(request.sessionId)
      try {
        return { kind: 'ran', value: await task() }
      } finally {
        inFlightRef.current.delete(request.sessionId)
      }
    }
    void (async () => {
      try {
        const run = await deleteSessionFromMenu(depsRef.current, request, { around })
        if (run.kind === 'blocked') return
        if (run.value !== null) scene.undo.publishFailure(run.value)
      } catch (error: unknown) {
        const message = error instanceof Error && error.message !== '' ? error.message : String(error)
        scene.undo.publishFailure(message)
      } finally {
        scene.deleteAction.clear(request)
      }
    })()
  }, [current, depsRef, scene])

  return null
}
