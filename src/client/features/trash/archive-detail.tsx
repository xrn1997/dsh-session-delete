/**
 * 归档详情投影：信息表恰五行（项目 / 日志末条 / 会话 id / 大小 / 状态），无「回收站目录」「原本归档」；
 * 状态行认主体自己的归档态（wire 的 `archived`），不认导航道或旧快照。
 */
import type { ArchiveDetailLike } from '../../api/remote.js'
import {
  DetailProjection,
  timeText,
  useSubagentSection,
  type ArchiveDetailSubject,
  type DetailInfoRow,
  type DetailFrame,
  type DetailShellProps,
} from '../detail/index.js'
import { detailNameOf, displayNameOf } from '../../ui/trash-view.js'
import { fileSizeText } from '../../lib/format.js'

export interface ArchiveDetailProps extends DetailShellProps {
  readonly frame: DetailFrame<ArchiveDetailSubject, ArchiveDetailLike>
}

export function ArchiveDetail({ frame, ...shell }: ArchiveDetailProps) {
  const { t, detailNav } = shell
  const { state } = frame
  const row = state.kind === 'idle' ? null : state.subject
  const detail = state.kind === 'ready' || state.kind === 'holding' ? state.detail : undefined
  const project = detail === undefined || detail.cwd === '' ? t('trash.project.unknown') : detail.cwd
  const models = detail === undefined || detail.models.length === 0 ? undefined : detail.models.join(', ')
  const facts = detail === undefined ? undefined : { project, ...(models === undefined ? {} : { models }) }
  const sizeText = row?.sizeBytes === undefined ? null : fileSizeText(row.sizeBytes)
  const infoRows: readonly DetailInfoRow[] =
    row === null || detail === undefined
      ? []
      : [
          { label: t('detail.field.project'), value: project, title: project },
          // 「日志末条」是详情侧的标签：它与列表的「最后活动」（updatedAt）不是同一个读数，不共用名字。
          { label: t('archive.detail.lastEvent'), value: timeText(detail.lastActivity) },
          { label: t('detail.field.sessionId'), value: row.sessionId, title: row.sessionId, code: true },
          { label: t('detail.field.size'), value: sizeText ?? t('archive.size.absent') },
          {
            label: t('archive.detail.statusLabel'),
            value: detail.archived ? t('archive.detail.status') : t('archive.detail.statusChild'),
          },
        ]
  const subagents = useSubagentSection({
    subjectId: row?.sessionId ?? '',
    // 单级：孩子视图里不再交出 `onOpenChild`，这一段整段不画（与回收站同一条，ADR-0055）。
    children:
      detailNav.onOpenChild === undefined
        ? []
        : (detail?.subagents ?? []).map((child) => ({
            id: child.sessionId,
            name: displayNameOf({ label: child.label ?? '', title: child.title, sessionId: child.sessionId }, t),
            sizeBytes: child.sizeBytes,
            at: child.updatedAt,
            navigable: true,
          })),
    total: detail?.subagentsTotal,
    totalSizeBytes: detail?.subagentsSizeBytes,
    // 大小可整批读不出：与清单行同用 `archive.size.absent`，缺席就是缺席，不拿 0 冒充。
    sizeAbsentText: t('archive.size.absent'),
    note: t('archive.subagents.note'),
    ...(detailNav.onOpenChild === undefined ? {} : { onOpenChild: detailNav.onOpenChild }),
    ...(detailNav.onPrefetchChild === undefined ? {} : { onPrefetchChild: detailNav.onPrefetchChild }),
    t,
  })
  return (
    <DetailProjection
      frame={frame}
      subjectId={row?.sessionId ?? ''}
      // 大小只住信息表那一行；标题排的 head 只交显示名（计量行不再重复同一个数）。
      head={{ displayName: row === null ? '' : detailNameOf(row, detail, displayNameOf(row, t)), sizeText: null }}
      {...(facts === undefined ? {} : { facts })}
      infoRows={infoRows}
      subagents={subagents}
      shell={shell}
    />
  )
}
