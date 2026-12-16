/**
 * 详情栏的**壳级控制面**：目录壳（`DetailPane`）把标题区槽位与提问目录的开合手柄交给 `SessionDetail`。
 * 标题区在滚动容器之外（样稿 v2 的 headline），所以由壳先留出固定槽；开合状态仍由 `QuestionOutline` 持有。
 */
import { createContext, useContext, type RefObject } from 'react'

/** 目录壳交给元信息行按钮的控制面：当前开合、条数、切换动作与按钮 ref（收起 / Esc 后焦点归还）。 */
export interface OutlineControl {
  readonly open: boolean
  readonly count: number
  readonly toggleRef: RefObject<HTMLButtonElement | null>
  readonly onToggle: () => void
}

export interface DetailChrome {
  /** 详情栏顶部标题区槽位（挂载后才有）；标题与元信息行 portal 进来，不随正文滚走。 */
  readonly headSlot: HTMLElement | null
  /** 没有提问时没有目录控制；视图档位仍住元信息行。 */
  readonly outline: OutlineControl | null
  /** 详情栏是否窄到放不下常驻目录：窄档目录走抽屉。 */
  readonly narrow: boolean
}

export const DetailChromeContext = createContext<DetailChrome | null>(null)

export function useDetailChrome(): DetailChrome | null {
  return useContext(DetailChromeContext)
}
