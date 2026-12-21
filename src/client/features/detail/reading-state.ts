/** 详情正文的阅读态（工作步骤档位与展开项）与初值：切换主体时还原。 */
import type { ViewMode } from './block-render.js'

/** 工作步骤的档位和展开项决定正文高度，返回父会话时须先还原它们，再恢复滚动位置。 */
export interface ReadingState {
  readonly subjectId: string
  readonly mode: ViewMode
  readonly openGroups: ReadonlySet<string>
  readonly open: ReadonlySet<string>
}

export function initialReading(subjectId: string): ReadingState {
  return { subjectId, mode: 'standard', openGroups: new Set(), open: new Set() }
}
