/**
 * 会话内 `dsd_purge` 工具回执卡（keyed slot `tool.call.toolview`，key = wire 工具名 `dsd_purge`）。
 * 这个槽位会整行替换宿主默认工具卡，所以必须自己覆盖准备 / 执行中 / 人工核对 / 逐条结果 / 失败 /
 * 未知回执全部形态，且任何字段异常都只回退到紧凑文本，绝不白屏。
 *
 * 直达回收站只改场景里的待导入码并请 `layout.selectPanel` 切中央面板；清单码必须由回收站自己向服务端
 * 重验，不凭这里的旧回执直接勾选。宿主 `layout` 缺席或抛错时隐藏按钮，保留复制清单码与手动导入提示。
 *
 * 诚实口径（宿主 `pipeline.ts` 取消不中断已起 body）：只有 `ABORTED_BEFORE_DISPATCH` / `TOOL_NOT_STARTED`
 * 能断言未开始；`ABORTED` / `interrupted` / `TOOL_OUTCOME_UNKNOWN` 都可能已删部分成员，必须让用户去回收站核对。
 * 同理逐条 `ok:false` 只说「未完成」，绝不说「未删除」——组内部分目录可能已不可逆删除且不回滚。
 */
import type { ReactElement } from 'react'
import { isFailureTextCode } from '../../../shared/failure-text.js'
import {
  PURGE_MANUAL_RESULT_SCHEMA,
  PURGE_TOOL_ROWS_SCHEMA,
  type PurgeManualReason,
  type PurgeManualResult,
  type PurgeToolRow,
  type PurgeToolRows,
} from '../../../shared/wire.js'
import type { Translate } from '../../lib/copy.js'
import { zhTranslate } from '../../lib/copy.js'
import { renderFailureText } from '../../lib/failure.js'
import { fileSizeText } from '../../lib/format.js'
import { PANEL_ID } from '../../lib/plugin.js'
import { useClientScene } from '../../scene.js'
import { Button } from '../../ui/Button.js'
import { IconTrashOutlineRegular, IconWarningOutlineRegular } from '../../ui/icons.js'
import { CopyAction } from '../detail/index.js'

/** 宿主传给 toolview 的字段只声明实际用到的；`t` 由注册项 `inject` 注入。 */
export interface PurgeToolviewProps {
  readonly t?: Translate | undefined
  readonly phase?: unknown
  readonly block?: unknown
}

type PurgeToolViewState =
  | { readonly kind: 'running'; readonly count: number | null }
  | { readonly kind: 'manual'; readonly result: PurgeManualResult }
  | { readonly kind: 'rows'; readonly rows: PurgeToolRows }
  | { readonly kind: 'notStarted' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'error'; readonly detail: string }
  | { readonly kind: 'unknown'; readonly text: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function contentTextOf(block: Record<string, unknown>): string | null {
  const content = block.content
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  for (const item of content) {
    if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') parts.push(item.text)
  }
  return parts.length === 0 ? null : parts.join('\n')
}

function argsIdsCountOf(block: Record<string, unknown>): number | null {
  const args = block.args
  if (isRecord(args) && typeof args.value === 'function') {
    try {
      const value = (args.value as (key: string) => unknown)('ids')
      if (Array.isArray(value)) return value.length
    } catch {
      // 参数读器不可用：继续看 argsRaw。
    }
  }
  const raw =
    typeof block.argsRaw === 'string'
      ? block.argsRaw
      : isRecord(block.call) && typeof block.call.argsRaw === 'string'
        ? block.call.argsRaw
        : undefined
  if (raw === undefined || raw === '') return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) && Array.isArray(parsed.ids) ? parsed.ids.length : null
  } catch {
    return null
  }
}

function errorInfoOf(block: Record<string, unknown>): {
  readonly code?: string
  readonly name?: string
  readonly reason?: string
} {
  const error = block.error
  if (!isRecord(error)) return {}
  return {
    ...(typeof error.code === 'string' ? { code: error.code } : {}),
    ...(typeof error.name === 'string' ? { name: error.name } : {}),
    ...(typeof error.reason === 'string' ? { reason: error.reason } : {}),
  }
}

const NEVER_STARTED_CODES: ReadonlySet<string> = new Set(['ABORTED_BEFORE_DISPATCH', 'TOOL_NOT_STARTED'])
const OUTCOME_UNKNOWN_CODES: ReadonlySet<string> = new Set(['ABORTED', 'interrupted', 'TOOL_OUTCOME_UNKNOWN'])

function errorDetailOf(block: Record<string, unknown>): string {
  const raw = contentTextOf(block)
  if (raw !== null && raw.trim() !== '') return raw.replace(/^Error:\s*/u, '').trim()
  const info = errorInfoOf(block)
  if (info.reason !== undefined && info.reason !== '') return info.reason
  return info.code ?? ''
}

function viewOfBlock(phase: unknown, block: unknown): PurgeToolViewState {
  if (!isRecord(block)) return { kind: 'unknown', text: '' }
  const blockPhase = block.phase
  if (phase === 'preparing' || phase === 'start' || blockPhase === 'preparing' || blockPhase === 'start') {
    return { kind: 'running', count: argsIdsCountOf(block) }
  }
  const info = errorInfoOf(block)
  if (block.isError === true) {
    if (info.code !== undefined && NEVER_STARTED_CODES.has(info.code)) return { kind: 'notStarted' }
    if ((info.code !== undefined && OUTCOME_UNKNOWN_CODES.has(info.code)) || info.name === 'AbortError') {
      return { kind: 'aborted' }
    }
    return { kind: 'error', detail: errorDetailOf(block) }
  }
  const raw = contentTextOf(block)
  if (raw === null || raw.trim() === '') return { kind: 'unknown', text: '' }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { kind: 'unknown', text: raw }
  }
  const manual = PURGE_MANUAL_RESULT_SCHEMA.safeParse(parsed)
  if (manual.success) return { kind: 'manual', result: manual.data }
  const rows = PURGE_TOOL_ROWS_SCHEMA.safeParse(parsed)
  if (rows.success) return { kind: 'rows', rows: rows.data }
  return { kind: 'unknown', text: raw }
}

const REASON_KEYS: Readonly<Record<PurgeManualReason, Parameters<Translate>[0]>> = {
  'manual-policy': 'agent.tool.reason.manualPolicy',
  'policy-never': 'agent.tool.reason.policyNever',
  'scope-too-large': 'agent.tool.reason.scopeTooLarge',
  'confirm-unavailable': 'agent.tool.reason.confirmUnavailable',
  'confirm-timeout': 'agent.tool.reason.confirmTimeout',
  'confirm-dismissed': 'agent.tool.reason.confirmDismissed',
}

function reasonRowText(row: Extract<PurgeToolRow, { ok: false }>, t: Translate): string {
  const reason = row.error.reason
  if (isFailureTextCode(reason)) {
    const text = renderFailureText({ code: reason }, t)
    // 工具回执只带码不带参数（参数可能含路径，刻意不给模型）：带 {cause} 等占位的模板缺参会留原文，退回机器码展示。
    if (!/\{\w+\}/.test(text)) return reason === row.error.code ? text : `${text} (${row.error.code})`
  }
  return reason !== '' && !isFailureTextCode(reason) ? reason : row.error.code
}

function manualMinutes(expiresIn: number): number {
  return Math.max(1, Math.round(expiresIn / 60))
}

function ManualCard({
  result,
  layoutReady,
  onJump,
  t,
}: {
  readonly result: PurgeManualResult
  readonly layoutReady: boolean
  readonly onJump: (code: string) => void
  readonly t: Translate
}): ReactElement {
  const reasonKey = result.reason === undefined ? null : REASON_KEYS[result.reason]
  return (
    <section
      className="sd-purge-tool"
      data-dsh-session-delete="purge-toolview"
      data-state="manual-required"
      aria-label={t('agent.tool.title')}
    >
      <div className="sd-purge-tool-head">
        <span className="sd-purge-tool-icon" aria-hidden="true">
          <IconWarningOutlineRegular size={16} />
        </span>
        <div className="sd-purge-tool-body">
          <div className="sd-purge-tool-title">{t('agent.tool.notDeleted')}</div>
          <div className="sd-purge-tool-meta">
            {t('agent.tool.manualMeta', {
              count: result.groupCount,
              minutes: manualMinutes(result.expiresIn),
            })}
          </div>
          {reasonKey === null ? null : <div className="sd-purge-tool-reason">{t(reasonKey)}</div>}
          <div className="sd-purge-tool-code">
            <span>{t('agent.tool.codeLabel')}</span>
            <code>{result.selectionCode}</code>
            <CopyAction text={result.selectionCode} label={t('agent.tool.copyCode')} t={t} />
          </div>
          <div className="sd-purge-tool-actions">
            {layoutReady ? (
              <Button variant="primary" size="sm" onClick={() => onJump(result.selectionCode)}>
                {t('agent.tool.openTrash')}
              </Button>
            ) : (
              <span className="sd-purge-tool-note">{t('agent.tool.copyFallback')}</span>
            )}
          </div>
        </div>
      </div>
    </section>
  )
}

function RowsCard({ rows, t }: { readonly rows: PurgeToolRows; readonly t: Translate }): ReactElement {
  const okRows = rows.filter((row): row is Extract<PurgeToolRow, { ok: true }> => row.ok)
  const failedRows = rows.filter((row): row is Extract<PurgeToolRow, { ok: false }> => !row.ok)
  const removed = okRows.reduce((sum, row) => sum + row.value.removed, 0)
  const freedBytes = okRows.reduce((sum, row) => sum + row.value.freedBytes, 0)
  let attachmentSeen = false
  let attachmentRemoved = 0
  let attachmentFailed = 0
  let attachmentFreed = 0
  let attachmentSkipped = false
  for (const row of okRows) {
    const attachments = row.value.attachments
    if (attachments === undefined) continue
    attachmentSeen = true
    attachmentRemoved += attachments.removed
    attachmentFailed += attachments.failed
    attachmentFreed += attachments.freedBytes
    if (attachments.skipped) attachmentSkipped = true
  }
  if (rows.length === 0) {
    return (
      <section
        className="sd-purge-tool"
        data-dsh-session-delete="purge-toolview"
        data-state="empty"
        aria-label={t('agent.tool.title')}
      >
        <div className="sd-purge-tool-meta">{t('agent.tool.emptyResult')}</div>
      </section>
    )
  }
  return (
    <section
      className="sd-purge-tool"
      data-dsh-session-delete="purge-toolview"
      data-state={failedRows.length > 0 ? 'partial' : 'done'}
      aria-label={t('agent.tool.title')}
    >
      <div className="sd-purge-tool-head">
        <span className="sd-purge-tool-icon" aria-hidden="true">
          <IconTrashOutlineRegular size={16} />
        </span>
        <div className="sd-purge-tool-body">
          <div className="sd-purge-tool-title">
            {failedRows.length === 0
              ? t('agent.tool.done')
              : okRows.length === 0
                ? t('agent.tool.failedGeneric')
                : t('agent.tool.partialTitle')}
          </div>
          {okRows.length > 0 ? (
            <div className="sd-purge-tool-meta">
              {t('agent.tool.doneMeta', {
                groups: okRows.length,
                removed,
                size: fileSizeText(freedBytes),
              })}
            </div>
          ) : null}
          {attachmentSeen ? (
            <div className="sd-purge-tool-meta">
              {t('agent.tool.attachments', {
                removed: attachmentRemoved,
                failed: attachmentFailed,
                size: fileSizeText(attachmentFreed),
              })}
            </div>
          ) : null}
          {attachmentSkipped ? <div className="sd-purge-tool-reason">{t('agent.tool.attachmentsSkipped')}</div> : null}
          {failedRows.length > 0 ? (
            <div className="sd-purge-tool-failures">
              <div className="sd-purge-tool-failures-title">{t('agent.tool.failed', { count: failedRows.length })}</div>
              <div className="sd-purge-tool-reason">{t('agent.tool.failedPartialNote')}</div>
              <ul className="sd-purge-tool-list">
                {failedRows.map((row) => (
                  <li key={row.id}>
                    <code>{row.id}</code> <span>{reasonRowText(row, t)}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <details className="sd-purge-tool-details">
            <summary>{t('agent.tool.details')}</summary>
            <ul className="sd-purge-tool-list">
              {rows.map((row) =>
                row.ok ? (
                  <li key={row.id}>
                    {t('agent.tool.rowOk', {
                      id: row.id,
                      removed: row.value.removed,
                      size: fileSizeText(row.value.freedBytes),
                    })}
                  </li>
                ) : (
                  <li key={row.id}>{t('agent.tool.rowFailed', { id: row.id, reason: reasonRowText(row, t) })}</li>
                ),
              )}
            </ul>
          </details>
        </div>
      </div>
    </section>
  )
}

export function PurgeToolview({ t = zhTranslate, phase, block }: PurgeToolviewProps): ReactElement {
  const scene = useClientScene()
  const layoutReady = scene.panelNav.useReady()
  const view = viewOfBlock(phase, block)

  if (view.kind === 'running') {
    return (
      <section
        className="sd-purge-tool"
        data-dsh-session-delete="purge-toolview"
        data-state="running"
        aria-label={t('agent.tool.title')}
        aria-busy="true"
      >
        <div className="sd-purge-tool-head">
          <span className="sd-purge-tool-icon" aria-hidden="true">
            <IconTrashOutlineRegular size={16} />
          </span>
          <div className="sd-purge-tool-body">
            <div className="sd-purge-tool-title">
              {view.count === null ? t('agent.tool.running') : t('agent.tool.runningCount', { count: view.count })}
            </div>
          </div>
        </div>
      </section>
    )
  }

  if (view.kind === 'manual') {
    return (
      <ManualCard
        result={view.result}
        layoutReady={layoutReady}
        onJump={(code) => {
          if (!scene.panelNav.selectPanel(PANEL_ID)) return
          scene.pendingPurgeImport.update((current) => ({ token: (current?.token ?? 0) + 1, code }))
        }}
        t={t}
      />
    )
  }

  if (view.kind === 'rows') return <RowsCard rows={view.rows} t={t} />

  if (view.kind === 'notStarted' || view.kind === 'aborted') {
    return (
      <section
        className="sd-purge-tool"
        data-dsh-session-delete="purge-toolview"
        data-state={view.kind}
        aria-label={t('agent.tool.title')}
      >
        <div className="sd-purge-tool-head">
          <span className="sd-purge-tool-icon" aria-hidden="true">
            <IconWarningOutlineRegular size={16} />
          </span>
          <div className="sd-purge-tool-body">
            <div className="sd-purge-tool-title">
              {view.kind === 'notStarted' ? t('agent.tool.cancelled') : t('agent.tool.abortedUnknown')}
            </div>
          </div>
        </div>
      </section>
    )
  }

  const detailText = view.kind === 'error' ? view.detail : view.text
  return (
    <section
      className="sd-purge-tool"
      data-dsh-session-delete="purge-toolview"
      data-state={view.kind}
      aria-label={t('agent.tool.title')}
    >
      <div className="sd-purge-tool-head">
        <span className="sd-purge-tool-icon sd-purge-tool-icon-danger" aria-hidden="true">
          <IconWarningOutlineRegular size={16} />
        </span>
        <div className="sd-purge-tool-body">
          <div className="sd-purge-tool-title">{t('agent.tool.failedGeneric')}</div>
          {view.kind === 'unknown' ? <div className="sd-purge-tool-meta">{t('agent.tool.unknown')}</div> : null}
          {detailText !== '' ? (
            view.kind === 'error' ? (
              <details className="sd-purge-tool-details">
                <summary>{t('agent.tool.rawDetail')}</summary>
                <pre className="sd-purge-tool-raw">{detailText.slice(0, 1200)}</pre>
              </details>
            ) : (
              <pre className="sd-purge-tool-raw">{detailText.slice(0, 1200)}</pre>
            )
          ) : null}
        </div>
      </div>
    </section>
  )
}
