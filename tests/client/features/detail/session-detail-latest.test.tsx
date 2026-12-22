import { fireEvent, render, screen } from '@testing-library/react'
import { useRef, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { DetailChromeContext, type DetailChrome } from '../../../../src/client/features/detail/detail-chrome.js'
import { QuestionOutline, type OutlineControlHandle } from '../../../../src/client/features/detail/question-outline.js'
import { SessionDetail } from '../../../../src/client/features/detail/session-detail.js'
import type { DetailFrame, DetailPager } from '../../../../src/client/features/detail/use-detail-frame.js'
import type { DetailOutline } from '../../../../src/client/features/detail/use-detail-outline.js'
import type { DetailState } from '../../../../src/client/features/detail/use-detail-reader.js'
import { zhTranslate } from '../../../../src/client/lib/copy.js'
import { createStore } from '../../../../src/client/state/value-store.js'
import type { TrashDetailLike } from '../../../../src/client/api/remote.js'
import type { TrashEntryWire } from '../../../../src/shared/wire.js'

const subject: TrashEntryWire = {
  id: 'entry-a',
  sessionId: 'session-a',
  projectDir: '--p--',
  workspaceId: 'ws',
  wasArchived: false,
  deletedAt: 1,
  title: '会话标题',
  sizeBytes: 10,
}

const detail: TrashDetailLike = {
  entryId: 'entry-a',
  cwd: 'C:/p',
  createdAt: 1,
  lastActivity: 2,
  logTitle: '会话标题',
  models: [],
  turnCount: 2,
  userMessageCount: 2,
  assistantMessageCount: 1,
  toolCallCount: 0,
  injectedCount: 0,
  blocks: [
    { kind: 'user', id: 'q1', time: 1, text: '第一问', truncated: false, attachments: [] },
    { kind: 'user', id: 'q2', time: 2, text: '最后一问', truncated: false, attachments: [] },
  ],
  olderCursor: null,
  prompts: [
    { id: 'q1', at: 1, preview: '第一问' },
    { id: 'q2', at: 2, preview: '最后一问' },
  ],
}

function frameWith(over: { readonly disabled?: boolean; readonly loadedIds?: ReadonlySet<string> } = {}): {
  frame: DetailFrame<TrashEntryWire, TrashDetailLike>
  jump: ReturnType<typeof vi.fn>
} {
  const jump = vi.fn()
  const outline: DetailOutline = {
    prompts: detail.prompts ?? [],
    loadedIds: over.loadedIds ?? new Set(['q1', 'q2']),
    hasOutline: true,
    disabled: over.disabled ?? false,
    handle: { activeId: createStore<string | null>(null), busyId: null, notice: null, jump },
  }
  const pager: DetailPager = {
    loadingOlder: false,
    olderFailure: null,
    onLoadOlder: vi.fn(),
  }
  const state: DetailState<TrashEntryWire, TrashDetailLike> = { kind: 'ready', subject, detail }
  return { frame: { state, pager, outline }, jump }
}

function renderDetail(
  frame: DetailFrame<TrashEntryWire, TrashDetailLike> = frameWith().frame,
  onToggle: () => void = () => {},
) {
  const chrome: DetailChrome = {
    headSlot: null,
    outline: { open: false, count: 2, toggleRef: { current: null }, onToggle },
    narrow: false,
  }
  const element = (nextFrame: DetailFrame<TrashEntryWire, TrashDetailLike>) => (
    <DetailChromeContext.Provider value={chrome}>
      <SessionDetail
        frame={nextFrame}
        subjectId="entry-a"
        head={{ displayName: '会话标题', sizeText: null }}
        facts={{ project: 'p' }}
        infoRows={[]}
        busy={false}
        wide
        onRetry={vi.fn()}
        onBack={vi.fn()}
        detailNav={{}}
        t={zhTranslate}
      />
    </DetailChromeContext.Provider>
  )
  const view = render(element(frame))
  return { ...view, element }
}

describe('详情标题区的「跳到最后一次提问」', () => {
  it('提供入口并跳到最后一问；保持期禁用', () => {
    const initial = frameWith()
    const { rerender, element } = renderDetail(initial.frame)
    const latest = screen.getByRole('button', { name: zhTranslate('detail.outline.jumpLatest') })
    fireEvent.click(latest)
    expect(initial.jump).toHaveBeenCalledWith('q2')
    const holding = frameWith({ disabled: true }).frame
    rerender(element(holding))
    expect(screen.getByRole('button', { name: zhTranslate('detail.outline.jumpLatest') })).toBeDisabled()
  })

  it('最后一条尚未加载且目录收起时，先展开目录让补页反馈可见再跳转', () => {
    const onToggle = vi.fn()
    const unloaded = frameWith({ loadedIds: new Set(['q1']) })
    renderDetail(unloaded.frame, onToggle)
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.outline.jumpLatest') }))
    expect(onToggle).toHaveBeenCalledTimes(1)
    expect(unloaded.jump).toHaveBeenCalledWith('q2')
  })

  it('窄面板打开抽屉后只留抽屉里一颗「跳到最后一次提问」，顶栏同名按钮让位', () => {
    function NarrowHarness() {
      const [open, setOpen] = useState(false)
      const controlRef = useRef<OutlineControlHandle | null>(null)
      const toggleRef = useRef<HTMLButtonElement | null>(null)
      const f = frameWith().frame
      const chrome: DetailChrome = {
        headSlot: null,
        narrow: true,
        outline: { open, count: 2, toggleRef, onToggle: () => controlRef.current?.toggle() },
      }
      return (
        <DetailChromeContext.Provider value={chrome}>
          <SessionDetail
            frame={f}
            subjectId="entry-a"
            head={{ displayName: '会话标题', sizeText: null }}
            facts={{ project: 'p' }}
            infoRows={[]}
            busy={false}
            wide={false}
            onRetry={vi.fn()}
            onBack={vi.fn()}
            detailNav={{}}
            t={zhTranslate}
          />
          <QuestionOutline
            prompts={f.outline.prompts}
            loadedIds={f.outline.loadedIds}
            activeId={null}
            busyId={null}
            notice={null}
            onJump={f.outline.handle.jump}
            paneWidth={500}
            hideOwnToggle
            onShownChange={setOpen}
            controlRef={controlRef}
            t={zhTranslate}
          />
        </DetailChromeContext.Provider>
      )
    }

    render(<NarrowHarness />)
    const label = zhTranslate('detail.outline.jumpLatest')
    expect(screen.getAllByRole('button', { name: label })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: /提问目录/ }))
    expect(screen.getByRole('navigation', { name: zhTranslate('detail.outline.label') })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: label })).toHaveLength(1)
  })
})
