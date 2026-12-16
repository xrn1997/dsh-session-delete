/**
 * 详情壳的**版面常量**：外壳、标题行、信息表、计量行、正文块与折叠头、工具行与错误字色。
 *
 * 为什么单拎一个文件：这些是纯数据（`CSSProperties` 字面量），改版式要一次改一片、而改逻辑的人不该在
 * 250 行样式里翻正文代码。消费方只有详情壳、块渲染与子会话段三处。
 */
import type { CSSProperties } from 'react'
import { ELLIPSIS, TABULAR_NUMS } from '../../ui/recipe.js'
import { JUMP_SCROLL_MARGIN_PX } from './use-question-outline.js'

export const JUMP_MISSING: CSSProperties = {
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

export const SHELL: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
  boxSizing: 'border-box',
  width: '100%',
  maxWidth: 860,
  margin: '0 auto',
  padding: '21px clamp(20px, 3.2cqw, 36px) 38px',
  minWidth: 0,
}

/** 固定标题区（样稿 headline）：返回条在窄档 / 子会话视图时挂在它上面。 */
export const HEAD: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  minWidth: 0,
  padding: '18px clamp(20px, 3.2cqw, 32px) 12px',
}

export const TITLE_LINE: CSSProperties = {
  flex: '1 1 auto',
  minWidth: 0,
  fontSize: 'clamp(19px, 2.2cqw, 22px)',
  fontWeight: 650,
  lineHeight: 1.35,
  letterSpacing: '-0.3px',
  overflowWrap: 'anywhere',
}

/** 标题下的元信息行：项目 · 模型 · 会话信息 · 子会话 · 右侧视图工具。 */
export const HEAD_META: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '0 8px',
  minWidth: 0,
  minHeight: 27,
  marginTop: 5,
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--sd-label-secondary)',
}

/** 元信息行里的视图工具组：钉在行尾，目录开合不改 headline 宽度，所以位置不换。 */
export const VIEW_TOOLS: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 3,
  marginLeft: 'auto',
  minWidth: 0,
}

/** 窄档 / 子会话视图的返回条：挂在固定标题区顶部。 */
export const HEAD_BACKBAR: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  minHeight: 46,
  padding: '0 14px',
  borderBottom: '1px solid var(--dsw-alias-border-l2)',
  background: 'var(--dsw-alias-bg-base)',
}

export const HEAD_CHILDBAR: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 8,
  minHeight: 42,
  padding: '6px 16px',
  borderBottom: '1px solid var(--dsw-alias-border-l2)',
  background: 'color-mix(in srgb, var(--dsw-specific-sidebar-fill) 55%, var(--dsw-alias-bg-base))',
  fontSize: 11,
  lineHeight: '16px',
  color: 'var(--sd-label-tertiary)',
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

/** 会话信息弹层属性表的一行（标签 + 值）：长串省略、全称走 `title`。 */
export const META_LABEL = { color: 'var(--sd-label-tertiary)', whiteSpace: 'nowrap' } as CSSProperties

export const META_VALUE = {
  ...ELLIPSIS,
  ...TABULAR_NUMS,
  margin: 0,
  minWidth: 0,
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

/** 正文线程：块之间的留白由各块的边距与轮次分隔线给（样稿的 turn + turn）。 */
export const THREAD: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 0, minWidth: 0 }

/** 提问行（样稿 ask）：编号徽标 + 提问标题 + 悬停复制的原文读写。 */
export const USER_ROW: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 10,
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
  minWidth: 24,
  height: 23,
  marginTop: 2,
  padding: '0 5px',
  borderRadius: 6,
  background: 'color-mix(in srgb, var(--sd-link) 12%, transparent)',
  color: 'var(--sd-link)',
  fontSize: 11.5,
  fontWeight: 650,
  lineHeight: 1.1,
  fontVariantNumeric: 'tabular-nums',
}

export const ASK_TEXT: CSSProperties = {
  fontSize: 'calc(var(--dsh-content-font-size, 14px) + 2px)',
  lineHeight: 1.55,
  fontWeight: 600,
  color: 'var(--dsw-alias-label-primary)',
  overflowWrap: 'anywhere',
}

/** 助手信息行（样稿 by）：星标 + 助手 + 时间 + 悬停在右侧的复制。 */
export const ASSISTANT_ROW: CSSProperties = { display: 'flex', flexDirection: 'column', minWidth: 0 }

export const ASSISTANT_BY: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 7,
  minHeight: 23,
  margin: '14px 0 7px',
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--sd-label-tertiary)',
}

export const BY_STAR: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  padding: '0 2px',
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

/* ── 块与折叠头 ───────────────────────────────────────────── */

export const BLOCK: CSSProperties = { display: 'flex', flexDirection: 'column', minWidth: 0 }

/** 折叠头：与清单组头共用 `sd-disclosure-row` 的布局/悬停/无障碍；这里把 button 的 UA 样式压掉。 */
export const BLOCK_ROW: CSSProperties = {
  background: 'none',
  border: 'none',
  padding: 0,
  font: 'inherit',
  textAlign: 'start',
  width: '100%',
  minWidth: 0,
  gap: 8,
}

/** 标签不参与收缩：摘要是 `1 1 auto`，标签若也可缩，长结果会把「工具调用 / 来源」挤成几个字。
 *  颜色不跟 `.sd-disclosure-row` 继承：标签提 secondary、摘要留 tertiary，否则同色糊成一句。 */
export const BLOCK_TITLE: CSSProperties = {
  ...ELLIPSIS,
  flex: 'none',
  maxWidth: '50%',
  fontWeight: 500,
  color: 'var(--dsw-alias-label-secondary)',
  fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
}

export const BLOCK_SUMMARY: CSSProperties = {
  ...ELLIPSIS,
  flex: '1 1 auto',
  minWidth: 0,
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--sd-label-tertiary)',
}

export const BLOCK_META: CSSProperties = {
  flex: 'none',
  fontSize: 11,
  lineHeight: '18px',
  color: 'var(--sd-label-tertiary)',
  whiteSpace: 'nowrap',
}

export const BLOCK_BODY: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  padding: '8px 0 4px calc(22px + var(--dsh-content-font-delta, 0px))',
  minWidth: 0,
}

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
  padding: '8px 10px',
  background: 'var(--dsw-alias-bg-layer-2)',
  border: '0.5px solid var(--sd-border-l4)',
  borderRadius: 'var(--sd-radius-md)',
  fontFamily: 'var(--ds-font-family-code)',
  fontSize: 12,
  lineHeight: '18px',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  maxHeight: 320,
  overflow: 'auto',
}

export const SECTION_LABEL: CSSProperties = {
  fontSize: 11,
  lineHeight: '16px',
  color: 'var(--sd-label-tertiary)',
}

/** 标准档「工作步骤」展开后的过程块容器：再缩进一档，与折叠头的前导对齐。 */
export const PROCESS_BODY: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  padding: '2px 0 4px calc(22px + var(--dsh-content-font-delta, 0px))',
  minWidth: 0,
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

export const ERROR_TEXT: CSSProperties = { color: 'var(--dsw-alias-state-error-primary)' }
