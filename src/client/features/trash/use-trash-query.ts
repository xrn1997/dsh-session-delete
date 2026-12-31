/** 清单由最新一次读取决定。写回执单独保留，父条目已删时仍能看到部分失败。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useClientScene } from '../../scene.js'
import type { BusyGate, GateRun, WriteOutcome } from '../write/index.js'
import { type SessionDeleteRemote, type TrashEntryLike } from '../../api/remote.js'
import { dismissUndoNotice } from '../../state/undo-notices.js'
import { useLatest } from '../../state/value-store.js'
import type { Translate } from '../../lib/copy.js'
import { fileSizeText } from '../../lib/format.js'
import { attachmentSkippedSentence, CLIENT_UNKNOWN_CODE, partialRemoval } from '../../api/receipt.js'
import type { AttachmentCleanupWire, RemoteFailure } from '../../../shared/wire.js'
import { usePanelListRead, type PanelReadOutcome } from './use-panel-list-read.js'

export type TrashQueryDeps = Pick<SessionDeleteRemote, 'list' | 'emptyTrash'>

/** 清单的唯一状态：加载中 / 有行 / 未知。`unknown` 不向下游交出任何行——旧行不许继续可操作。 */
export type TrashListState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly rows: readonly TrashEntryLike[]; readonly revision: string | null }
  | { readonly status: 'unknown'; readonly failure: string }

/** 清单状态的窄读：只交「可以操作的行」——`null` = 还没有行（加载中 / 未知）；"未知"不是"空"，
 *  失败不折成空态。加载 / 空 / 失败卡片各档按自己的 `status` 选（`trash-tab.tsx`），不从这里反推。 */
export function rowsOf(list: TrashListState): readonly TrashEntryLike[] | null {
  return list.status === 'ready' ? list.rows : null
}

export interface TrashQuery {
  readonly list: TrashListState
  /** 清单已有行、重读还在飞（只给 `aria-busy`；不是第四态）。 */
  readonly refreshing: boolean
  readonly writeNotice: string | null
  refreshAfterWrite: (outcome: WriteOutcome<'purge' | 'restore'>) => Promise<void>
  /** 重读清单：挂载、显式重试、写后与失效通告都走这一条（同一件事）；面板没有第二条扫描（ADR-0099）。 */
  reload: () => Promise<PanelReadOutcome<TrashEntryLike, string | null> | null>
  emptyTrash: (confirmed: readonly TrashEntryLike[], revision: string) => Promise<GateRun<boolean>>
}

/** 回收站清单的读：形状折成共用落地面；首帧快照与失败丢快照落在这里。 */
async function readTrashList(
  deps: TrashQueryDeps,
  signal: AbortSignal,
): Promise<PanelReadOutcome<TrashEntryLike, string | null>> {
  const outcome = await deps.list(signal)
  if (!outcome.ok) return { kind: 'failure', message: outcome.failure.message }
  return { kind: 'rows', rows: outcome.value.rows, meta: outcome.value.revision }
}

function attachmentNotice(t: Translate, a?: AttachmentCleanupWire) {
  if (!a) return null
  return attachmentSkippedSentence(a, t) ?? (a.failed ? t('trash.attachments.failed', { count: a.failed }) : null)
}

function writeFailure(t: Translate, failure: RemoteFailure, partial = partialRemoval(failure)) {
  const reason = failure.message
  if (partial.removed) {
    const progress = t('trash.orphans.cleanPartial', {
      removed: partial.removed,
      size: fileSizeText(partial.freedBytes),
    })
    return t('trash.writePartial', { progress, reason })
  }
  return failure.code === CLIENT_UNKNOWN_CODE ? t('trash.writeUnknown', { reason }) : reason
}

export function useTrashQuery({
  deps,
  t,
  gate,
}: {
  deps: TrashQueryDeps
  t: Translate
  /** 面板的一枚全局闸：清空这条写动作把整趟包在里面（面板的 `busy`）。 */
  gate: BusyGate
}): TrashQuery {
  const scene = useClientScene()
  const read = usePanelListRead<TrashEntryLike, string | null>({
    // 首帧快照只在挂载读一次；之后由成功读数写回、失败支整份丢掉。
    initial: () => {
      const snapshot = scene.snapshot.read()
      return snapshot === null ? null : { rows: snapshot.rows, meta: null }
    },
    read: (signal) => readTrashList(deps, signal),
    onSuccess: (rows) => {
      scene.snapshot.reloadSucceeded(rows)
    },
    onFailure: () => {
      scene.snapshot.reloadFailed()
    },
  })

  /** 共用 hook 交回的稳定动作（`useLatest` 归一后的 ref 上取），不把每拍换新身份的 `read` 对象带进依赖。 */
  const { reload } = read
  const list: TrashListState =
    read.state.status === 'loading'
      ? { status: 'loading' }
      : read.state.status === 'ready'
        ? { status: 'ready', rows: read.state.rows, revision: read.state.meta }
        : read.state.status === 'failure'
          ? { status: 'unknown', failure: read.state.message }
          : // 回收站的 `read` 不可能回 absent（三支是两档共用类型面）：真发生按读失败处理。
            { status: 'unknown', failure: t('trash.readFailed') }

  const [writeNotice, setWriteNotice] = useState<string | null>(null)

  const latest = useLatest({ deps, t, gate, scene })

  /** 清空这条写自己的挂载归属：不受共用读 hook 的 alive 管（它管的是清单读）。 */
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const refreshAfterWrite = useCallback(
    async (outcome: WriteOutcome<'purge' | 'restore'>) => {
      const { t, scene } = latest.current
      const attachments = outcome.ok ? attachmentNotice(t, outcome.summary.attachmentCleanup) : null
      if (alive.current) setWriteNotice(outcome.ok ? attachments : writeFailure(t, outcome.failure))
      await reload()
      if (!alive.current || !outcome.ok || !outcome.summary.failed.length) return
      const { failed, partial } = outcome.summary
      const present = new Set(scene.snapshot.read()?.rows.map((row) => row.id))
      // 仍在清单中的普通错误留在原行。部分删除、丢失回执或已经消失的行需在面板上说明。
      const problem =
        failed.find(({ error }) => partialRemoval(error).removed) ??
        failed.find(({ id, error }) => !present.has(id) || error.code === CLIENT_UNKNOWN_CODE)
      if (problem) setWriteNotice([writeFailure(t, problem.error, partial), attachments].filter(Boolean).join(' · '))
    },
    [latest, reload],
  )

  const emptyTrash = useCallback(
    (confirmed: readonly TrashEntryLike[], revision: string): Promise<GateRun<boolean>> =>
      latest.current.gate.around(async () => {
        const emptiedIds = confirmed.map((row) => row.id)
        const outcome = await latest.current.deps.emptyTrash(revision)
        if (!outcome.ok) {
          // 挂载已经不在：这一趟的结论归后来那次挂载，不许拿旧失败清掉它刚写下的快照。
          if (!alive.current) return false
          setWriteNotice(writeFailure(latest.current.t, outcome.failure))
          await reload()
          return false
        }
        // 按发起时名单熄灭横幅：命中才收；只碰名单内条目，卸载后的晚到结论也不会误熄新挂载的横幅。
        // 失败不熄——回收站还在，撤销仍可做。
        dismissUndoNotice(emptiedIds, latest.current.scene)
        // 挂载已经不在：重读、快照与账本都归后来那次挂载；这里只交付「清空成功」这一个结论。
        if (!alive.current) return true
        // 新清单可能已有其他窗口刚移入的条目，先丢弃旧详情再重读。
        latest.current.scene.snapshot.emptiedTrash()
        setWriteNotice(attachmentNotice(latest.current.t, outcome.value.attachments))
        await reload()
        return true
      }),
    [latest, reload],
  )

  return {
    list,
    refreshing: read.refreshing,
    writeNotice,
    refreshAfterWrite,
    reload,
    emptyTrash,
  }
}
