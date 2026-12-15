/**
 * 一段代码（Markdown 围栏块或工具参数 / 结果）与它右上角的复制按钮。
 *
 * 写进剪贴板的永远是无损原文；空载荷不给按钮（没有可复制的话）。`—` 只给**没有渲染内容**的空载荷
 * （工具块的空参数 / 空结果）；Markdown 围栏块即使为空也带着自己的 `code` 子节点，按原文画空代码卡。
 * Markdown 那边把 `pre` 的子节点原样递进来（保留语言类），工具块只有一段文本、直接画。
 */
import type { CSSProperties, ReactElement, ReactNode } from 'react'
import type { Translate } from '../../lib/copy.js'
import { CopyAction } from './copy-action.js'

export interface CodeBlockProps {
  /** 点击复制的内容；同时是没给 `children` 时的正文。 */
  readonly text: string
  readonly label: string
  readonly t: Translate
  /** 工具块的行间代码用（`CODE_BLOCK`）；Markdown 围栏块留给 `.sd-md pre` 的排版。 */
  readonly preStyle?: CSSProperties | undefined
  /** Markdown 已画好的 `code` 元素；缺省时画 `text`。 */
  readonly children?: ReactNode
}

export function CodeBlock({ text, label, t, preStyle, children }: CodeBlockProps): ReactElement {
  return (
    <div className="sd-code-copy" data-dsh-session-delete="detail-code">
      <pre style={preStyle}>{children ?? (text === '' ? '—' : text)}</pre>
      {text === '' ? null : <CopyAction text={text} label={label} t={t} />}
    </div>
  )
}
