/**
 * 回收站详情块：`session-detail.tsx` 的回收站投影。取数与账本住 `use-trash-detail-reader.ts`。
 */
import type { Translate } from '../../lib/copy.js'
import type { TrashEntryWire } from '../../../shared/wire.js'
import type { SessionDeleteRemote, TrashDetailLike } from '../../api/remote.js'
import { fileSizeText } from '../../lib/format.js'
import {
  timeText,
  SessionDetail,
  rowName,
  type DetailInfoRow,
  type DetailFrame,
  type DetailState,
  type DetailShellProps,
} from '../detail/index.js'
import { detailNameOf } from '../../ui/trash-view.js'

/** 详情主体只承诺清册那一行：孩子视图看的那条不在客户端清单里，没有只读数可配对（判据住 `TrashDetailLike`）；
 *  形状与通用详情读路同为 `DetailState`。 */
export type TrashDetailState = DetailState<TrashEntryWire, TrashDetailLike>

export interface TrashDetailProps extends DetailShellProps {
  /** 详情帧（`use-detail-frame.ts`）：回收站档的读路来源 + 分页读面 + 提问目录，面板拼一次、这里原样转交。 */
  readonly frame: DetailFrame<TrashEntryWire, TrashDetailLike>
  readonly exportTrash?: SessionDeleteRemote['exportTrash'] | undefined
}

/** 标题排的显示名：行 label → 详情 descriptor label → 清册标题 → 日志 `session/title`。 */
function headerName(entry: TrashEntryWire, detail: TrashDetailLike | undefined, t: Translate): string {
  return detailNameOf(entry, detail, t('common.untitled'))
}

/** 回收站信息表的行集（七行，顺序 = 决策相关性）；归档档的行集归 `archive-detail.tsx`，两档不共用。 */
function trashInfoRows(entry: TrashEntryWire, detail: TrashDetailLike, t: Translate): DetailInfoRow[] {
  const project = detail.cwd === '' ? t('trash.project.unknown') : detail.cwd
  const models = detail.models.join(', ') || '—'
  return [
    { label: t('detail.field.project'), value: project, title: project, copyable: detail.cwd !== '' },
    { label: t('detail.field.models'), value: models, title: models, copyable: detail.models.length > 0 },
    { label: t('detail.field.created'), value: timeText(detail.createdAt) },
    { label: t('detail.field.lastActivity'), value: timeText(detail.lastActivity) },
    {
      label: t('detail.field.sessionId'),
      value: entry.sessionId,
      title: entry.sessionId,
      code: true,
      copyable: true,
    },
    { label: t('detail.field.trashDir'), value: entry.id, title: entry.id, code: true, copyable: true },
    { label: t('detail.field.wasArchived'), value: entry.wasArchived ? t('detail.value.yes') : t('detail.value.no') },
  ]
}

export function TrashDetail({ frame, exportTrash, ...shell }: TrashDetailProps) {
  const { t } = shell
  const { state } = frame
  const shownId = state.kind === 'idle' ? null : state.subject.id
  const entry = state.kind === 'idle' ? null : state.subject
  const detail = state.kind === 'ready' || state.kind === 'holding' ? state.detail : undefined
  const title = entry === null ? '' : headerName(entry, detail, t)
  const project = detail === undefined || detail.cwd === '' ? t('trash.project.unknown') : detail.cwd
  const models = detail === undefined || detail.models.length === 0 ? undefined : detail.models.join(', ')
  const facts = detail === undefined ? undefined : { project, ...(models === undefined ? {} : { models }) }

  const subagents = {
    rows: (detail?.subagents ?? []).map((child) => ({
      id: child.id,
      name: rowName(child, t),
      sizeBytes: child.sizeBytes,
      at: child.deletedAt,
    })),
    // 合计与总数只念 Node 半那两份读数：这里不再自己求和。
    total: detail?.subagentsTotal,
    totalSizeBytes: detail?.subagentsSizeBytes,
    note: t('detail.subagents.note'),
  }
  return (
    <SessionDetail
      frame={frame}
      subjectId={shownId ?? ''}
      head={{ displayName: title, sizeText: entry === null ? null : fileSizeText(entry.sizeBytes) }}
      {...(facts === undefined ? {} : { facts })}
      infoRows={entry === null || detail === undefined ? [] : trashInfoRows(entry, detail, t)}
      subagents={subagents}
      {...(exportTrash === undefined || entry === null
        ? {}
        : { onExport: (mode, signal) => exportTrash(entry.id, mode, signal) })}
      {...shell}
    />
  )
}
