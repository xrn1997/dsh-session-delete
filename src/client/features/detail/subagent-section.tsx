/** 子会话列表在独立的侧栏里滚动，展开时不会把父会话正文推走。
 *  入口留在标题下，放进提问目录会让没有提问的会话失去入口。 */
import { useState } from 'react'
import { preferredNameOf } from '../../../shared/display-name.js'
import { agoText, type Translate } from '../../lib/copy.js'
import { fileSizeText } from '../../lib/format.js'
import { intentPrefetchHandlers, useDelayedPrefetch } from '../../state/use-prefetch.js'
import { IconBranchOutlineRegular, IconChevronRightOutlineRegular } from '../../ui/icons.js'
import { Modal } from '../../ui/Modal.js'

/** 显示名顺序走 preferredNameOf。 */
export function rowName(row: { readonly label?: string | undefined; readonly title: string }, t: Translate): string {
  const name = preferredNameOf(row)
  return name === '' ? t('common.untitled') : name
}

interface SubagentChild {
  readonly id: string
  readonly name: string
  readonly sizeBytes: number | undefined
  /** 回收站用移入时间，归档用最后活动时间。 */
  readonly at: number | undefined
}

export interface SubagentList {
  readonly rows: readonly SubagentChild[]
  /** 列表被截断时由后端提供总数。大小合计也取后端读数，避免漏算未列出的子会话。 */
  readonly total: number | undefined
  readonly totalSizeBytes: number | undefined
  readonly sizeAbsentText?: string
  readonly note: string
}

interface SubagentSectionProps {
  readonly list: SubagentList
  readonly parentTitle: string
  readonly onOpenChild: (id: string) => void
  readonly onPrefetchChild: ((id: string) => void) | undefined
  readonly t: Translate
}

export function SubagentSection({ list, parentTitle, onOpenChild, onPrefetchChild, t }: SubagentSectionProps) {
  const [open, setOpen] = useState(false)
  const prefetchChild = useDelayedPrefetch((id: string): void => {
    onPrefetchChild?.(id)
  })
  const { rows, total, totalSizeBytes, sizeAbsentText, note } = list
  const count = total ?? rows.length
  const label = t('detail.subagents.label')
  const now = Date.now()

  return (
    <>
      <button
        type="button"
        className="sd-sub-btn sd-subagents-trigger"
        data-dsh-session-delete="session-subagents-toggle"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={t('detail.subagents.expand')}
        onClick={() => setOpen(true)}
      >
        <IconBranchOutlineRegular size={14} aria-hidden="true" />
        <span>{label}</span>
        <span className="sd-subagents-count">{count}</span>
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title={label} closeLabel={t('common.close')}>
        <div className="sd-subagent-sheet" data-dsh-session-delete="session-subagents">
          <h2 className="sd-sheet-title" title={parentTitle}>
            {parentTitle}
          </h2>
          <div className="sd-subagent-meta">
            <span>{t('trash.row.subagents', { n: count })}</span>
            {totalSizeBytes === undefined ? null : (
              <span>{t('archive.footer.total', { size: fileSizeText(totalSizeBytes) })}</span>
            )}
          </div>
          <div className="sd-subagent-note">{note}</div>
          {total !== undefined && total > rows.length ? (
            <div className="sd-subagent-note" data-dsh-session-delete="session-subagents-truncated">
              {t('detail.subagents.truncated', { shown: rows.length, total })}
            </div>
          ) : null}
          <ul className="sd-subagent-list" data-dsh-session-delete="session-subagent-list">
            {open &&
              rows.map((row) => (
                <li key={row.id}>
                  <button
                    type="button"
                    className="sd-subagent-row"
                    data-dsh-session-delete="session-subagent-row"
                    data-session-id={row.id}
                    title={t('detail.subagents.open')}
                    {...intentPrefetchHandlers(prefetchChild, row.id)}
                    onClick={() => {
                      setOpen(false)
                      onOpenChild(row.id)
                    }}
                  >
                    <IconBranchOutlineRegular size={16} aria-hidden="true" />
                    <span className="sd-subagent-content">
                      <span className="sd-subagent-name" title={row.name}>
                        {row.name}
                      </span>
                      <span className="sd-subagent-meta">
                        <span>
                          {row.sizeBytes === undefined ? (sizeAbsentText ?? '—') : fileSizeText(row.sizeBytes)}
                        </span>
                        {row.at === undefined ? null : <span>{agoText(row.at, now, t)}</span>}
                      </span>
                    </span>
                    <IconChevronRightOutlineRegular size={14} aria-hidden="true" />
                  </button>
                </li>
              ))}
          </ul>
        </div>
      </Modal>
    </>
  )
}
