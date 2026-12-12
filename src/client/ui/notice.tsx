/**
 * 一段**状态回执行**：清理后的中性 / 成功 / 警告摘要。不是失败块，也不冒充检查状态；没有话说时整块不画。
 * 住中立模块（回收站面板与「维护」档共用）：面板不该为一个回执行去 import 维护段模块。
 */
import type { ComponentType, ReactElement } from 'react'
import { CARD } from './trash-view.js'
import { IconCheckCircleOutlineRegular, IconWarningOutlineRegular } from './icons.js'

export interface NoticeProps {
  readonly message: string | null
  /** 旧面板块用过的下边距；「维护」档段内间距由父级 gap 给，默认不加。 */
  readonly gapBelow?: boolean
  /** 默认 warning（附件失败 / 跳过、孤儿清理回执）；纯成功回执用 success，中性说明用 muted，失败原文用 error。 */
  readonly tone?: 'warning' | 'success' | 'muted' | 'error'
  /** 旧面板块的 `data-dsh-session-delete` 槽位名（测试与样式钩子兼容）；省略则不渲染该属性。 */
  readonly slot?: string
}

interface ToneLook {
  readonly Icon: ComponentType<{ readonly size?: number }>
  readonly iconColor: string
  readonly textColor?: string
  /** 图标与首行的视觉对齐；只有原维护段的中性 / 失败块带这 2px。 */
  readonly iconTop?: number
}

const TONES: Record<NonNullable<NoticeProps['tone']>, ToneLook> = {
  warning: { Icon: IconWarningOutlineRegular, iconColor: 'var(--dsw-alias-state-warn-primary)' },
  success: { Icon: IconCheckCircleOutlineRegular, iconColor: 'var(--dsw-alias-state-success-primary)' },
  muted: {
    Icon: IconWarningOutlineRegular,
    iconColor: 'var(--sd-label-tertiary)',
    textColor: 'var(--dsw-alias-label-secondary)',
    iconTop: 2,
  },
  error: {
    Icon: IconWarningOutlineRegular,
    iconColor: 'var(--dsw-alias-state-error-primary)',
    textColor: 'var(--dsw-alias-state-error-primary)',
    iconTop: 2,
  },
}

export function Notice({ message, gapBelow = false, tone = 'warning', slot }: NoticeProps): ReactElement | null {
  if (message === null) return null
  const look = TONES[tone]
  return (
    <div
      data-dsh-session-delete={slot}
      role="status"
      style={{
        ...CARD,
        alignItems: 'flex-start',
        gap: 10,
        padding: '10px 12px',
        ...(gapBelow ? { marginBottom: 10 } : {}),
      }}
    >
      <span
        style={{
          display: 'inline-flex',
          flex: 'none',
          color: look.iconColor,
          ...(look.iconTop === undefined ? {} : { paddingTop: look.iconTop }),
        }}
        aria-hidden="true"
      >
        <look.Icon size={15} />
      </span>
      <span
        style={{
          flex: '1 1 auto',
          minWidth: 0,
          wordBreak: 'break-word',
          fontSize: 12,
          lineHeight: '17px',
          ...(look.textColor === undefined ? {} : { color: look.textColor }),
        }}
      >
        {message}
      </span>
    </div>
  )
}
