/**
 * 回收站与维护动作各确认框共用的**一个壳**：`Modal` + 标题 + 关闭钮 + 「取消（描边） / 确认（主按钮）」页脚。
 * 共用的只有页脚与关框规则（在飞时取消与关闭都按住），业务面各框自持。
 * 各动作的预览、部分失败和重试条件不同。把正文也合进来，会让每个确认框都要判断其他动作的状态。
 *
 * **初始焦点在取消上**（`data-modal-autofocus`）：这些框里有不可恢复动作（彻底删除 / 清空回收站 /
 * 孤儿清理），也有可恢复的批量移入（按条件筛选）；指南 `dialog` 要求破坏性确认把自动焦点给安全动作，批量写同样
 * 先落在取消上。不给标记的话 `Modal` 会落到
 * 首个可聚焦元素——header 那颗关闭钮，而忙碌档里它正是 `aria-disabled` 的死键。
 */
import { useCallback, type ReactNode } from 'react'
import { BULK_DANGER } from './trash-view.js'
import { Button } from './Button.js'
import { Modal } from './Modal.js'

export interface ConfirmDialogProps {
  readonly title: string
  readonly closeLabel: string
  readonly cancelLabel: string
  readonly confirmLabel: string
  readonly busy: boolean
  readonly onCancel: () => void
  readonly onConfirm: () => void
  /** 危险层级：实心红主按钮；缺省是普通 primary。 */
  readonly danger?: boolean
  /** 禁用确认按钮（例如未勾选任何条目时）。 */
  readonly confirmDisabled?: boolean
  /** 忙碌面的动作文案：busy 时主按钮换 `.sd-spinner` + 这句（缺省时维持现状，只置灰）。 */
  readonly busyLabel?: string
  readonly children?: ReactNode
}

export function ConfirmDialog({
  title,
  closeLabel,
  cancelLabel,
  confirmLabel,
  busy,
  onCancel,
  onConfirm,
  danger = false,
  confirmDisabled = false,
  busyLabel,
  children,
}: ConfirmDialogProps): ReactNode {
  // 关框规则各框共用一条：写入在飞时取消与关闭都拦住——框先消失而写还在跑，
  // 用户会以为「没动」；`Modal` 的遮罩 / X / Esc 都走同一个 `onClose`，取消键置灰与它同源。
  const close = useCallback(() => {
    if (!busy) onCancel()
  }, [busy, onCancel])
  const closeDisabled = busy
  return (
    <Modal
      open
      onClose={close}
      title={title}
      closeLabel={closeLabel}
      busy={busy}
      footer={
        <div className="sd-confirm-actions">
          <Button variant="outline" disabled={closeDisabled} onClick={close} data-modal-autofocus="">
            {cancelLabel}
          </Button>
          <Button
            variant="primary"
            {...(danger ? { style: BULK_DANGER } : {})}
            disabled={busy || confirmDisabled}
            onClick={onConfirm}
          >
            {busy && busyLabel !== undefined ? (
              <>
                <span className="sd-spinner" aria-hidden="true" />
                {busyLabel}
              </>
            ) : (
              confirmLabel
            )}
          </Button>
        </div>
      }
    >
      {children}
    </Modal>
  )
}
