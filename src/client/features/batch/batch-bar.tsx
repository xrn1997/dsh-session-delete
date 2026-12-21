/**
 * 批量移入回收站的紧凑胶囊浮条：**多选模式内常驻**（0 条也渲染），汇总「已选 N 条」+「含 K 个子会话」，
 * 点击计数即可展开按屏幕视觉顺序排列的可滚动清单。K 是勾选防抖 300ms 后的一次批量 count（`/apply` 的
 * action:count），带最新票守卫；读数与它对应的名单绑在一起存，对不上就整句不说（不拿旧读数求新名单的和）。
 * 整行点击守卫与多选态快捷键（Esc / Ctrl+A / Delete）也挂在这棵常驻宿主上；浮条住 `shell.overlay`。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { fetchCounts } from './batch-select.js'
import { useBusyGate, deleteSessionsFromBatch } from '../write/index.js'
import { useClientScene } from '../../scene.js'
import { zhTranslate, type Translate } from '../../lib/copy.js'
import {
  areAllVisibleRowsSelected,
  orderPicksVisually,
  selectAllVisible,
  useSelectionRowClickGuard,
} from './batch-pick.js'
import { useVisibleSelectableRows } from '../../state/host-rows.js'
import type { OneShotDeps } from '../../api/remote.js'
import {
  clearPicks,
  exitSelection,
  getPicks,
  shrinkPicksToFailures,
  togglePick,
  useSelection,
  useSkippedLiveNotice,
} from '../../state/batch-selection-store.js'
import { createLatestWins } from '../../state/value-store.js'
import { Button } from '../../ui/Button.js'
import { IconChevronDownOutlineRegular, IconCloseOutlineRegular } from '../../ui/icons.js'
import { isEditableTarget, keyHint, selectionKeyIntent, withKeyHint } from '../../ui/selection-keys.js'
import { hasTopLayer } from '../../ui/top-layer.js'
import { Tooltip } from '../../ui/Tooltip.js'

/** 勾选变化后到发问之间的等待：连勾十条不该发十次 count。 */
const COUNT_DEBOUNCE_MS = 300
/** Shift 连选跳过运行中行时的短暂提示时长。 */
const SKIPPED_TOAST_MS = 3000

/** 一次计数读数与它对应的**那一份名单**：两者必须同进同退，旧读数不许当成新名单的合计。 */
interface CountSnapshot {
  readonly ids: readonly string[]
  readonly counts: ReadonlyMap<string, number>
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const wanted = new Set(left)
  return right.every((id) => wanted.has(id))
}

export function BatchBar({ deps, t = zhTranslate }: { deps: OneShotDeps; t?: Translate }): ReactElement | null {
  const { selecting, picks } = useSelection()
  const gate = useBusyGate()
  const scene = useClientScene()
  useSelectionRowClickGuard()
  // 浮条常驻，但行快照只在多选态订阅：模式外每次行登记都不该把它叫醒（可见行登记住 `host-rows.ts`）。
  const visibleRows = useVisibleSelectableRows(selecting)
  const skippedLive = useSkippedLiveNotice()
  const [visibleSkipped, setVisibleSkipped] = useState<number | null>(null)
  const [snapshot, setSnapshot] = useState<CountSnapshot | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [latest] = useState(createLatestWins)

  useEffect(() => {
    if (!selecting) {
      latest.invalidate()
      return
    }
    const ids = picks.map((item) => item.sessionId)
    const ticket = latest.issue()
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void fetchCounts(deps, ids, controller.signal).then((result) => {
        if (ticket.current) setSnapshot(result === null ? null : { ids, counts: result })
      })
    }, COUNT_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
      // 卸载 / 换名单时在飞响应一并作废：迟到的 count 不许落地。
      latest.invalidate()
    }
  }, [deps, latest, picks, selecting])

  // 退出模式或名单清空后清单回到收起态；下次进来不沿用上一批的展开记忆。
  useEffect(() => {
    if (!selecting || picks.length === 0) setExpanded(false)
  }, [selecting, picks.length])

  // Shift 连选跳过运行中行时短暂提示。
  useEffect(() => {
    if (!selecting || skippedLive.seq === 0 || skippedLive.count === 0) return
    setVisibleSkipped(skippedLive.count)
    const timer = setTimeout(() => {
      setVisibleSkipped(null)
    }, SKIPPED_TOAST_MS)
    return () => clearTimeout(timer)
  }, [selecting, skippedLive.seq, skippedLive.count])

  // 退出多选时清空跳过提示。
  useEffect(() => {
    if (!selecting) setVisibleSkipped(null)
  }, [selecting])

  const allPicked = areAllVisibleRowsSelected(visibleRows, picks)
  const moveToTrash = useCallback(async (): Promise<void> => {
    const submittedIds = getPicks().map((item) => item.sessionId)
    if (submittedIds.length === 0) return
    const run = await deleteSessionsFromBatch(deps, submittedIds, gate, undefined, undefined, scene)
    if (run.kind === 'blocked') return
    shrinkPicksToFailures([...run.value.keys()], submittedIds)
  }, [deps, gate, scene])

  // 只接侧栏会话、浮条和无焦点时的按键。冒泡到 window 时，面板和浮层已经有机会先处理。
  useEffect(() => {
    if (!selecting) return
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target
      if (event.defaultPrevented || isEditableTarget(target)) return
      const intent = selectionKeyIntent(event)
      if (intent === null || intent === 'alt' || hasTopLayer(document)) return
      if (
        target instanceof Element &&
        target !== document.body &&
        target !== document.documentElement &&
        target.closest(
          '[data-row-key^="session:"], [data-dsh-session-delete="batch-bar"], [data-dsh-session-delete="batch-pick"]',
        ) === null
      )
        return
      event.preventDefault()
      if (event.repeat) return
      if (intent === 'exit') {
        exitSelection()
        return
      }
      if (gate.busy) return
      if (intent === 'all') {
        if (allPicked) clearPicks()
        else selectAllVisible()
        return
      }
      void moveToTrash()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [selecting, allPicked, gate.busy, moveToTrash])

  if (!selecting) return null
  const pickedIds = picks.map((item) => item.sessionId)
  const counted = snapshot !== null && sameIds(snapshot.ids, pickedIds) ? snapshot : null
  const kids = counted === null ? null : pickedIds.reduce((sum, id) => sum + (counted.counts.get(id) ?? 0), 0)
  const orderedPicks = expanded ? orderPicksVisually(picks) : picks
  const selectAllLabel = allPicked
    ? t('batch.bar.selectNone')
    : visibleRows.length > 0
      ? t('batch.bar.selectAllVisible', { n: visibleRows.length })
      : t('batch.bar.selectAll')

  return (
    <div className="sd-batch-bar" data-dsh-session-delete="batch-bar">
      {expanded && picks.length > 0 ? (
        <>
          <div className="sd-batch-bar-list-head">
            <span>{t('batch.bar.count', { n: picks.length })}</span>
            {kids !== null && kids > 0 ? <span>{t('batch.bar.kids', { k: kids })}</span> : null}
          </div>
          <ul className="sd-batch-bar-list">
            {orderedPicks.map((item) => {
              const title = item.title === '' ? t('common.untitled') : item.title
              const rowKids = counted?.counts.get(item.sessionId) ?? 0
              return (
                <li className="sd-batch-bar-item" key={item.sessionId}>
                  <span className="sd-batch-bar-title" title={item.title === '' ? undefined : item.title}>
                    {title}
                  </span>
                  {rowKids > 0 ? (
                    <span className="sd-batch-bar-meta">{t('trash.row.subagents', { n: rowKids })}</span>
                  ) : null}
                  <button
                    type="button"
                    className="sd-batch-bar-remove"
                    aria-label={t('batch.bar.remove', { title })}
                    disabled={gate.busy}
                    onClick={() => togglePick(item)}
                  >
                    <IconCloseOutlineRegular size={12} />
                  </button>
                </li>
              )
            })}
          </ul>
        </>
      ) : null}
      <div className="sd-batch-bar-main">
        <Tooltip label={withKeyHint(t('list.select.exit'), 'exit')} side="top" portal>
          <button
            type="button"
            className="sd-icon-btn sd-batch-bar-exit"
            aria-label={t('list.select.exit')}
            onClick={exitSelection}
          >
            <IconCloseOutlineRegular size={14} />
          </button>
        </Tooltip>
        <span className="sd-batch-bar-sep" aria-hidden="true" />
        {picks.length === 0 ? (
          <span className="sd-batch-bar-hint">{t('batch.bar.pickHint')}</span>
        ) : (
          <button
            type="button"
            className="sd-batch-bar-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
          >
            <span>{t('batch.bar.count', { n: picks.length })}</span>
            {kids !== null && kids > 0 ? (
              <span className="sd-batch-bar-kids">· {t('batch.bar.kids', { k: kids })}</span>
            ) : null}
            <span className="sd-batch-bar-chevron" data-open={expanded ? 'true' : undefined} aria-hidden="true">
              <IconChevronDownOutlineRegular size={12} />
            </span>
          </button>
        )}
        {visibleSkipped !== null ? (
          <span className="sd-batch-bar-skipped" role="status">
            {t('batch.bar.skippedLive', { k: visibleSkipped })}
          </span>
        ) : null}
        <Tooltip label={keyHint('all')} side="top" portal>
          <Button variant="outline" size="sm" disabled={gate.busy} onClick={allPicked ? clearPicks : selectAllVisible}>
            {selectAllLabel}
          </Button>
        </Tooltip>
        <Tooltip label={keyHint('run')} side="top" portal disabled={picks.length === 0 || gate.busy}>
          <span>
            <Button
              variant="primary"
              size="sm"
              disabled={picks.length === 0 || gate.busy}
              onClick={() => {
                void moveToTrash()
              }}
            >
              {gate.busy ? (
                <>
                  <span className="sd-spinner" aria-hidden="true" />
                  {t('progress.action.delete')}
                </>
              ) : (
                t('batch.run', { n: picks.length })
              )}
            </Button>
          </span>
        </Tooltip>
      </div>
    </div>
  )
}
