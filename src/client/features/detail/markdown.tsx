/**
 * 回收站详情里的**一段会话正文 → 排版后的 DOM**。用 `react-markdown`（普通 npm 包，inline 进浏览器半
 * 产物，不是宿主包）。三条收口：① 原始 HTML 不进 DOM（默认转义成字面文本、落不成节点）；② 链接与图片
 * 不给它开新面（链接渲染成纯文本 + `title`，图片本地化占位——正文图片路径属于会话当时的 cwd）；
 * ③ 打开 GFM（表格与任务列表）。
 *
 * 围栏代码块另给一颗复制：写进剪贴板的是这一块的原文（去掉解析器补的尾换行），不是整条消息
 * （整条消息的复制在块的信息行）。
 */
import { memo, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Translate } from '../../lib/copy.js'
import { CodeBlock } from './code-block.js'

/** 锚文本保留，URL 只进 `title`——不产生任何可跳转的东西。 */
const AnchorAsText = ({ href, children }: { href?: string; children?: ReactNode }) => (
  <span className="sd-md-link" title={href ?? ''}>
    {children}
  </span>
)

/** 图片在回收站里读不到（路径属于会话当时的 cwd），只把 alt 说清楚。 */
const ImageAsText = ({ alt, src, t }: { alt?: string | undefined; src?: string | undefined; t: Translate }) => (
  <span className="sd-md-image" title={src ?? ''}>
    {alt && alt !== '' ? t('detail.image.alt', { alt }) : t('detail.image')}
  </span>
)

/**
 * hast 节点的窄镜像（只用 `type` / `value` / `children`）：宿主类型不进来，这里只认得出文本。
 * 复制取的是节点树里的原文，不读 DOM——按钮与 `pre` 谁先挂载都不影响结果。
 */
interface HastNode {
  readonly type: string
  readonly value?: string | undefined
  readonly children?: readonly HastNode[] | undefined
}

function textOf(node: HastNode): string {
  if (node.type === 'text') return node.value ?? ''
  return (node.children ?? []).map(textOf).join('')
}

/**
 * 围栏块的 hast 文本总带解析器补的一个尾换行（`a\n\n` 是块内本来就有空行）：复制前只去掉这一个，
 * 粘贴才不会凭空多一行空行，也不会吃掉作者写的空行。
 */
function copyTextOf(node: HastNode): string {
  const text = textOf(node)
  return text.endsWith('\n') ? text.slice(0, -1) : text
}

/** `pre` 的 props 里 `node` 是 hast 元素；`Components` 传下来的字段比这里用到的多，按结构收窄。 */
type MarkdownPreProps = ComponentPropsWithoutRef<'pre'> & { node?: HastNode | undefined }

function componentsFor(t: Translate, truncated: boolean): Components {
  const codeLabel = t(truncated ? 'detail.copy.codeTruncated' : 'detail.copy.code')
  // `Components` 的可选键在 EOPT 下不含显式 undefined；这里挂进去的永远是组件本体，取值面按非 undefined 收窄。
  return {
    a: AnchorAsText as NonNullable<Components['a']>,
    img: ((props) => <ImageAsText {...props} t={t} />) as NonNullable<Components['img']>,
    pre: ((props: MarkdownPreProps) => (
      <CodeBlock text={props.node === undefined ? '' : copyTextOf(props.node)} label={codeLabel} t={t}>
        {props.children}
      </CodeBlock>
    )) as NonNullable<Components['pre']>,
  }
}

/**
 * `memo` 是必需的而不是优化：`react-markdown@10.1.0` 里**一处 memoization 都没有**，面板任何一次重渲
 * （悬停、↑↓、「刚刚移入回收站」那句要读 `Date.now()`）都会走到这里 ⇒ 不按住就是每条助手回复每拍重解析一遍。
 * 按住条件是 `text`、截断位与探针 `probe`（按当前 locale 现算的译文，专给 comparator 当「换语言了没」的读数；
 * 「借哪句」的知识住 `copy.ts` 的 `localeProbe`，调用方一律 `probe={localeProbe(t)}`）。
 */
export const MarkdownBody = memo(
  function MarkdownBody({
    text,
    t,
    truncated,
  }: {
    text: string
    t: Translate
    probe: string
    /** 单块载荷闸：按钮上先说清拿到的是半截，与消息复制的口径一致。 */
    truncated: boolean
  }): ReactNode {
    return (
      <div className="sd-md" data-dsh-session-delete="md">
        <Markdown remarkPlugins={[remarkGfm]} components={componentsFor(t, truncated)}>
          {text}
        </Markdown>
      </div>
    )
  },
  (prev, next) => prev.text === next.text && prev.probe === next.probe && prev.truncated === next.truncated,
)
