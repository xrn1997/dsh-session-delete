/**
 * 详情正文的**块渲染**：用户 / 助手 / 折叠块（思考、工具、注入、系统、压缩摘要）怎么画，
 * 以及「工作步骤」四档展开语义。块视图词汇（哪些块算过程内容、
 * 连续过程块怎么收组）住 `detail-blocks.ts`，这里只消费。
 *
 * 阅读排版：用户块是编号提问行（`ask`），助手块是「助手 + 时间 + 复制」行 + 左对齐回复；
 * 工作步骤与提问、回复左对齐，收起时显示摘要，展开时显示原文。
 * 整条消息复制直接取 block.text。读渲染后的选区会丢失 Markdown 标记，还可能带上时间和按钮文案。
 */
import type { ReactNode } from 'react'
import { formatDateTime } from '../../lib/format.js'
import { type CopyKey, type Translate } from '../../lib/copy.js'
import {
  ASK_BODY,
  ASK_NUM,
  ASK_TEXT,
  ASSISTANT_BY,
  ASSISTANT_ROW,
  BY_ROLE,
  BY_STAR,
  CODE_BLOCK,
  META_LINE,
  PLAIN_BODY,
  SECTION_LABEL,
  TRUNCATED,
  USER_ROW,
} from './detail-style.js'
import { firstLine, injectionLabel, markdownSummary, timeText, toolStatus, toolSummary } from './detail-text.js'
import {
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconSparkOutlineRegular,
} from '../../ui/icons.js'
import { MarkdownBody } from './markdown.js'
import { CodeBlock } from './code-block.js'
import { CopyAction } from './copy-action.js'
import { AttachmentStrip } from '../../ui/attachment-view.js'
import {
  type TrashDetailBlockWire,
  type TrashDetailInjectionBlockWire,
  type TrashDetailTextBlockWire,
  type TrashDetailToolBlockWire,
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
  /** 折叠头只读类型、开合键和时间，块内容由 children 提供。 */
  block: { readonly kind: TrashDetailBlockWire['kind']; readonly id: string; readonly time: number }
  label: string
  /** 悬停原文（标签是映射后的人话时用）；缺省与 `label` 相同。 */
  title?: string | undefined
  summary: string
  status?: { text: string; kind: TrashDetailToolBlockWire['status'] }
  open: boolean
  onToggle: (id: string) => void
  children: ReactNode
}

function BlockTime({ time }: { time: number }) {
  if (time === 0) return null
  const timestamp = timeText(time)
  return (
    <time title={timestamp} aria-label={timestamp}>
      {formatDateTime(time, 'clock')}
    </time>
  )
}

function Disclosure({ block, label, title, summary, status, open, onToggle, children }: DisclosureProps) {
  return (
    <div
      className="sd-step"
      data-sd-block={block.kind}
      data-block-id={block.id}
      data-block-time={block.time}
      data-status={status?.kind}
    >
      <button type="button" className="sd-step-toggle" aria-expanded={open} onClick={() => onToggle(block.id)}>
        <span className="sd-step-title" title={title ?? label}>
          {label}
        </span>
        {open || summary === '' ? null : (
          <span className="sd-step-summary" title={summary}>
            {summary}
          </span>
        )}
        {status === undefined ? null : <span className="sd-step-status">{status.text}</span>}
        <BlockTime time={block.time} />
        {open ? <IconChevronDownOutlineRegular size={14} /> : <IconChevronRightOutlineRegular size={14} />}
      </button>
      {open ? (
        <div data-sd-block-body className="sd-step-body">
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
  /** 用户提问的序号（1 起，画成 01 / 02 徽标）。只有会话正文渲染会给。 */
  turn?: number | undefined
}

/** 单块载荷闸截断后的提示：各块共用同一句，别有的画省略号、有的只画字。 */
function TruncatedNote({ t }: { t: Translate }) {
  return <div style={TRUNCATED}>{t('detail.block.truncated')}</div>
}

/** 复制按钮的按角色文案：读屏按按钮列表浏览时，一排「复制」分不清是哪条。 */
const COPY_LABEL: Readonly<Record<'user' | 'assistant', Readonly<Record<'plain' | 'truncated', CopyKey>>>> = {
  user: { plain: 'detail.copy.user', truncated: 'detail.copy.userTruncated' },
  assistant: { plain: 'detail.copy.assistant', truncated: 'detail.copy.assistantTruncated' },
}

function markdownFold(block: TrashDetailTextBlockWire, label: string, context: BlockRenderContext): ReactNode {
  const { open, toggle, probe, t } = context
  return (
    <Disclosure
      key={block.id}
      block={block}
      label={label}
      summary={markdownSummary(block.text)}
      open={open.has(block.id)}
      onToggle={toggle}
    >
      <MarkdownBody text={block.text} t={t} probe={probe} truncated={block.truncated} />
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
  const { open, toggle, probe, t, turn } = context
  switch (block.kind) {
    case 'user': {
      return (
        <div
          key={block.id}
          data-sd-msg="user"
          data-block-id={block.id}
          data-block-time={block.time}
          className="sd-turn-ask"
          style={USER_ROW}
        >
          {turn === undefined ? null : (
            <span className="sd-turn-num" style={ASK_NUM} aria-hidden="true">
              {String(turn).padStart(2, '0')}
            </span>
          )}
          <div style={ASK_BODY}>
            {block.text === '' ? null : <div style={ASK_TEXT}>{block.text}</div>}
            <AttachmentStrip attachments={block.attachments} t={t} align="start" />
            {block.truncated ? <TruncatedNote t={t} /> : null}
          </div>
          {block.text === '' ? null : (
            <CopyAction text={block.text} label={t(COPY_LABEL.user[block.truncated ? 'truncated' : 'plain'])} t={t} />
          )}
        </div>
      )
    }
    case 'assistant': {
      return (
        <div
          key={block.id}
          data-sd-msg="assistant"
          data-block-id={block.id}
          data-block-time={block.time}
          className="sd-turn-assistant"
          style={ASSISTANT_ROW}
        >
          <div className="sd-by" style={ASSISTANT_BY}>
            <span className="sd-by-star" style={BY_STAR} aria-hidden="true">
              <IconSparkOutlineRegular size={16} />
            </span>
            <strong style={BY_ROLE}>{t('detail.role.assistant')}</strong>
            <BlockTime time={block.time} />
            {block.text === '' ? null : (
              <CopyAction
                text={block.text}
                label={t(COPY_LABEL.assistant[block.truncated ? 'truncated' : 'plain'])}
                t={t}
              />
            )}
          </div>
          <div className="sd-turn-reply">
            <MarkdownBody text={block.text} t={t} probe={probe} truncated={block.truncated} />
            {block.truncated ? <TruncatedNote t={t} /> : null}
            <AttachmentStrip attachments={block.attachments} t={t} align="start" />
          </div>
        </div>
      )
    }
    case 'reasoning':
      return markdownFold(block, t('detail.block.reasoning'), context)
    case 'tool':
      return (
        <Disclosure
          key={block.id}
          block={block}
          label={block.name === '' ? t('detail.block.tool') : block.name}
          summary={toolSummary(block.result, block.args)}
          status={{ text: toolStatus(block.status, t), kind: block.status }}
          open={open.has(block.id)}
          onToggle={toggle}
        >
          <div style={SECTION_LABEL}>{t('detail.block.args')}</div>
          <CodeBlock
            text={block.args}
            label={t(block.argsTruncated ? 'detail.copy.toolArgsTruncated' : 'detail.copy.toolArgs')}
            t={t}
            preStyle={CODE_BLOCK}
          />
          <div style={SECTION_LABEL}>{t('detail.block.result')}</div>
          {block.status === 'unfinished' && block.result === '' ? (
            <div style={META_LINE}>{t('detail.block.noResult')}</div>
          ) : (
            <CodeBlock
              text={block.result}
              label={t(block.resultTruncated ? 'detail.copy.toolResultTruncated' : 'detail.copy.toolResult')}
              t={t}
              preStyle={CODE_BLOCK}
            />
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
