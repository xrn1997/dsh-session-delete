/** 详情壳与对话块共用的版面常量。工作步骤的对齐、响应式布局与交互样式见 layout-*.css。 */
import type { CSSProperties } from 'react'
import { ELLIPSIS, TABULAR_NUMS } from '../../ui/recipe.js'
import { JUMP_SCROLL_MARGIN_PX } from './use-question-outline.js'

export const JUMP_MISSING: CSSProperties = {
  gridColumn: '1 / -1',
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '6px 10px',
  borderRadius: 'var(--sd-radius-md)',
  background: 'var(--sd-button-ghost-active-fill)',
  color: 'var(--dsw-alias-label-secondary)',
  fontSize: 12,
  lineHeight: '17px',
}

const READING_INSET = 'var(--dsh-session-delete-reading-inset)'
// 外壳量的是正文列（含左右留白）。标题和下划线跟正文等宽，右侧工具单独占位。
const HEAD_TEXT_WIDTH = `calc(var(--dsh-session-delete-reading-width) - 2 * ${READING_INSET})`

export const SHELL: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
  boxSizing: 'border-box',
  width: '100%',
  padding: `23px ${READING_INSET} 38px`,
  minWidth: 0,
}

/** 左列为标题或返回入口，右列固定放视图工具。文字可以换行，不能把开关推到下一行。 */
export const HEAD: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto',
  alignItems: 'start',
  rowGap: 4,
  minWidth: 0,
  padding: `20px 20px 0 ${READING_INSET}`,
}

/** 右侧操作较宽时让预览徽标另起一行，避免把会话标题挤成单字列。 */
export const HEAD_TITLE_ROW: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'flex-start',
  gap: '4px 10px',
  minWidth: 0,
  maxWidth: HEAD_TEXT_WIDTH,
}

export const TITLE_LINE: CSSProperties = {
  flex: '1 1 auto',
  minWidth: 0,
}

/** 标题下的元信息可以使用两列的宽度。 */
export const HEAD_META: CSSProperties = {
  gridColumn: '1 / -1',
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '0 8px',
  minWidth: 0,
  maxWidth: HEAD_TEXT_WIDTH,
  minHeight: 27,
  marginTop: 3,
  paddingBottom: 13,
  borderBottom: '1px solid var(--dsw-alias-border-l2)',
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--sd-label-secondary)',
}

/** 元信息行里的项目 / 模型值：长路径与长模型串在行内收口，全文走 title。 */
export const HEAD_META_FACT: CSSProperties = {
  ...ELLIPSIS,
  minWidth: 0,
  maxWidth: '100%',
  color: 'var(--dsw-alias-label-secondary)',
}

/** 保持超过 300ms 才出「正在读…」：本地读数通常在这之前落地；与宿主慢扫描提示同档。 */
export const HOLD_NOTICE_DELAY_MS = 300

export const HOLD_NOTICE: CSSProperties = {
  flex: 'none',
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--sd-label-tertiary)',
}

/** 会话信息弹层属性表的一行（标签 + 值）：值可换成多行完整显示，不靠悬停看全。 */
export const META_LABEL = { color: 'var(--sd-label-tertiary)', whiteSpace: 'nowrap' } as CSSProperties

/** 值单元格：正文吃满剩余宽度，右侧留给复制钮；`alignItems: flex-start` 让钮跟着首行走。 */
export const META_ROW = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 6,
  margin: 0,
  minWidth: 0,
} as CSSProperties

export const META_VALUE = {
  ...TABULAR_NUMS,
  flex: '1 1 auto',
  minWidth: 0,
  overflowWrap: 'anywhere',
} as CSSProperties

export const META_CODE = {
  fontFamily: 'var(--ds-font-family-code)',
  fontSize: 11,
  color: 'var(--dsw-alias-label-secondary)',
} as CSSProperties

/** 会话信息弹层的计量网格格（标签 + 值）。 */
export const METRIC_LABEL = { flex: 'none', color: 'var(--sd-label-tertiary)', whiteSpace: 'nowrap' } as CSSProperties

export const METRIC_VALUE = {
  ...ELLIPSIS,
  ...TABULAR_NUMS,
  minWidth: 0,
} as CSSProperties

/** 正文线程：块之间的留白由各块的边距与轮次分隔线给。 */
export const THREAD: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 0, minWidth: 0 }

/** 提问行：编号徽标 + 提问标题 + 悬停复制的原文读写。 */
export const USER_ROW: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 12,
  minWidth: 0,
  color: 'var(--dsw-alias-label-primary)',
  scrollMarginTop: JUMP_SCROLL_MARGIN_PX,
}

export const ASK_BODY: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  flex: '1 1 auto',
  minWidth: 0,
}

export const ASK_NUM: CSSProperties = {
  display: 'inline-grid',
  placeContent: 'center',
  flex: 'none',
  minWidth: 28,
  height: 24,
  marginTop: 1,
  borderRadius: 6,
  background: 'color-mix(in srgb, var(--sd-link) 12%, transparent)',
  color: 'var(--sd-link)',
  fontSize: 12,
  fontWeight: 650,
  lineHeight: 1.1,
  fontVariantNumeric: 'tabular-nums',
}

export const ASK_TEXT: CSSProperties = {
  fontSize: 'calc(var(--dsh-content-font-size, 14px) + 3px)',
  lineHeight: 1.55,
  fontWeight: 600,
  color: 'var(--dsw-alias-label-primary)',
  overflowWrap: 'anywhere',
}

/** 助手信息行：星标 + 助手 + 时间 + 悬停在右侧的复制。 */
export const ASSISTANT_ROW: CSSProperties = { display: 'flex', flexDirection: 'column', minWidth: 0 }

export const ASSISTANT_BY: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  minHeight: 24,
  margin: '13px 0 6px',
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--sd-label-tertiary)',
}

export const BY_STAR: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  color: 'var(--sd-link)',
}

export const BY_ROLE: CSSProperties = {
  fontSize: 12.5,
  fontWeight: 550,
  color: 'var(--sd-label-secondary)',
}

/** 宿主的次级行字阶（`.referenceSummary` / `.retryRow` 那一族）：角色与时间就归它，不再自造 11px。 */
export const META_LINE: CSSProperties = {
  fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
  lineHeight: 'calc(18px + var(--dsh-content-font-delta-secondary, 0px))',
  color: 'var(--sd-label-tertiary)',
}

/** 读失败与写失败共用的那块（`role="status"`；播报口径与其未验证的边界以代码与测试为准）。 */
export const STATUS_BLOCK: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 10,
  padding: '12px 14px',
  background: 'var(--dsw-alias-bg-layer-2)',
  border: '0.5px solid var(--sd-border-l4)',
  borderRadius: 'var(--sd-radius-lg)',
}

/* ── 步骤内容与分页 ───────────────────────────────────────────── */

export const PLAIN_BODY: CSSProperties = {
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
  lineHeight: '20px',
  color: 'var(--dsw-alias-label-secondary)',
}

/** 工具参数/结果：等宽、保留换行、限高自滚——一段工具输出可能比整页还长。 */
export const CODE_BLOCK: CSSProperties = {
  margin: 0,
  padding: '12px 14px',
  color: 'var(--dsw-alias-label-primary)',
  background: 'var(--sd-markdown-code-block)',
  borderRadius: 'var(--sd-radius-lg)',
  font: 'var(--dsw-font-markdown-code-block, 13px/1.6 var(--ds-font-family-code, monospace))',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  maxHeight: 320,
  overflow: 'auto',
}

export const SECTION_LABEL: CSSProperties = {
  fontSize: 12,
  lineHeight: '18px',
  fontWeight: 500,
  color: 'var(--sd-label-secondary)',
}

export const TOOLBAR: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  flexWrap: 'wrap',
  minWidth: 0,
}

export const TRUNCATED: CSSProperties = {
  fontSize: 11,
  lineHeight: '16px',
  color: 'var(--sd-label-tertiary)',
}
