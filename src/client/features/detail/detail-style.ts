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
  // 只给下限、不给定高：`HEAD` 的 sticky 包含块是这一层，定高会被滚动容器拉成首屏高，返回键跟着滚走。
  minHeight: '100%',
  minWidth: 0,
}

/** 返回键排在标题之后；标题排按紧凑按钮预留高度（父子切换不跳 6px）。`position: sticky`：长会话中段返回键仍在（触屏没有 Esc）。 */
export const HEAD_MIN_HEIGHT = 28
export const HEAD_PAD_BOTTOM = 6

export const HEAD: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 10,
  minHeight: HEAD_MIN_HEIGHT,
  position: 'sticky',
  top: 0,
  zIndex: 1,
  background: 'var(--dsw-alias-bg-base)',
  paddingBottom: HEAD_PAD_BOTTOM,
}

export const TITLE_LINE: CSSProperties = {
  ...ELLIPSIS,
  flex: '1 1 auto',
  minWidth: 0,
  fontSize: 15,
  fontWeight: 600,
  lineHeight: '22px',
}

export const BACK: CSSProperties = { flex: 'none' }

/** 保持超过 300ms 才出「正在读…」：本地读数通常在这之前落地；与宿主慢扫描提示同档。 */
export const HOLD_NOTICE_DELAY_MS = 300

export const HOLD_NOTICE: CSSProperties = {
  flex: 'none',
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--sd-label-tertiary)',
}

/** 会话信息表：行序按「认出 → 时间定位 → 精确核对 → 调试属性」排；长串省略、全称走 `title`。 */
export const META: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'auto 1fr',
  gap: '3px 12px',
  margin: '8px 0 0',
  fontSize: 12,
  lineHeight: '18px',
}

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

/** 计量行：可横着扫的数字，与表分开；不插中点分隔符——那是各语言自己的标点。 */
export const METRICS: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: '2px 14px',
  marginTop: 8,
  minWidth: 0,
  fontSize: 12,
  lineHeight: '18px',
}

export const METRIC = { display: 'inline-flex', gap: 6, minWidth: 0, maxWidth: '100%' } as CSSProperties

export const METRIC_LABEL = { flex: 'none', color: 'var(--sd-label-tertiary)', whiteSpace: 'nowrap' } as CSSProperties

export const METRIC_VALUE = {
  ...ELLIPSIS,
  ...TABULAR_NUMS,
  minWidth: 0,
} as CSSProperties

/** 行距取宿主 `--dsh-chat-flow-gap` 的换轮档 12px（我们相邻两条必然换轮）。 */
export const THREAD: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }

/**
 * 消息行照宿主 `MessageItem` / `AssistantMarkdown` 抄（来源 `app.asar` 里 `@deepseek-ai/dsh-client-ui-chat/lib/client.js`
 * 内联的 `MessageItem.module.css` 与 `AssistantMarkdown.module.css`，逐字声明）：只有用户有气泡，助手正文铺满栏（给助手画卡片会走形）；
 * 字号走 `--dsh-content-font-size`，宿主调内容字号时这里一起动。
 */
/** 提问目录跳过来的落位让位（`JUMP_SCROLL_MARGIN_PX`）：目标行停在 sticky 标题排之下而不是被它盖住。 */
export const USER_ROW: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-end',
  gap: 6,
  minWidth: 0,
  scrollMarginTop: JUMP_SCROLL_MARGIN_PX,
}

export const ASSISTANT_ROW: CSSProperties = { display: 'flex', flexDirection: 'column', minWidth: 0 }

/** 宿主是 `.userRow > .userStack > .bubble` 三层，宽度上限在中间层；这里一行一气泡，直接挂在气泡上（少一层）。 */
export const BUBBLE: CSSProperties = {
  background: 'var(--sd-specific-bubble)',
  borderRadius: 'var(--sd-radius-xl)',
  maxWidth: 'min(calc(var(--dsh-chat-content-width, 748px) * .702), 82%)',
  fontSize: 'var(--dsh-content-font-size, 14px)',
  lineHeight: 'calc(22px + var(--dsh-content-font-delta, 0px))',
  color: 'var(--dsw-alias-label-primary)',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  padding: '10px 16px',
  boxSizing: 'border-box',
}

/** 宿主的次级行字阶（`.referenceSummary` / `.retryRow` 那一族）：角色与时间就归它，不再自造 11px。 */
export const META_LINE: CSSProperties = {
  fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
  lineHeight: 'calc(18px + var(--dsh-content-font-delta-secondary, 0px))',
  color: 'var(--sd-label-tertiary)',
}

/** 对话块的信息行：角色 · 时间 + 行内复制。按 24px 的复制按钮撑行高（命中格下限），
 *  用户行靠父级的 `align-items: flex-end` 自己贴右，助手行铺左。 */
export const META_ROW: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  minHeight: 24,
  minWidth: 0,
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
