/**
 * 回收站的详情读路：通用机制（`use-detail-reader.ts`）的薄实例——账本绑定当前 `ClientScene` 的
 * `snapshot`（ADR-0067：场景只认安装的那一份，不再绑死模块级默认场景全局函数），fetch = `deps.detail`。
 */
import { useMemo } from 'react'
import type { TrashEntryWire } from '../../../shared/wire.js'
import type { SessionDeleteRemote, TrashDetailLike } from '../../api/remote.js'
import { useClientScene } from '../../state/scene-context.js'
import type { DetailLedger } from '../../state/detail-ledger.js'
import { useDetailReader, type DetailReader } from './use-detail-reader.js'

type DetailDeps = Pick<SessionDeleteRemote, 'detail'>

export interface TrashDetailReaderInput {
  readonly deps: DetailDeps
  readonly subject: TrashEntryWire | null
  readonly topLevel: boolean
  readonly present: (entryId: string) => boolean
  /** 主体换成还没读过的那一条时要不要自动补读；窄档给 false（方向键只移选中），显式读与意图预取另算。 */
  readonly autoRead?: boolean
}

/** 对外形状就是通用那一台（主体键 `subject` = 清册行）：回收站实例不再抄一份字段清单。 */
export type TrashDetailReader = DetailReader<TrashEntryWire, TrashDetailLike>

const entryIdOf = (entry: TrashEntryWire): string => entry.id

export function useTrashDetailReader(input: TrashDetailReaderInput): TrashDetailReader {
  const { snapshot } = useClientScene()
  const ledger = useMemo<DetailLedger<TrashDetailLike>>(
    () => ({
      read: (entryId) => snapshot.readDetail(entryId),
      write: (entryId, detail) => snapshot.writeDetail(entryId, detail),
      // 读数失败与行消失都只是这一条详情作废（`rowGone` 的「读数作废」那一面）；整本作废只走 `clear`。
      forget: (entryId) => snapshot.rowGone(entryId),
      clear: () => snapshot.emptiedTrash(),
    }),
    [snapshot],
  )
  return useDetailReader<TrashEntryWire, TrashDetailLike>({
    fetch: input.deps.detail,
    ledger,
    subject: input.subject,
    idOf: entryIdOf,
    topLevel: input.topLevel,
    present: input.present,
    autoRead: input.autoRead ?? true,
  })
}
