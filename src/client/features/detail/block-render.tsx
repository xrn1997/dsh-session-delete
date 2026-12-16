/**
 * 详情正文的**块渲染**：用户 / 助手 / 折叠块（思考、工具、注入、系统、压缩摘要）怎么画，
 * 以及「工作步骤」四档展开语义。块视图词汇（哪些块算过程内容、
 * 连续过程块怎么收组）住 `detail-blocks.ts`，这里只消费。
 *
 * 样稿 v2 的阅读排版：用户块是编号提问行（`ask`），助手块是「助手 + 时间 + 复制」行 + 左对齐回复；
 * 折叠块沿用宿主 DisclosureRow 的折叠头，不再套对话气泡。
 */
import type { ReactNode } from 'react'
import { type CopyKey, type Translate } from '../../lib/copy.js'
import {
  ASK_BODY,
  ASK_NUM,
  ASK_TEXT,
  ASSISTANT_BY,
  ASSISTANT_ROW,
  BLOCK,
  BLOCK_BODY,
  BLOCK_META,
  BLOCK_ROW,
  BLOCK_SUMMARY,
  BLOCK_TITLE,
  BY_ROLE,
  BY_STAR,
  CODE_BLOCK,
  ERROR_TEXT,
  META_LINE,
  PLAIN_BODY,
  SECTION_LABEL,
  TRUNCATED,
  USER_ROW,
} from './detail-style.js'
import { firstLine, injectionLabel, markdownSummary, timeText, toolStatus } from './detail-text.js'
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
  /** 用户提问的序号（1 起，样稿的 01 / 02 徽标）。只有会话正文渲染会给。 */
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
      time={timeText(block.time)}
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
    case 'assistant':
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
            <span style={BY_STAR} aria-hidden="true">
              <IconSparkOutlineRegular size={18} />
            </span>
            <strong style={BY_ROLE}>{t('detail.role.assistant')}</strong>
            {block.time === 0 ? null : <time>{timeText(block.time)}</time>}
            {block.text === '' ? null : (
              <CopyAction
                text={block.text}
                label={t(COPY_LABEL.assistant[block.truncated ? 'truncated' : 'plain'])}
                t={t}
              />
            )}
          </div>
          <MarkdownBody text={block.text} t={t} probe={probe} truncated={block.truncated} />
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
