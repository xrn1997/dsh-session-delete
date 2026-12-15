/**
 * 详情里的一颗复制按钮：写剪贴板、换图标、把结果写进旁边 `role="status"` 活区。
 *
 * 文案由调用方给（消息按角色叫，代码块按「复制代码 / 工具参数 / 工具结果」叫），可访问名按**类型**
 * 区分；同一栏里的多个代码块仍同名，实例上下文由它们各自相邻的代码卡承担。成功与失败两句话全详情
 * 共用。写入路径与三档反馈见 `ui/use-clipboard-copy.ts` 头注。
 */
import type { ReactElement } from 'react'
import type { Translate } from '../../lib/copy.js'
import { IconCheckOutlineRegular, IconCopyOutlineRegular, IconWarningOutlineRegular } from '../../ui/icons.js'
import { Tooltip } from '../../ui/Tooltip.js'
import { useCopyAction } from '../../ui/use-clipboard-copy.js'

export interface CopyActionProps {
  /** 点击时要写进剪贴板的文本（原样，不加任何装饰）。 */
  readonly text: string
  /** 按钮的可访问名：同一栏里可能同时有几颗不同类型的复制，不能都叫「复制」。 */
  readonly label: string
  readonly t: Translate
}

export function CopyAction({ text, label, t }: CopyActionProps): ReactElement {
  const { state, message, copy } = useCopyAction(text, {
    copied: t('detail.copy.copied'),
    failed: t('detail.copy.failed'),
  })
  return (
    <span className="sd-copy" data-dsh-session-delete="detail-copy" data-state={state}>
      <Tooltip label={label} side="bottom">
        <button type="button" className="sd-copy-btn" aria-label={label} onClick={copy}>
          {state === 'copied' ? (
            <IconCheckOutlineRegular size={14} />
          ) : state === 'failed' ? (
            <IconWarningOutlineRegular size={14} />
          ) : (
            <IconCopyOutlineRegular size={14} />
          )}
        </button>
      </Tooltip>
      <span className="sd-copy-status" role="status">
        {message}
      </span>
    </span>
  )
}
