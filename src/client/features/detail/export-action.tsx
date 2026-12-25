/**
 * 详情页单条 Markdown 导出动作（回收站与归档详情共用）：
 * 下拉提供「仅对话」与「完整记录（含思考与工具）」两档，点击后经服务端整本导出并触发浏览器下载。
 * 切换会话或卸载时自动中止在飞请求并清空状态，旧会话的结果与报错不会串到新会话。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { ExportMode } from '../../../shared/routes.js'
import type { ExportMarkdownWire } from '../../../shared/wire.js'
import type { RemoteOutcome } from '../../api/remote.js'
import type { Translate } from '../../lib/copy.js'
import {
  IconChevronDownOutlineRegular,
  IconImportOutlineRegular,
  IconFileOutlineRegular,
  IconFeedbackOutlineRegular,
} from '../../ui/icons.js'
import { PopupMenu } from '../../ui/PopupMenu.js'

export type ExportMarkdownFn = (mode: ExportMode, signal: AbortSignal) => Promise<RemoteOutcome<ExportMarkdownWire>>

export interface ExportFeedback {
  readonly tone: 'info' | 'error'
  readonly message: string
}

function triggerMarkdownDownload(filename: string, markdown: string): void {
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
  const objectUrl = URL.createObjectURL(blob)
  // eslint-disable-next-line @typescript-eslint/unbound-method -- lib.dom 把 revokeObjectURL 声明成静态方法，下面已用 .call(URL, …) 绑回接收者。
  const revoke = URL.revokeObjectURL
  const link = document.createElement('a')
  try {
    link.href = objectUrl
    link.download = filename
    document.body.appendChild(link)
    link.click()
  } finally {
    link.remove()
    // 延迟释放 Blob URL，避免大文件异步下载启动前已被撤销。
    if (typeof revoke === 'function') setTimeout(() => revoke.call(URL, objectUrl), 10_000)
  }
}

export interface ExportActionProps {
  readonly subjectId: string
  readonly disabled: boolean
  readonly holding?: boolean
  readonly onExport: ExportMarkdownFn
  readonly onFeedback: (feedback: ExportFeedback | null) => void
  readonly t: Translate
}

export function ExportAction({
  subjectId,
  disabled,
  holding = false,
  onExport,
  onFeedback,
  t,
}: ExportActionProps): ReactElement {
  const [exporting, setExporting] = useState(false)
  const activeRef = useRef<AbortController | null>(null)
  const onFeedbackRef = useRef(onFeedback)
  onFeedbackRef.current = onFeedback

  useEffect(() => {
    activeRef.current?.abort()
    activeRef.current = null
    setExporting(false)
    onFeedbackRef.current(null)
    return () => {
      activeRef.current?.abort()
      activeRef.current = null
      onFeedbackRef.current(null)
    }
  }, [subjectId])

  useEffect(() => {
    if (!holding) return
    activeRef.current?.abort()
    activeRef.current = null
    setExporting(false)
    onFeedbackRef.current(null)
  }, [holding])

  const run = async (mode: ExportMode): Promise<void> => {
    if (activeRef.current !== null || disabled) return
    const controller = new AbortController()
    activeRef.current = controller
    setExporting(true)
    onFeedbackRef.current(null)
    try {
      const outcome = await onExport(mode, controller.signal)
      if (controller.signal.aborted) return
      if (!outcome.ok) {
        onFeedbackRef.current({
          tone: 'error',
          message: t('detail.export.failed', { message: outcome.failure.message }),
        })
        return
      }
      triggerMarkdownDownload(outcome.value.filename, outcome.value.markdown)
      onFeedbackRef.current(outcome.value.truncated ? { tone: 'info', message: t('detail.export.truncated') } : null)
    } catch (error) {
      if (!controller.signal.aborted) {
        onFeedbackRef.current({
          tone: 'error',
          message: t('detail.export.failed', {
            message: error instanceof Error ? error.message : String(error),
          }),
        })
      }
    } finally {
      if (!controller.signal.aborted) {
        activeRef.current = null
        setExporting(false)
      }
    }
  }

  const label = exporting ? t('detail.export.exporting') : t('detail.export')
  return (
    <PopupMenu
      className="sd-sub-btn sd-export-btn"
      menuLabel={t('detail.export.menu')}
      align="end"
      ariaLabel={label}
      title={label}
      disabled={disabled}
      busy={exporting}
      options={[
        {
          value: 'dialogue',
          label: t('detail.export.dialogue'),
          icon: <IconFeedbackOutlineRegular size={16} />,
          onSelect: () => {
            void run('dialogue')
          },
        },
        {
          value: 'full',
          label: t('detail.export.full'),
          icon: <IconFileOutlineRegular size={16} />,
          onSelect: () => {
            void run('full')
          },
        },
      ]}
    >
      <IconImportOutlineRegular size={15} aria-hidden="true" />
      <span>{label}</span>
      <IconChevronDownOutlineRegular size={12} aria-hidden="true" />
    </PopupMenu>
  )
}
