/**
 * 详情每条的复制（`copy-action.tsx` 的 `CopyAction`）：写什么进剪贴板、按钮按角色怎么叫、
 * 成功 / 失败 / 截断三档怎么出声。
 *
 * 只判用户可见后果与语义契约（`role` / 可访问名 / 活区文案），不判类名与 CSS。
 * jsdom 没有剪贴板，按浏览器上的同一个入口桩 `navigator.clipboard`；兜底那条路另有
 * `tests/client/ui/clipboard.test.ts` 盯着。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderBlock } from '../../../../src/client/features/detail/block-render.js'
import { absoluteText, localeProbe, zhTranslate } from '../../../../src/client/lib/copy.js'
import { activeLocale } from '../../../../src/client/lib/format.js'
import { must } from '../../../support/fixture.js'
import type {
  TrashDetailBlockWire,
  TrashDetailTextBlockWire,
  TrashDetailToolBlockWire,
} from '../../../../src/shared/wire.js'

const context = () => ({
  open: new Set<string>(),
  toggle: vi.fn(),
  probe: localeProbe(zhTranslate),
  t: zhTranslate,
})

/** 折叠块默认关着；要看块体（参数 / 结果）就按块 id 展开。 */
const openedContext = (id: string) => ({ ...context(), open: new Set([id]) })

const textBlock = (kind: 'user' | 'assistant', over: Partial<TrashDetailTextBlockWire> = {}): TrashDetailBlockWire => ({
  kind,
  id: `${kind}-1`,
  time: 0,
  text: '你好',
  truncated: false,
  attachments: [],
  ...over,
})

const toolBlock = (over: Partial<TrashDetailToolBlockWire> = {}): TrashDetailBlockWire => ({
  kind: 'tool',
  id: 'tool-1',
  time: 0,
  callId: 'call-1',
  name: 'bash',
  status: 'ok',
  args: '{"command":"ls"}',
  argsTruncated: false,
  result: 'a.txt',
  resultTruncated: false,
  attachments: [],
  ...over,
})

let writeText: ReturnType<typeof vi.fn>
const originalExec = Object.getOwnPropertyDescriptor(document, 'execCommand')

it('助手和工作步骤只显示时分，悬停和读屏仍能区分跨日期的同一时刻', () => {
  const reply = new Date(2026, 11, 14, 14, 6).getTime()
  const step = new Date(2026, 11, 15, 14, 6).getTime()
  render(
    <>
      {renderBlock(textBlock('assistant', { time: reply }), context())}
      {renderBlock(toolBlock({ time: step }), context())}
    </>,
  )
  const clock = new Intl.DateTimeFormat(activeLocale(), { timeStyle: 'short' })
  for (const time of [reply, step]) {
    const stamp = screen.getByTitle(absoluteText(time))
    expect(stamp).toHaveAccessibleName(absoluteText(time))
    expect(stamp.textContent).toBe(clock.format(time))
  }
})

it('未完成的工具调用用首个参数预览，仍能辨认状态', () => {
  render(
    <>
      {renderBlock(toolBlock({ status: 'unfinished', args: '{\n  "path": "src/list.ts"\n}', result: '' }), context())}
    </>,
  )
  expect(screen.getByRole('button', { name: /bash.*src\/list\.ts.*未完成/ })).toHaveAttribute('aria-expanded', 'false')
})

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

describe('代码块的复制', () => {
  it('工具块的参数与结果各一颗，复制各自的原文', async () => {
    render(<>{renderBlock(toolBlock(), openedContext('tool-1'))}</>)
    const args = screen.getByRole('button', { name: '复制工具参数' })
    const result = screen.getByRole('button', { name: '复制工具结果' })

    fireEvent.click(args)
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('{"command":"ls"}')
    })

    writeText.mockClear()
    fireEvent.click(result)
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('a.txt')
    })
  })

  it('工具载荷被截断时，按钮先说清拿到的是半截', () => {
    render(<>{renderBlock(toolBlock({ argsTruncated: true, resultTruncated: true }), openedContext('tool-1'))}</>)
    expect(screen.getByRole('button', { name: '复制工具参数（已截断）' })).toBeVisible()
    expect(screen.getByRole('button', { name: '复制工具结果（已截断）' })).toBeVisible()
  })

  it('空载荷不给按钮（没有可复制的话），另一段照常给', () => {
    render(<>{renderBlock(toolBlock({ args: '' }), openedContext('tool-1'))}</>)
    expect(screen.queryByRole('button', { name: '复制工具参数' })).toBeNull()
    expect(screen.getByRole('button', { name: '复制工具结果' })).toBeVisible()
  })

  it('围栏代码块复制的是这一块的原文，不是整条消息', async () => {
    const text = '说明\n\n```ts\nconst answer = 42\n```\n\n收尾'
    renderOne(textBlock('assistant', { text }))
    fireEvent.click(screen.getByRole('button', { name: '复制代码' }))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('const answer = 42')
    })
  })

  it('截断消息里的代码块也先声明半截', () => {
    const text = '```ts\nconst answer = 42\n```'
    renderOne(textBlock('assistant', { text, truncated: true }))
    expect(screen.getByRole('button', { name: '复制代码（已截断）' })).toBeVisible()
  })

  it('一条消息里的多个代码块各复制各的原文', async () => {
    const text = '```ts\nfirst\n```\n\n```ts\nsecond\n```'
    renderOne(textBlock('assistant', { text }))
    const buttons = screen.getAllByRole('button', { name: '复制代码' })
    expect(buttons).toHaveLength(2)

    fireEvent.click(must(buttons[1], '第二块复制按钮'))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('second')
    })
  })

  it('只去掉解析器补的那个尾换行，块内的空行照留', async () => {
    renderOne(textBlock('assistant', { text: '```\na\n\n```' }))
    fireEvent.click(screen.getByRole('button', { name: '复制代码' }))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('a\n')
    })
  })

  it('空围栏没有可复制的话：不给按钮，也不画工具块的占位', () => {
    renderOne(textBlock('assistant', { text: '```\n```' }))
    expect(screen.queryByRole('button', { name: '复制代码' })).toBeNull()
    expect(screen.queryByText('—')).toBeNull()
  })
})
