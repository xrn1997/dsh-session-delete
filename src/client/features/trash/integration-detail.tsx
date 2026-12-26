/** 清单提供只读定位，写入资格只控制操作。回收站仍需先核实条目归属。 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { SessionDetailWire, TrashEntryWire } from '../../../shared/wire.js'
import type { RemoteOutcome } from '../../api/remote.js'
import type { Translate } from '../../lib/copy.js'
import { GROUP_PAGE_SIZE } from './use-list-selection.js'
import { IconLinkOutlineRegular } from '../../ui/icons.js'
import { detailNameOf, displayNameOf } from '../../ui/trash-view.js'
import {
  CopyAction,
  DetailBack,
  NO_DETAIL_OUTLINE,
  SessionDetail,
  sessionInfoRows,
  useDetailReader,
  useDetailFrame,
  useTrashDetailReader,
} from '../detail/index.js'
import { DetailPane } from './detail-pane.js'
import { integrationRole, STATUS_FILTERS, type IntegrationItem } from './integration-rows.js'
import { ListEmpty, ListLoading, ListNotice } from './session-list.js'
import { TrashDetail } from './trash-detail.js'
import type { TrashPanelDeps } from './trash-panel.js'

interface Props {
  item: IntegrationItem
  deps: Pick<TrashPanelDeps, 'entry' | 'detail' | 'archiveDetail' | 'integrationDetail'>
  panelWidth: number
  wide: boolean
  previewing: boolean
  onBack: () => void
  onTitle: (key: string, title: string) => void
  onRelated: (() => void) | undefined
  t: Translate
}

function Links({ item, onRelated, t }: Props) {
  const { row, links, group } = item
  const [limit, setLimit] = useState(3)
  const labels = [
    ...new Set(
      links.map(({ group, member }) =>
        [group.sourceLabel, group.label !== group.sourceLabel ? group.label : '', integrationRole(group, member, t)]
          .filter(Boolean)
          .join(' · '),
      ),
    ),
  ]
  const extra = labels.length - limit
  const marker = row.role === 'annotation' && group.plugin !== 'dsh-chat-import'
  const reason =
    row.reason === 'protected'
      ? 'protected'
      : marker
        ? 'reference'
        : group.trashEntryIds.length || group.segmentNotes
          ? undefined
          : (group.blocked ?? row.reason)
  return (
    <div className="sd-integration-links">
      <div className="sd-integration-origin">
        <IconLinkOutlineRegular size={14} aria-hidden="true" />
        <div>
          {labels.slice(0, limit).map((label) => (
            <div key={label}>{label}</div>
          ))}
        </div>
        {extra > 0 && (
          <button
            type="button"
            className="sd-sub-btn"
            aria-label={t('list.group.showMore', { shown: limit, total: labels.length, remaining: extra })}
            onClick={() => setLimit(limit + GROUP_PAGE_SIZE)}
          >
            +{extra}
          </button>
        )}
      </div>
      <div className="sd-integration-facts">
        <span>{t(STATUS_FILTERS[group.installation])}</span>
        {row.location === 'conflict' && row.readSource && <span>{t(STATUS_FILTERS[row.readSource])}</span>}
        <span>{t(STATUS_FILTERS[row.location])}</span>
        {row.hasSegmentNote && <span>{t('integrations.hasNote')}</span>}
        {row.archived && <span>{t('archive.detail.status')}</span>}
        {group.canMove &&
          (row.movable ? (
            <span className="sd-integration-movable">{t('integrations.movable')}</span>
          ) : (
            <span>{t('integrations.locators')}</span>
          ))}
        {reason && <span>{t(`integrations.reason.${reason}`)}</span>}
        {onRelated && (
          <button className="sd-sub-btn" type="button" onClick={onRelated}>
            {t('integrations.related')}
          </button>
        )}
      </div>
      <div className="sd-integration-id">
        <code>{row.sessionId}</code>
        <CopyAction text={row.sessionId} label={t('detail.copy.field', { field: t('detail.field.sessionId') })} t={t} />
      </div>
    </div>
  )
}

function Metadata({ children, ...props }: Props & { children?: ReactNode }) {
  const {
    item: { row },
    panelWidth,
    wide,
    t,
    onBack,
  } = props
  const scrollRef = useRef<HTMLDivElement>(null)
  return (
    <DetailPane kind="integrations" panelWidth={panelWidth} scrollRef={scrollRef} outline={NO_DETAIL_OUTLINE} t={t}>
      <div className="sd-integration-meta">
        {!wide && <DetailBack onBack={onBack} t={t} />}
        <h2>{displayNameOf({ title: row.title ?? '', sessionId: row.sessionId }, t)}</h2>
      </div>
      <Links {...props} />
      <div className="sd-integration-note">
        {children ??
          t(row.location === 'missing' && row.hasSegmentNote ? 'integrations.noteOnly' : 'integrations.metadataOnly')}
      </div>
    </DetailPane>
  )
}

const sessionSubjectId = (item: { readonly sessionId: string }): string => item.sessionId

function LocatedPreview(props: Props) {
  const {
    item: { row },
    deps,
    panelWidth,
    t,
    onBack,
    wide,
    previewing,
  } = props
  const scrollRef = useRef<HTMLDivElement>(null)
  const sessionId = row.sessionId
  const title = row.title ?? ''
  const readKey = row.readKey
  const subject = useMemo(() => ({ sessionId, title }), [sessionId, title])
  const present = useCallback((id: string) => id === sessionId, [sessionId])
  const fetchDetail = useCallback(
    (id: string, before?: number, signal?: AbortSignal) =>
      readKey === undefined
        ? deps.archiveDetail(id, before, undefined, signal)
        : deps.integrationDetail(id, readKey, before, signal),
    [deps, readKey],
  )
  const reader = useDetailReader<typeof subject, SessionDetailWire>({
    subject,
    idOf: sessionSubjectId,
    present,
    topLevel: true,
    // 兼容只有已归档标记的旧清单，绝不把外部副本或未归档会话送到归档读路。
    fetch: fetchDetail,
  })
  const detail = reader.detail.kind === 'ready' ? reader.detail.detail : undefined
  const { onTitle } = props
  const logTitle = detail?.logTitle
  useEffect(() => {
    if (readKey && !row.title && logTitle) onTitle(readKey, logTitle)
  }, [readKey, row.title, logTitle, onTitle])
  const frame = useDetailFrame(reader, { scrollRef, paneMounted: true })
  return (
    <DetailPane kind="integrations" panelWidth={panelWidth} scrollRef={scrollRef} outline={frame.outline} t={t}>
      <Links {...props} />
      <SessionDetail
        frame={frame}
        subjectId={row.sessionId}
        head={{ displayName: detailNameOf(subject, detail, displayNameOf(subject, t)), sizeText: null }}
        infoRows={detail ? sessionInfoRows(row.sessionId, detail, t) : []}
        onBack={onBack}
        onRetry={reader.retry}
        t={t}
        detailNav={{}}
        wide={wide}
        previewing={previewing}
        busy={false}
      />
    </DetailPane>
  )
}

function TrashPreview(props: Props & { entryId: string }) {
  const {
    item: { row },
    entryId,
    deps,
    panelWidth,
    t,
    onBack,
    wide,
    previewing,
  } = props
  const scrollRef = useRef<HTMLDivElement>(null)
  const [result, setResult] = useState<RemoteOutcome<TrashEntryWire> | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void deps.entry(entryId, controller.signal).then((next) => {
      if (!controller.signal.aborted) setResult(next)
    })
    return () => controller.abort()
  }, [deps, entryId, attempt])
  const subject =
    result?.ok && result.value.id === entryId && result.value.sessionId === row.sessionId ? result.value : null
  const present = useCallback((id: string) => id === entryId, [entryId])
  const reader = useTrashDetailReader({ deps, subject, topLevel: true, present })
  const frame = useDetailFrame(reader, { scrollRef, paneMounted: subject !== null })
  if (!result)
    return (
      <Metadata {...props}>
        <ListLoading label={t('detail.loading')} />
      </Metadata>
    )
  if (!subject)
    return (
      <Metadata {...props}>
        <ListNotice
          tone="error"
          title={t('detail.readFailed')}
          detail={result.ok ? t('integrations.stale') : result.failure.message}
          onRetry={() => {
            setResult(null)
            setAttempt((n) => n + 1)
          }}
          retryLabel={t('common.retry')}
        />
      </Metadata>
    )
  return (
    <DetailPane kind="integrations" panelWidth={panelWidth} scrollRef={scrollRef} outline={frame.outline} t={t}>
      <Links {...props} />
      <TrashDetail
        frame={frame}
        onBack={onBack}
        onRetry={reader.retry}
        t={t}
        detailNav={{}}
        wide={wide}
        previewing={previewing}
        busy={false}
      />
    </DetailPane>
  )
}

export function IntegrationDetail(props: Props) {
  const { row } = props.item
  if (row.location === 'trash' && row.entryId) return <TrashPreview {...props} entryId={row.entryId} />
  if (row.readKey || (row.location === 'session' && row.archived)) return <LocatedPreview {...props} />
  return <Metadata {...props} />
}

export function IntegrationPlaceholder({ t }: { t: Translate }) {
  return (
    <ListEmpty
      icon={<IconLinkOutlineRegular size={20} />}
      title={t('detail.notSelected')}
      hint={t('integrations.hint')}
    />
  )
}
