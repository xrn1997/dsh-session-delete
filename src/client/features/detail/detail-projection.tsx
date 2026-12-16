/**
 * 两档详情投影的**共用铺管**：`SessionDetail` 的公共面在这里映射一次。
 *
 * 回收站与归档各写一份「frame + 同一串 shell 属性」的 JSX，属性名一漂就得两处同步；这一层只做
 * 公共面的转发，投影差异（谁作 subjectId、标题怎么起、信息表几行、元信息读数、子会话段怎么造）仍归各自的
 * `trash-detail.tsx` / `archive-detail.tsx`。
 */
import type { ReactElement } from 'react'
import type { Translate } from '../../lib/copy.js'
import type { SessionDetailWire } from '../../../shared/wire.js'
import {
  SessionDetail,
  type DetailInfoRow,
  type DetailJump,
  type DetailNav,
  type SessionDetailProps,
} from './session-detail.js'
import type { useSubagentSection } from './subagent-section.js'

/** 两档详情共用的 shell 面：帧之外的那九格，`TrashDetailProps` / `ArchiveDetailProps` 都从这里长。 */
export interface DetailShellProps {
  readonly busy: boolean
  readonly wide: boolean
  readonly onRetry: () => void
  readonly onBack: () => void
  readonly detailNav: DetailNav
  readonly jump?: DetailJump | undefined
  readonly onJumpDone?: (() => void) | undefined
  readonly notice?: string | null
  /** 多选态下详情仍是普通阅读，只在标题旁标一颗「多选预览」。 */
  readonly previewing?: boolean
  readonly t: Translate
}

export interface DetailProjectionProps<S, D extends SessionDetailWire> {
  readonly frame: SessionDetailProps<S, D>['frame']
  readonly subjectId: string
  readonly head: SessionDetailProps<S, D>['head']
  readonly facts?: SessionDetailProps<S, D>['facts']
  readonly infoRows: readonly DetailInfoRow[]
  readonly subagents?: ReturnType<typeof useSubagentSection>
  readonly shell: DetailShellProps
}

export function DetailProjection<S, D extends SessionDetailWire>({
  frame,
  subjectId,
  head,
  facts,
  infoRows,
  subagents,
  shell,
}: DetailProjectionProps<S, D>): ReactElement {
  return (
    <SessionDetail
      frame={frame}
      subjectId={subjectId}
      head={head}
      {...(facts === undefined ? {} : { facts })}
      infoRows={infoRows}
      {...(subagents === undefined ? {} : { subagents })}
      busy={shell.busy}
      wide={shell.wide}
      onRetry={shell.onRetry}
      onBack={shell.onBack}
      detailNav={shell.detailNav}
      {...(shell.jump === undefined ? {} : { jump: shell.jump })}
      {...(shell.onJumpDone === undefined ? {} : { onJumpDone: shell.onJumpDone })}
      {...(shell.notice === undefined ? {} : { notice: shell.notice })}
      {...(shell.previewing === undefined ? {} : { previewing: shell.previewing })}
      t={shell.t}
    />
  )
}
