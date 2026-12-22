/**
 * 回收站面板的「待导入清单码」接线：订阅场景里工具回执投递的码，向服务端重验并重读清单，
 * 再决定直接进入「仅看已选」还是打开 `PurgeSelectionDialog` 让用户确认。
 *
 * 判据：**不凭客户端历史回执直接勾选**（清单码必须经 `/purge-selection` 重验）；**写锁优先**
 * （`busy` 期间不起查，已查完也等写锁释放后再落地）；**整批有效且当前没有其他勾选**才直接进入
 * 多选并清检索；已过期 / 部分失效 / 已有其他勾选一律落到预填对话框，不静默覆盖或无声失败。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PurgeSelectionWire } from '../../../shared/wire.js'
import type { SessionDeleteRemote, TrashEntryLike } from '../../api/remote.js'
import type { Translate } from '../../lib/copy.js'
import { useClientScene } from '../../scene.js'
import { useLatest } from '../../state/value-store.js'
import { lookupPurgeSelection, type PurgeSelectionSeed } from './purge-selection-dialog.js'
import type { TrashQuery } from './use-trash-query.js'

export interface PendingPurgeImportSeed extends PurgeSelectionSeed {
  readonly token: number
}

interface PendingLookup {
  readonly token: number
  readonly code: string
  readonly result: PurgeSelectionWire | null
  readonly error: string
}

export interface PendingPurgeImportInput {
  readonly deps: Pick<SessionDeleteRemote, 'purgeSelection'>
  readonly query: Pick<TrashQuery, 'list' | 'refreshing' | 'reload'>
  readonly rows: ReadonlyMap<string, TrashEntryLike>
  readonly busy: boolean
  readonly checkedCount: number
  readonly onSearchClear: () => void
  readonly onSelect: (ids: readonly string[], code: string) => void
  readonly t: Translate
}

export interface PendingPurgeImportHandle {
  readonly open: boolean
  readonly seed: PendingPurgeImportSeed | null
  readonly openManual: () => void
  readonly close: () => void
}

export function usePendingPurgeImport({
  deps,
  query,
  rows,
  busy,
  checkedCount,
  onSearchClear,
  onSelect,
  t,
}: PendingPurgeImportInput): PendingPurgeImportHandle {
  const scene = useClientScene()
  const pending = scene.pendingPurgeImport.use()
  const [open, setOpen] = useState(false)
  const [seed, setSeed] = useState<PendingPurgeImportSeed | null>(null)
  const [lookup, setLookup] = useState<PendingLookup | null>(null)
  const startedRef = useRef<number | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const [mountGen] = useState(() => ({ gen: 0 }))
  const latest = useLatest({ deps, query, t, onSearchClear, onSelect, scene })

  // 开始查码：写锁在飞时不抢跑；同一票号只起一趟。清理不随 busy 变化销毁在飞请求，
  // 否则 busy 一闪就会把已发出的查码悄悄掐断且不会重试。
  useEffect(() => {
    if (pending === null) {
      startedRef.current = null
      return
    }
    if (busy || startedRef.current === pending.token) return
    startedRef.current = pending.token
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const ticket = pending.token
    const code = pending.code
    void (async () => {
      const { deps, query, t } = latest.current
      const found = await lookupPurgeSelection(deps, query.reload, code, controller.signal, t('selection.invalid'))
      if (controller.signal.aborted || found === null) return
      setLookup(
        found.kind === 'found'
          ? { token: ticket, code, result: found.result, error: '' }
          : { token: ticket, code, result: null, error: found.message },
      )
    })()
  }, [pending, busy, latest])

  // 卸载时收回在飞查码：真卸载还要作废场景里未落地的票，免得下次开面板补跑旧跳转；
  // StrictMode 模拟卸载会同拍重挂（代数已递增），跳过作废让同一票号重查。
  useEffect(() => {
    const store = scene.pendingPurgeImport
    mountGen.gen += 1
    const gen = mountGen.gen
    return () => {
      abortRef.current?.abort()
      abortRef.current = null
      startedRef.current = null
      queueMicrotask(() => {
        if (mountGen.gen !== gen) return
        store.set(null)
      })
    }
  }, [mountGen, scene])

  const consume = useCallback(
    (ticket: number): void => {
      latest.current.scene.pendingPurgeImport.update((current) => (current?.token === ticket ? null : current))
      if (startedRef.current === ticket) startedRef.current = null
    },
    [latest],
  )

  // 查码落地后决策（lookup 已只属于本挂载未取消的那一趟，不再回读场景票）：写锁在飞时等释放；
  // 整批有效且没有其它勾选 ⇒ 直接替换勾选并进入仅看已选；
  // 否则打开预填对话框（失效 / 部分失效 / 已有勾选 / 清单重读失败），保留给用户确认。
  useEffect(() => {
    if (lookup === null) return
    if (busy) return
    if (lookup.result !== null) {
      if (query.refreshing || query.list.status === 'loading') return
      if (query.list.status === 'ready') {
        const matches = lookup.result.entries.flatMap(({ id, deletedAt }) => {
          const row = rows.get(id)
          return row?.deletedAt === deletedAt ? [row] : []
        })
        const skipped = lookup.result.total - matches.length
        consume(lookup.token)
        setLookup(null)
        if (skipped === 0 && checkedCount === 0) {
          const current = latest.current
          current.onSearchClear()
          current.onSelect(
            matches.map((row) => row.id),
            lookup.code,
          )
          setOpen(false)
          setSeed(null)
        } else {
          setSeed({ token: lookup.token, code: lookup.code, result: lookup.result, error: '' })
          setOpen(true)
        }
        return
      }
      // 清单读失败（unknown）：不再干等，落回预填框；框里显示重读失败，确认可重试。
      consume(lookup.token)
      setLookup(null)
      setSeed({ token: lookup.token, code: lookup.code, result: lookup.result, error: '' })
      setOpen(true)
      return
    }
    consume(lookup.token)
    setLookup(null)
    setSeed({ token: lookup.token, code: lookup.code, result: null, error: lookup.error })
    setOpen(true)
  }, [lookup, busy, query.list.status, query.refreshing, rows, checkedCount, consume, latest])

  // 用户手动开导入框或关闭对话框即接管现场：撤回在飞查码并作废场景票，旧查码落地后不得再抢关框或改勾选。
  const cancelLookup = useCallback((): void => {
    abortRef.current?.abort()
    abortRef.current = null
    startedRef.current = null
    latest.current.scene.pendingPurgeImport.set(null)
    setLookup(null)
  }, [latest])

  const openManual = useCallback((): void => {
    cancelLookup()
    setSeed(null)
    setOpen(true)
  }, [cancelLookup])
  const close = useCallback((): void => {
    cancelLookup()
    setOpen(false)
    setSeed(null)
  }, [cancelLookup])

  return { open, seed, openManual, close }
}
