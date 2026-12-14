/**
 * 详情每条的复制（`block-render.tsx` 的 `CopyAction`）：写什么进剪贴板、按钮按角色怎么叫、
 * 成功 / 失败 / 截断三档怎么出声。
 *
 * 只判用户可见后果与语义契约（`role` / 可访问名 / 活区文案），不判类名与 CSS。
 * jsdom 没有剪贴板，按浏览器上的同一个入口桩 `navigator.clipboard`；兜底那条路另有
 * `tests/client/ui/clipboard.test.ts` 盯着。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderBlock } from '../../../../src/client/features/detail/block-render.js'
import { localeProbe, zhTranslate } from '../../../../src/client/lib/copy.js'
import type { TrashDetailBlockWire, TrashDetailTextBlockWire } from '../../../../src/shared/wire.js'

const context = () => ({
  open: new Set<string>(),
  toggle: vi.fn(),
  probe: localeProbe(zhTranslate),
  t: zhTranslate,
})

const textBlock = (kind: 'user' | 'assistant', over: Partial<TrashDetailTextBlockWire> = {}): TrashDetailBlockWire => ({
  kind,
  id: `${kind}-1`,
  time: 0,
  text: '你好',
  truncated: false,
  attachments: [],
  ...over,
})

let writeText: ReturnType<typeof vi.fn>
const originalExec = Object.getOwnPropertyDescriptor(document, 'execCommand')

beforeEach(() => {
  writeText = vi.fn(() => Promise.resolve())
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
})

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard')
  if (originalExec === undefined) Reflect.deleteProperty(document, 'execCommand')
  else Object.defineProperty(document, 'execCommand', originalExec)
  vi.restoreAllMocks()
})

function renderOne(block: TrashDetailBlockWire): void {
  render(<>{renderBlock(block, context())}</>)
}

describe('单条复制的语义', () => {
  it('用户与助手各有一颗，按角色命名，不叫光秃秃的「复制」', () => {
    render(
      <>
        {renderBlock(textBlock('user'), context())}
        {renderBlock(textBlock('assistant'), context())}
      </>,
    )
    expect(screen.getByRole('button', { name: '复制你这条消息' })).toBeVisible()
    expect(screen.getByRole('button', { name: '复制助手这条消息' })).toBeVisible()
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull()
  })

  it('助手复制的是 Markdown 原文（围栏与标题一个字不动）', async () => {
    const text = '## 标题\n\n```ts\nconst answer = 42\n```'
    renderOne(textBlock('assistant', { text }))
    fireEvent.click(screen.getByRole('button', { name: '复制助手这条消息' }))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(text)
    })
  })

  it('用户复制的是气泡里的原话', async () => {
    renderOne(textBlock('user', { text: '帮我看看这个会话' }))
    fireEvent.click(screen.getByRole('button', { name: '复制你这条消息' }))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('帮我看看这个会话')
    })
  })

  it('成功后活区出声「已复制」，按钮仍在原处可再点', async () => {
    renderOne(textBlock('assistant'))
    const button = screen.getByRole('button', { name: '复制助手这条消息' })
    fireEvent.click(button)
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('已复制')
    })
    expect(button).toBeEnabled()
  })

  it('写不进剪贴板时活区说「复制失败」', async () => {
    writeText.mockRejectedValue(new Error('denied'))
    Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => false) })
    renderOne(textBlock('user'))
    fireEvent.click(screen.getByRole('button', { name: '复制你这条消息' }))
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('复制失败')
    })
  })

  it('截断块的按钮先说清拿到的是半截', () => {
    renderOne(textBlock('assistant', { truncated: true }))
    expect(screen.getByRole('button', { name: '复制助手这条消息（已截断）' })).toBeVisible()
  })

  it('纯附件、没有文字的消息不给复制按钮（没有可复制的话）', () => {
    renderOne(textBlock('user', { text: '' }))
    expect(screen.queryByRole('button')).toBeNull()
  })
})
