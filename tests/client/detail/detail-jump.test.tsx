// 检索跳转到命中处（`src/client/detail/session-detail.tsx` 的 `jump`）：块上带毫秒时间戳，命中同 `time` 的消息块就对齐；
// 命中在更早的页里就出「命中在更早一页」，由用户决定补页（服务端不做按命中定位分页）。
import type { ReactElement } from 'react'
import { render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TrashDetail } from '../../../src/client/panel/trash-detail.js'
import { zhTranslate } from '../../../src/client/core/copy.js'
import type { TrashDetailLike } from '../../../src/client/core/remote.js'
import type { DetailFrame } from '../../../src/client/detail/use-detail-frame.js'
import type { DetailState } from '../../../src/client/detail/use-detail-reader.js'
import type { TrashEntryWire } from '../../../src/shared/wire.js'

const t = zhTranslate

const entry: TrashEntryWire = {
  id: 'e1', sessionId: 's1', projectDir: '--p--', workspaceId: 'ws',
  wasArchived: false, deletedAt: 1, title: '会话', sizeBytes: 1024,
}

const detailOf = (over: Partial<TrashDetailLike> = {}): TrashDetailLike => ({
  entryId: 'e1', cwd: 'C:/p', createdAt: 1, lastActivity: 2, logTitle: '会话', models: [],
  turnCount: 1, userMessageCount: 1, assistantMessageCount: 1, toolCallCount: 0, injectedCount: 0,
  blocks: [
    { kind: 'user', id: '0', time: 1000, text: '第一句没有关键词', truncated: false, attachments: [] },
    { kind: 'user', id: '1', time: 2000, text: '这里提到附件', truncated: false, attachments: [] },
  ],
  olderCursor: null,
  ...over,
})

function frameOf(
  detail: TrashDetailLike,
  over: { olderCursor?: number | null; scrollRef?: { current: HTMLDivElement | null } } = {},
): DetailFrame<TrashEntryWire, TrashDetailLike> {
  const state: DetailState<TrashEntryWire, TrashDetailLike> = {
    kind: 'ready',
    subject: entry,
    detail: { ...detail, ...(over.olderCursor === undefined ? {} : { olderCursor: over.olderCursor }) },
  }
  return {
    state,
    pager: {
      loadingOlder: false,
      olderFailure: null,
      onLoadOlder: vi.fn(),
      scrollRef: over.scrollRef ?? { current: null },
    },
    rail: { prompts: [], loadedIds: new Set(), hasRail: false, disabled: true, handle: { activeId: null, busyId: null, notice: null, jump: vi.fn() } },
  }
}

function renderDetail(
  build: (scrollRef: { current: HTMLDivElement | null }) => ReactElement,
) {
  const scrollRef = { current: null as HTMLDivElement | null }
  const view = render(
    <div ref={(node) => { scrollRef.current = node }}>
      {build(scrollRef)}
    </div>,
  )
  return { ...view, scrollRef }
}

const baseProps = {
  busy: false,
  wide: true,
  onRetry: () => undefined,
  onBack: () => undefined,
  detailNav: {},
  t,
}

const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
afterEach(() => {
  if (originalScrollIntoView === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  else Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
})

describe('检索跳转 · 命中块在页内', () => {
  it('滚动到同 time 的消息块，并回调 onJumpDone', async () => {
    const scrollIntoView = vi.fn()
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    const onJumpDone = vi.fn()
    const { container } = renderDetail((scrollRef) => (
      <TrashDetail
        {...baseProps}
        frame={frameOf(detailOf(), { scrollRef })}
        jump={{ time: 2000, query: '附件' }}
        onJumpDone={onJumpDone}
      />
    ))
    const target = container.querySelector('[data-sd-msg][data-block-time="2000"]')
    expect(target).not.toBeNull()
    await waitFor(() => { expect(onJumpDone).toHaveBeenCalledTimes(1) })
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' })
    expect(scrollIntoView.mock.instances[0]).toBe(target)
    expect(screen.queryByText(t('detail.jump.missing'))).toBeNull()
  })

  it('同毫秒的 reasoning 折叠块排在 assistant 前面且带 Markdown 语法时，仍落到正文消息块而不是折叠块', async () => {
    const scrollIntoView = vi.fn()
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    const onJumpDone = vi.fn()
    const detail = detailOf({
      blocks: [
        { kind: 'reasoning', id: 'r1', time: 2000, text: '先思考一下', truncated: false, attachments: [] },
        { kind: 'assistant', id: 'a1', time: 2000, text: '这里提到**附件**', truncated: false, attachments: [] },
      ],
    })
    const sharedScrollRef = { current: null as HTMLDivElement | null }
    const frame = frameOf(detail, { scrollRef: sharedScrollRef })
    const { container, rerender } = render(
      <div ref={(node) => { sharedScrollRef.current = node }}>
        <TrashDetail {...baseProps} frame={frame} />
      </div>,
    )
    // 切到「详细」展开工作步骤组，使同毫秒的 reasoning 折叠块真正出现在 DOM 中且排在 assistant 前面。
    screen.getByRole('button', { name: t('detail.viewMode.detailed') }).click()
    await waitFor(() => {
      expect(container.querySelector('[data-sd-block="reasoning"][data-block-time="2000"]')).not.toBeNull()
    })
    rerender(
      <div ref={(node) => { sharedScrollRef.current = node }}>
        <TrashDetail
          {...baseProps}
          frame={frame}
          jump={{ time: 2000, query: '**附件**' }}
          onJumpDone={onJumpDone}
        />
      </div>,
    )
    const assistant = container.querySelector('[data-sd-msg="assistant"][data-block-time="2000"]')
    const reasoning = container.querySelector('[data-sd-block="reasoning"][data-block-time="2000"]')
    expect(assistant).not.toBeNull()
    expect(reasoning).not.toBeNull()
    await waitFor(() => { expect(onJumpDone).toHaveBeenCalledTimes(1) })
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView.mock.instances[0]).toBe(assistant)
  })

  it('没有跳转目标时不滚、不出提示（普通打开）', () => {
    const scrollIntoView = vi.fn()
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    renderDetail((scrollRef) => <TrashDetail {...baseProps} frame={frameOf(detailOf(), { scrollRef })} />)
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(screen.queryByText(t('detail.jump.missing'))).toBeNull()
  })
})

describe('检索跳转 · 命中在更早的页', () => {
  it('页内找不到同 time 的块且有更早页 ⇒ 出「命中在更早一页」提示条与加载更早按钮', async () => {
    const onLoadOlder = vi.fn()
    const { scrollRef } = renderDetail((ref) => {
      const frame = frameOf(detailOf({ olderCursor: 3 }), { scrollRef: ref })
      frame.pager.onLoadOlder = onLoadOlder
      return (
        <TrashDetail
          {...baseProps}
          frame={frame}
          jump={{ time: 999_999, query: '附件' }}
          onJumpDone={() => undefined}
        />
      )
    })
    void scrollRef
    const notice = await screen.findByText(t('detail.jump.missing'))
    expect(notice).toBeInTheDocument()
    // 工具栏本身也有一颗「加载更早」：这里点的是提示条里那颗（同一段读面，两条入口并存）。
    const bar = notice.closest('[data-dsh-session-delete="detail-jump-missing"]')
    if (bar === null) throw new Error('夹具脱节：提示条应有自己的容器')
    const button = within(bar as HTMLElement).getByText(t('detail.loadOlder')).closest('button')
    button?.click()
    expect(onLoadOlder).toHaveBeenCalledTimes(1)
  })

  it('补页后重试对齐：命中进窗就滚过去并收掉提示条（不把目标在 miss 时就作废）', async () => {
    const scrollIntoView = vi.fn()
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    const onJumpDone = vi.fn()
    const jump = { time: 3000, query: '附件' }
    const sharedScrollRef = { current: null as HTMLDivElement | null }
    const { container, rerender } = render(
      <div ref={(node) => { sharedScrollRef.current = node }}>
        <TrashDetail {...baseProps} frame={frameOf(detailOf({ olderCursor: 3 }), { scrollRef: sharedScrollRef })} jump={jump} onJumpDone={onJumpDone} />
      </div>,
    )
    await screen.findByText(t('detail.jump.missing'))
    expect(onJumpDone).not.toHaveBeenCalled()
    expect(scrollIntoView).not.toHaveBeenCalled()
    // 「加载更早」把含命中的一页补进来：详情换版、命中块出现、更早页见底。
    rerender(
      <div ref={(node) => { sharedScrollRef.current = node }}>
        <TrashDetail
          {...baseProps}
          frame={frameOf(detailOf({
            blocks: [
              { kind: 'user', id: '0', time: 1000, text: '第一句没有关键词', truncated: false, attachments: [] },
              { kind: 'user', id: '2', time: 3000, text: '这一句提到附件', truncated: false, attachments: [] },
            ],
            olderCursor: null,
          }), { scrollRef: sharedScrollRef })}
          jump={jump}
          onJumpDone={onJumpDone}
        />
      </div>,
    )
    const target = container.querySelector('[data-sd-msg][data-block-time="3000"]')
    expect(target).not.toBeNull()
    await waitFor(() => { expect(onJumpDone).toHaveBeenCalledTimes(1) })
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView.mock.instances[0]).toBe(target)
    expect(screen.queryByText(t('detail.jump.missing'))).toBeNull()
  })

  it('目标主体不匹配时不滚、不提示；换到目标主体才生效', async () => {
    const onJumpDone = vi.fn()
    const sharedScrollRef = { current: null as HTMLDivElement | null }
    const frame = frameOf(detailOf({ olderCursor: 3 }), { scrollRef: sharedScrollRef })
    const { rerender } = render(
      <div ref={(node) => { sharedScrollRef.current = node }}>
        <TrashDetail {...baseProps} frame={frame} jump={{ time: 999_999, query: '附件', subjectId: 'other' }} onJumpDone={onJumpDone} />
      </div>,
    )
    await waitFor(() => { expect(screen.queryByText(t('detail.jump.missing'))).toBeNull() })
    expect(onJumpDone).not.toHaveBeenCalled()
    rerender(
      <div ref={(node) => { sharedScrollRef.current = node }}>
        <TrashDetail {...baseProps} frame={frame} jump={{ time: 999_999, query: '附件', subjectId: 'e1' }} onJumpDone={onJumpDone} />
      </div>,
    )
    expect(await screen.findByText(t('detail.jump.missing'))).toBeInTheDocument()
  })

  it('没有更早页时不出提示（那就是"本会话里没有这段文字"，不该引一次无用的补页）', async () => {
    renderDetail((scrollRef) => (
      <TrashDetail
        {...baseProps}
        frame={frameOf(detailOf({ olderCursor: null }), { scrollRef })}
        jump={{ time: 999_999, query: '附件' }}
        onJumpDone={() => undefined}
      />
    ))
    await waitFor(() => { expect(screen.queryByText(t('detail.jump.missing'))).toBeNull() })
  })
})