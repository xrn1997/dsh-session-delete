/**
 * 详情正文的**块渲染**：用户 / 助手 / 折叠块（思考、工具、注入、系统、压缩摘要）怎么画，
 * 以及「工作步骤」四档展开语义。块视图词汇（哪些块算过程内容、
 * 连续过程块怎么收组）住 `detail-blocks.ts`，这里只消费。
 */
import type { ReactElement, ReactNode } from 'react'
import { type CopyKey, type Translate } from '../../lib/copy.js'
import {
  ASSISTANT_ROW,
  BLOCK,
  BLOCK_BODY,
  BLOCK_META,
  BLOCK_ROW,
  BLOCK_SUMMARY,
  BLOCK_TITLE,
  BUBBLE,
  CODE_BLOCK,
  ERROR_TEXT,
  META_LINE,
  META_ROW,
  PLAIN_BODY,
  SECTION_LABEL,
  TRUNCATED,
  USER_ROW,
} from './detail-style.js'
import { firstLine, injectionLabel, markdownSummary, timeText, toolStatus } from './detail-text.js'
import {
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCopyOutlineRegular,
  IconWarningOutlineRegular,
} from '../../ui/icons.js'
import { MarkdownBody } from './markdown.js'
import { AttachmentStrip } from '../../ui/attachment-view.js'
import { Tooltip } from '../../ui/Tooltip.js'
import { useCopyAction } from '../../ui/use-clipboard-copy.js'
import {
  type TrashDetailBlockWire,
  type TrashDetailInjectionBlockWire,
  type TrashDetailTextBlockWire,
} from '../../../shared/wire.js'

/** 工作步骤展示档位（学宿主那四档；回收站轮次都已结束，所以只落成「过程块显示多少」）；判据住本文件的 `VIEW_MODES` 与 `tests/client/features/detail/`。 */
export type ViewMode = 'compact' | 'standard' | 'detailed' | 'verbose'

export const VIEW_MODES: readonly { readonly key: ViewMode; readonly label: CopyKey }[] = [
  { key: 'compact', label: 'detail.viewMode.compact' },
  { key: 'standard', label: 'detail.viewMode.standard' },
  { key: 'detailed', label: 'detail.viewMode.detailed' },
  { key: 'verbose', label: 'detail.viewMode.verbose' },
]

interface DisclosureProps {
  /** 折叠头只读块的 `kind` / `id`（`data-sd-block`、开合键）与 `time`（`data-block-time`，检索跳转按它说话）；
   *  块内容由 `children` 给。 */
  block: { readonly kind: TrashDetailBlockWire['kind']; readonly id: string; readonly time: number }
  label: string
  /** 悬停原文（标签是映射后的人话时用）；缺省与 `label` 相同。 */
  title?: string | undefined
  summary: string
  status?: { text: string; error: boolean }
  time: string
  open: boolean
  onToggle: (id: string) => void
  children: ReactNode
}

function Disclosure({ block, label, title, summary, status, time, open, onToggle, children }: DisclosureProps) {
  return (
    <div data-sd-block={block.kind} data-block-id={block.id} data-block-time={block.time} style={BLOCK}>
      <button
        type="button"
        className="sd-disclosure-row"
        data-expandable=""
        aria-expanded={open}
        onClick={() => onToggle(block.id)}
        style={BLOCK_ROW}
      >
        <span className="sd-disclosure-leading" style={{ marginRight: 0 }} aria-hidden="true">
          {open ? <IconChevronDownOutlineRegular size={14} /> : <IconChevronRightOutlineRegular size={14} />}
        </span>
        <span style={BLOCK_TITLE} title={title ?? label}>
          {label}
        </span>
        {summary === '' ? null : (
          <span style={BLOCK_SUMMARY} title={summary}>
            {summary}
          </span>
        )}
        {status === undefined ? null : (
          <span style={status.error ? { ...BLOCK_META, ...ERROR_TEXT } : BLOCK_META}>{status.text}</span>
        )}
        <span style={BLOCK_META}>{time}</span>
      </button>
      {open ? (
        <div data-sd-block-body style={BLOCK_BODY}>
          {children}
        </div>
      ) : null}
    </div>
  )
}

interface BlockRenderContext {
  open: ReadonlySet<string>
  toggle: (id: string) => void
  probe: string
  t: Translate
}

/** 单块载荷闸截断后的提示：各块共用同一句，别有的画省略号、有的只画字。 */
function TruncatedNote({ t }: { t: Translate }) {
  return <div style={TRUNCATED}>{t('detail.block.truncated')}</div>
}

interface CopyActionProps {
  readonly text: string
  readonly truncated: boolean
  readonly role: 'user' | 'assistant'
  readonly t: Translate
}

/** 复制按钮的按角色文案：读屏按按钮列表浏览时，一排「复制」分不清是哪条。 */
const COPY_LABEL: Readonly<Record<'user' | 'assistant', Readonly<Record<'plain' | 'truncated', CopyKey>>>> = {
  user: { plain: 'detail.copy.user', truncated: 'detail.copy.userTruncated' },
  assistant: { plain: 'detail.copy.assistant', truncated: 'detail.copy.assistantTruncated' },
}

/**
 * 每条对话消息一颗复制：文案按角色分（读屏按按钮列表浏览时，一排「复制」分不清是哪条），
 * 截断块的标签先把「拿到的是半截」说在前头。成功 / 失败除了换图标，还写进旁边的
 * `role="status"` 活区——视力与读屏用户拿到同一句。
 */
function CopyAction({ text, truncated, role, t }: CopyActionProps): ReactElement {
  const label = t(COPY_LABEL[role][truncated ? 'truncated' : 'plain'])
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

interface MetaRowProps {
  readonly role: 'user' | 'assistant'
  readonly time: number
  readonly text: string
  readonly truncated: boolean
  readonly t: Translate
}

/** 对话块的信息行：角色 · 时间 + 行内复制（角色名与复制标签同源）。纯附件块没有可复制的话，只画前半。 */
function MetaRow({ role, time, text, truncated, t }: MetaRowProps): ReactElement {
  return (
    <div style={META_ROW}>
      <span style={META_LINE}>
        {`${t(role === 'user' ? 'detail.role.user' : 'detail.role.assistant')} · ${timeText(time)}`}
      </span>
      {text === '' ? null : <CopyAction text={text} truncated={truncated} role={role} t={t} />}
    </div>
  )
}

function markdownFold(block: TrashDetailTextBlockWire, label: string, context: BlockRenderContext): ReactNode {
  const { open, toggle, probe, t } = context
  return (
    <Disclosure
      key={block.id}
      block={block}
      label={label}
      summary={markdownSummary(block.text)}
      time={timeText(block.time)}
      open={open.has(block.id)}
      onToggle={toggle}
    >
      <MarkdownBody text={block.text} t={t} probe={probe} />
      {block.truncated ? <TruncatedNote t={t} /> : null}
    </Disclosure>
  )
}

function plainFold(
  block: TrashDetailTextBlockWire | TrashDetailInjectionBlockWire,
  label: string,
  context: BlockRenderContext,
  title?: string,
): ReactNode {
  const { open, toggle, t } = context
  return (
    <Disclosure
      key={block.id}
      block={block}
      label={label}
      title={title}
      summary={firstLine(block.text)}
      time={timeText(block.time)}
      open={open.has(block.id)}
      onToggle={toggle}
    >
      <div style={PLAIN_BODY}>{block.text}</div>
      <AttachmentStrip attachments={block.attachments} t={t} align="start" />
      {block.truncated ? <TruncatedNote t={t} /> : null}
    </Disclosure>
  )
}

/** 块联合新增成员而 `renderBlock` 没跟上时这里编译失败；运行时只可能是前后半版本错配，画空不炸整栏。 */
function unhandledBlock(block: never): null {
  void block
  return null
}

export function renderBlock(block: TrashDetailBlockWire, context: BlockRenderContext): ReactNode {
  const { open, toggle, probe, t } = context
  switch (block.kind) {
    case 'user':
      return (
        <div key={block.id} data-sd-msg="user" data-block-id={block.id} data-block-time={block.time} style={USER_ROW}>
          <MetaRow role="user" time={block.time} text={block.text} truncated={block.truncated} t={t} />
          <AttachmentStrip attachments={block.attachments} t={t} align="end" />
          {/* 纯附件块没有可说的话 ⇒ 不铺一只空气泡；图/文件名就是这一条的内容。 */}
          {block.text === '' ? null : (
            <div data-sd-bubble style={BUBBLE}>
              {block.text}
            </div>
          )}
          {block.truncated ? <TruncatedNote t={t} /> : null}
        </div>
      )
    case 'assistant':
      return (
        <div
          key={block.id}
          data-sd-msg="assistant"
          data-block-id={block.id}
          data-block-time={block.time}
          style={ASSISTANT_ROW}
        >
          <MetaRow role="assistant" time={block.time} text={block.text} truncated={block.truncated} t={t} />
          <MarkdownBody text={block.text} t={t} probe={probe} />
          {block.truncated ? <TruncatedNote t={t} /> : null}
          <AttachmentStrip attachments={block.attachments} t={t} align="start" />
        </div>
      )
    case 'reasoning':
      return markdownFold(block, t('detail.block.reasoning'), context)
    case 'tool':
      return (
        <Disclosure
          key={block.id}
          block={block}
          label={block.name === '' ? t('detail.block.tool') : block.name}
          summary={firstLine(block.result) || firstLine(block.args)}
          status={{ text: toolStatus(block.status, t), error: block.status === 'error' }}
          time={timeText(block.time)}
          open={open.has(block.id)}
          onToggle={toggle}
        >
          <div style={SECTION_LABEL}>{t('detail.block.args')}</div>
          <pre style={CODE_BLOCK}>{block.args === '' ? '—' : block.args}</pre>
          <div style={SECTION_LABEL}>{t('detail.block.result')}</div>
          {block.status === 'unfinished' && block.result === '' ? (
            <div style={META_LINE}>{t('detail.block.noResult')}</div>
          ) : (
            <pre style={CODE_BLOCK}>{block.result === '' ? '—' : block.result}</pre>
          )}
          <AttachmentStrip attachments={block.attachments} t={t} align="start" />
          {block.argsTruncated || block.resultTruncated ? <TruncatedNote t={t} /> : null}
        </Disclosure>
      )
    case 'injection': {
      const label = injectionLabel(block.sourceKind, t)
      return plainFold(
        block,
        `${t('detail.block.injection')} · ${label.text}`,
        context,
        `${t('detail.block.injection')} · ${label.title}`,
      )
    }
    case 'system':
      return plainFold(block, t('detail.block.system'), context)
    case 'compaction':
      return markdownFold(block, t('detail.block.compaction'), context)
    default:
      return unhandledBlock(block)
  }
}
