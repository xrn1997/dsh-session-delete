/**
 * 归档窗口补读的编排：只对**当前渲染窗口**里的冷行发 `/row-titles`，一块一个请求、串行续发；
 * 同一 id 本次挂载内只问一次（`requested`），旧宿主 `available:false` 与失败都不重问。
 *
 * 晚到的结果**按 id 合并**、不整窗作废：补的是「某一行缺标题」这个按 id 的事实，窗口变了也不影响它；
 * 只有请求节奏受窗口影响（一次只跑一块）。无轮询、无定时器——只有窗口变化 / 回包落地推动下一块。
 */
import { useEffect, useRef, useState } from 'react'
import { ROW_TITLES_MAX_IDS, type ArchiveRowWire } from '../../../shared/wire.js'
import type { SessionDeleteRemote } from '../../api/remote.js'
import { nextFillChunk, type ArchiveTitlePatch } from './archive-titles.js'

export interface ArchiveFillProps {
  readonly deps: Pick<SessionDeleteRemote, 'rowTitles'>
  /** 归档档活动；不活动一块都不发（默认档是回收站）。 */
  readonly active: boolean
  /** 当前渲染窗口（`selection.ordered`）。 */
  readonly rows: readonly ArchiveRowWire[]
  readonly titles: ReadonlyMap<string, ArchiveTitlePatch>
  readonly mergeTitles: (patch: ReadonlyMap<string, ArchiveTitlePatch>) => void
}

export function useArchiveFill({ deps, active, rows, titles, mergeTitles }: ArchiveFillProps): void {
  const requested = useRef(new Set<string>())
  const inFlight = useRef<{ controller: AbortController; ids: readonly string[] } | null>(null)
  /** 每趟结束推进一格，保证「回包落地 → 再算下一块」不依赖别的状态变化。 */
  const [tick, setTick] = useState(0)

  // 列表扩窗沿用在飞块。离开面板才取消，重新进入时允许重试被取消的行。
  useEffect(
    () => () => {
      const pending = inFlight.current
      if (!pending) return
      inFlight.current = null
      pending.controller.abort()
      for (const id of pending.ids) requested.current.delete(id)
    },
    [active],
  )

  useEffect(() => {
    if (!active || inFlight.current) return
    const chunk = nextFillChunk(rows, titles, requested.current, ROW_TITLES_MAX_IDS)
    if (chunk.length === 0) return
    for (const id of chunk) requested.current.add(id)
    const controller = new AbortController()
    inFlight.current = { controller, ids: chunk }
    void (async () => {
      try {
        const outcome = await deps.rowTitles(chunk, controller.signal)
        if (controller.signal.aborted || !outcome.ok || !outcome.value.available) return
        const patch = new Map<string, ArchiveTitlePatch>()
        for (const row of outcome.value.rows) {
          patch.set(row.sessionId, {
            title: row.title,
            ...(row.label === undefined ? {} : { label: row.label }),
          })
        }
        if (patch.size > 0) mergeTitles(patch)
      } catch {
        // 通道直接抛（不是失败信封）也只是一块没补上：这些 id 已进 `requested`，本次挂载不再重问，
        // 行保持「未命名」兜底。不吞成 unhandledRejection——真机要求控制台零 error。
      } finally {
        if (inFlight.current?.controller === controller) {
          inFlight.current = null
          setTick((n) => n + 1)
        }
      }
    })()
  }, [active, rows, titles, deps, mergeTitles, tick])
}
