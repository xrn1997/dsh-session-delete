// 命中预览（`src/client/search/search-preview.tsx`）：三格窗口、命中导航、子会话归属、动作档位与禁用。
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SearchPreview } from '../../../src/client/search/search-preview.js'
import { zhTranslate } from '../../../src/client/core/copy.js'
import type { SearchPreviewMessageWire, SearchPreviewWire } from '../../../src/shared/wire.js'

const t = zhTranslate

const message = (over: Partial<SearchPreviewMessageWire> & { messageIndex: number }): SearchPreviewMessageWire => ({
  role: 'assistant',
  time: Date.now() - 60_000,
  text: '这里提到附件',
  truncated: false,
  isHit: false,
  ranges: [],
  ...over,
})

const previewOf = (over: Partial<SearchPreviewWire> = {}): SearchPreviewWire => ({
  groupId: 'r1',
  rowId: 'r1',
  hitIndex: 0,
  hitCount: 1,
  previousHitMessageIndex: null,
  nextHitMessageIndex: null,
  messages: [message({ messageIndex: 0, isHit: true, ranges: [[4, 6]] })],
  ...over,
})

const baseProps = {
  preview: previewOf(),
  groupTitle: '竞品调研',
  fromChild: false,
  hitIndex: 0,
  hitCount: 1,
  canPrev: false,
  canNext: false,
  onPrev: () => undefined,
  onNext: () => undefined,
  onOpenDetail: () => undefined,
  onRestore: () => undefined,
  onPurge: () => undefined,
  restoreLabel: '恢复这条会话',
  purgeLabel: '彻底删除…',
  purgeDanger: true,
  busy: false,
  t,
}

describe('SearchPreview', () => {
  it('命中格高亮，邻句不高亮', () => {
    const { container } = render(
      <SearchPreview
        {...baseProps}
        preview={previewOf({
          messages: [
            message({ messageIndex: 0, isHit: false, text: '前一句没有关键词' }),
            message({ messageIndex: 1, isHit: true, ranges: [[4, 6]] }),
            message({ messageIndex: 2, isHit: false, text: '后一句也没有' }),
          ],
        })}
      />,
    )
    const hits = container.querySelectorAll('[data-dsh-session-delete="search-preview-hit"]')
    const neighbors = container.querySelectorAll('[data-dsh-session-delete="search-preview-neighbor"]')
    expect(hits).toHaveLength(1)
    expect(neighbors).toHaveLength(2)
    expect(hits[0]?.querySelector('mark')?.textContent).toBe('附件')
    expect(neighbors[0]?.querySelector('mark')).toBeNull()
  })

  it('首条命中时只有两格（没有前邻）', () => {
    const { container } = render(
      <SearchPreview
        {...baseProps}
        preview={previewOf({
          messages: [
            message({ messageIndex: 0, isHit: true, ranges: [[4, 6]] }),
            message({ messageIndex: 1, isHit: false }),
          ],
        })}
      />,
    )
    expect(container.querySelectorAll('[data-dsh-session-delete="search-preview-hit"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-dsh-session-delete="search-preview-neighbor"]')).toHaveLength(1)
  })

  it('位置行用整条会话的命中序，首尾禁用由服务端给的相邻命中决定', () => {
    const onPrev = vi.fn()
    const onNext = vi.fn()
    const { rerender } = render(
      <SearchPreview {...baseProps} hitIndex={0} hitCount={3} canPrev={false} canNext onPrev={onPrev} onNext={onNext} />,
    )
    expect(screen.getByText(t('search.preview.position', { index: 1, count: 3 }))).toBeInTheDocument()
    expect(screen.getByText(t('search.preview.prev')).closest('button')).toBeDisabled()
    expect(screen.getByText(t('search.preview.next')).closest('button')).not.toBeDisabled()
    fireEvent.click(screen.getByText(t('search.preview.next')))
    expect(onNext).toHaveBeenCalledTimes(1)

    rerender(
      <SearchPreview {...baseProps} hitIndex={2} hitCount={3} canPrev canNext={false} onPrev={onPrev} onNext={onNext} />,
    )
    expect(screen.getByText(t('search.preview.prev')).closest('button')).not.toBeDisabled()
    expect(screen.getByText(t('search.preview.next')).closest('button')).toBeDisabled()
    fireEvent.click(screen.getByText(t('search.preview.prev')))
    expect(onPrev).toHaveBeenCalledTimes(1)
  })

  it('子会话命中时头部说明正文取自子会话日志', () => {
    render(<SearchPreview {...baseProps} fromChild />)
    expect(screen.getByText(t('search.preview.fromChild'))).toBeInTheDocument()
  })

  it('三个动作各自接线：恢复 / 打开详情 / 彻底删除', () => {
    const onRestore = vi.fn()
    const onOpenDetail = vi.fn()
    const onPurge = vi.fn()
    render(<SearchPreview {...baseProps} onRestore={onRestore} onOpenDetail={onOpenDetail} onPurge={onPurge} />)
    fireEvent.click(screen.getByText('恢复这条会话'))
    fireEvent.click(screen.getByText(t('search.preview.openDetail')))
    fireEvent.click(screen.getByText('彻底删除…'))
    expect(onRestore).toHaveBeenCalledTimes(1)
    expect(onOpenDetail).toHaveBeenCalledTimes(1)
    expect(onPurge).toHaveBeenCalledTimes(1)
  })

  it('动作失败原文落在预览里（检索态没有清单行可挂），窄档另给「返回清单」', () => {
    const onBack = vi.fn()
    const { container, rerender } = render(
      <SearchPreview {...baseProps} failure="恢复失败：读不出日志" />,
    )
    expect(screen.getByText('恢复失败：读不出日志')).toBeInTheDocument()
    expect(container.querySelector('[data-dsh-session-delete="search-preview-failure"]')).not.toBeNull()
    expect(screen.queryByText(t('detail.back'))).toBeNull()
    rerender(<SearchPreview {...baseProps} failure={null} onBack={onBack} />)
    fireEvent.click(screen.getByText(t('detail.back')))
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it('busy 时四个控件全禁用', () => {
    render(<SearchPreview {...baseProps} busy hitIndex={1} hitCount={3} canPrev canNext />)
    for (const label of [
      t('search.preview.prev'),
      t('search.preview.next'),
      '恢复这条会话',
      t('search.preview.openDetail'),
      '彻底删除…',
    ]) {
      expect(screen.getByText(label).closest('button')).toBeDisabled()
    }
  })

  it('两档动作名由调用方给：归档档是解除归档 / 移入回收站，且不染红', () => {
    render(
      <SearchPreview
        {...baseProps}
        restoreLabel="解除归档"
        purgeLabel="移入回收站"
        purgeDanger={false}
      />,
    )
    expect(screen.getByText('解除归档')).toBeInTheDocument()
    const move = screen.getByText('移入回收站').closest('button')
    expect(move).toBeInTheDocument()
    // 可恢复动作不染红（安静的红只给不可恢复的那颗）
    expect(move?.style.color ?? '').not.toContain('state-error')
  })

  it('截断的消息带「已截断」标记', () => {
    render(
      <SearchPreview
        {...baseProps}
        preview={previewOf({ messages: [message({ messageIndex: 0, isHit: true, ranges: [[4, 6]], truncated: true })] })}
      />,
    )
    expect(screen.getByText(new RegExp(t('search.preview.truncated')))).toBeInTheDocument()
  })
})