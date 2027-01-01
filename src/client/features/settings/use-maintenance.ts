/**
 * 面板维护三档（投影缓存 / 无主子会话 / 孤儿附件）的手动编排。状态机收在
 * `use-maintenance-section.ts` 的泛型段 module 里，三段各实例化一次；这一层只剩薄 glue：各段自己的
 * 远程调用、"没活可干"的判据与回执拼句，同样不挂 effect。写动作走 `apply` 的 `orphan-clean` 与
 * 两个聚合清理段；回收站清单的 `useTrashQuery` 与本 hook 互不引用。
 */
import { useState } from 'react'
import type { Translate } from '../../lib/copy.js'
import { attachmentSkippedSentence, readReceipt, summarizeReceipt, type ReceiptSummary } from '../../api/receipt.js'
import type { AttachmentCleanupWire, AttachmentOrphanReportWire, OrphanReportWire } from '../../../shared/wire.js'
import { type RemoteOutcome, type SessionDeleteRemote } from '../../api/remote.js'
import type { ApplyOutcome, ProjectionCacheCleanupWire, ProjectionCacheOrphanReportWire } from '../../../shared/wire.js'
import { fileSizeText } from '../../lib/format.js'
import { useFilterMove, type FilterMoveView } from './use-filter-move.js'
import {
  useMaintenanceSection,
  type MaintenanceScanOutcome,
  type MaintenanceSectionView,
  type MaintenanceSettlePlan,
} from './use-maintenance-section.js'
import { useProjectionWarm, type ProjectionWarmView } from './use-projection-warm.js'

/** 维护面需要的远程面：三段孤儿检查清理 + 按条件筛选预览 + 批量写与进度认领。 */
export type MaintenanceDeps = Pick<
  SessionDeleteRemote,
  | 'capabilities'
  | 'scanOrphans'
  | 'applyOutcomes'
  | 'scanAttachmentOrphans'
  | 'cleanAttachmentOrphans'
  | 'scanProjectionCacheOrphans'
  | 'cleanProjectionCacheOrphans'
  | 'filterPreview'
  | 'progress'
  | 'warmProjectionCache'
>

/** 投影缓存段只吃这两格读/写面：栏目按这个窄面接。 */
export type ProjectionSectionDeps = Pick<
  SessionDeleteRemote,
  'scanProjectionCacheOrphans' | 'cleanProjectionCacheOrphans'
>

/** 孤儿会话段只吃这两格：`/orphans` 读与 `orphan-clean` 写。 */
export type OrphanSectionDeps = Pick<SessionDeleteRemote, 'scanOrphans' | 'applyOutcomes'>

/** 孤儿附件段只吃这两格：`/attachment-orphans` 读与聚合清理写。 */
export type AttachmentSectionDeps = Pick<SessionDeleteRemote, 'scanAttachmentOrphans' | 'cleanAttachmentOrphans'>

/** 附件清理回执 → 一句上屏的话：跳过半句与面板共用 `attachmentSkippedSentence`；有失败说件数、全清干净
 *  只说清了几件，一件没动是 `null`。 */
function attachmentCleanupNotice(a: AttachmentCleanupWire, t: Translate): string | null {
  const skipped = attachmentSkippedSentence(a, t)
  if (skipped !== null) return skipped
  if (a.failed > 0) {
    return t('maintenance.attachments.cleanFailed', { count: a.failed, removed: a.removed })
  }
  return a.removed > 0
    ? t('maintenance.attachments.cleaned', { count: a.removed, size: fileSizeText(a.freedBytes) })
    : null
}

/** orphan-clean 回执里的"没清成"句：服务端原文 + 部分计数（"删了一半才炸"的释放量）；
 *  首条失败由调用方判过非空后交进来。 */
function orphanCleanFailureSentence(
  summary: ReceiptSummary,
  first: ReceiptSummary['failed'][number],
  t: Translate,
): string {
  const message = first.error.message
  const base = t('trash.orphans.cleanFailed', { count: summary.failed.length, message })
  const partial =
    summary.partial.removed > 0 || summary.partial.freedBytes > 0
      ? ` ${t('trash.orphans.cleanPartial', {
          removed: summary.partial.removed,
          size: fileSizeText(summary.partial.freedBytes),
        })}`
      : ''
  return `${base}${partial}`
}

/** 检查落地 + 本段的失败前缀 → 段机器吃的落地面；「怎么说」归 glue，「什么时候摆」归机器。 */
function scanText<R>(outcome: RemoteOutcome<R>, text: (message: string) => string): MaintenanceScanOutcome<R> {
  return outcome.ok ? outcome : { ok: false, text: text(outcome.failure.message) }
}

export type MaintenancePaneId =
  | 'filter'
  | 'orphans'
  | 'attachments'
  | 'projection'
  | 'config'
  | 'agent'
  | 'integrations'
  | 'survey'

export interface MaintenancePanelState {
  readonly activePane: MaintenancePaneId
  readonly setActivePane: (pane: MaintenancePaneId) => void
  readonly filter: FilterMoveView
  readonly projection: MaintenanceSectionView<ProjectionCacheOrphanReportWire>
  readonly warm: ProjectionWarmView
  readonly orphans: MaintenanceSectionView<OrphanReportWire>
  readonly attachments: MaintenanceSectionView<AttachmentOrphanReportWire>
}

/** 面板「维护」档的四项状态机与当前选中的左栏项目：切档卸载视图时仍保留输入、已查结果与回执，挂载零请求。 */
export function useMaintenancePanel({ deps, t }: { deps: MaintenanceDeps; t: Translate }): MaintenancePanelState {
  const [activePane, setActivePane] = useState<MaintenancePaneId>('filter')
  const filter = useFilterMove({ deps, t })
  const projection = useProjectionSection({ deps, t })
  const warm = useProjectionWarm({ deps, t })
  const orphans = useOrphansSection({ deps, t })
  const attachments = useAttachmentsSection({ deps, t })
  return { activePane, setActivePane, filter, projection, warm, orphans, attachments }
}

/** 孤儿会话段：面板「维护」档的手动状态机（ADR-0099）。 */
export function useOrphansSection({
  deps,
  t,
}: {
  deps: OrphanSectionDeps
  t: Translate
}): MaintenanceSectionView<OrphanReportWire> {
  return useMaintenanceSection<OrphanReportWire, ApplyOutcome[]>({
    scan: async () => scanText(await deps.scanOrphans(), (message) => t('trash.orphans.failure', { message })),
    clean: (report) =>
      report.roots.length === 0
        ? null
        : deps.applyOutcomes('orphan-clean', report.roots, { purgeRevisions: report.purgeRevisions }),
    // 回执判读只住 `receipt.ts`；请求名单用这一趟点击那一刻的报告，段不自存"最近一次的名单"。
    afterClean: (outcome, report) => {
      if (!outcome.ok) {
        return { plan: { failure: t('trash.orphans.failure', { message: outcome.failure.message }) } }
      }
      const { summary } = summarizeReceipt(readReceipt('orphan-clean', report.roots, outcome.value))
      const plan: { notice?: string; failure?: string; secondaryNotice?: string | null } = {}
      // 这一趟顺带清的附件副本也是用户要看见的后果：与孤儿附件段同一套回执句子。
      if (summary.attachmentCleanup !== undefined) {
        plan.secondaryNotice = attachmentCleanupNotice(summary.attachmentCleanup, t)
      }
      if (summary.neutralIds.length > 0) {
        plan.notice = t('trash.orphans.cleanGone', { count: summary.neutralIds.length })
      }
      const firstFailed = summary.failed[0]
      if (firstFailed !== undefined) plan.failure = orphanCleanFailureSentence(summary, firstFailed, t)
      return { plan }
    },
  })
}

/** 孤儿附件段：面板「孤儿附件」档的手动状态机（ADR-0099）。 */
export function useAttachmentsSection({
  deps,
  t,
}: {
  deps: AttachmentSectionDeps
  t: Translate
}): MaintenanceSectionView<AttachmentOrphanReportWire> {
  return useMaintenanceSection<AttachmentOrphanReportWire, AttachmentCleanupWire>({
    scan: async () =>
      scanText(await deps.scanAttachmentOrphans(), (message) => t('maintenance.attachments.scanFailed', { message })),
    clean: (report) => {
      if (report.count > 0) return deps.cleanAttachmentOrphans()
      return (report.cache?.files ?? 0) > 0 ? deps.cleanAttachmentOrphans('cache-only') : null
    },
    // 成功且没有跳过/失败时，重查飞着时先收成 0（旧报告已过期），重查回来再落真实读数。
    afterClean: (outcome) => {
      if (!outcome.ok) {
        // 清理顶层失败没有"件数"可说：本地化前缀 + 服务端原文（引用源读不出、盘上忙…）。
        return { plan: { failure: t('maintenance.attachments.cleanError', { message: outcome.failure.message }) } }
      }
      const receipt = outcome.value
      const plan: MaintenanceSettlePlan = { notice: attachmentCleanupNotice(receipt, t) }
      const cleared = receipt.failed === 0 && receipt.skipped === undefined
      return cleared
        ? { preset: { count: 0, totalBytes: 0, items: [], cache: { files: 0, bytes: 0 } }, plan }
        : { plan }
    },
  })
}

/** 投影缓存段：面板「投影缓存」档的手动状态机（ADR-0099）。 */
export function useProjectionSection({
  deps,
  t,
}: {
  deps: ProjectionSectionDeps
  t: Translate
}): MaintenanceSectionView<ProjectionCacheOrphanReportWire> {
  return useMaintenanceSection<ProjectionCacheOrphanReportWire, ProjectionCacheCleanupWire>({
    scan: async () =>
      scanText(await deps.scanProjectionCacheOrphans(), (message) =>
        t('maintenance.projection.scanFailed', { message }),
      ),
    clean: (report) => (report.count === 0 ? null : deps.cleanProjectionCacheOrphans()),
    afterClean: (outcome) => {
      if (!outcome.ok) {
        return { plan: { failure: t('maintenance.projection.cleanError', { message: outcome.failure.message }) } }
      }
      const { removed, failed } = outcome.value
      if (failed > 0) {
        return { plan: { failure: t('maintenance.projection.cleanFailed', { count: failed, removed }) } }
      }
      return removed > 0
        ? { preset: { count: 0 }, plan: { notice: t('maintenance.projection.cleaned', { count: removed }) } }
        : { preset: { count: 0 } }
    },
  })
}
