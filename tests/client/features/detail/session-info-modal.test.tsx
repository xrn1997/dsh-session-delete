/**
 * 「会话信息」弹层的字段复制：按钮按字段命名、复制完整值而不是屏幕上的缩略形态，
 * 成功反馈走同一句 `role=status` 活区。只判用户可见后果与语义契约，不判 CSS。
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionInfoModal, type DetailInfoRow } from '../../../../src/client/features/detail/session-info-modal.js'
import { zhTranslate } from '../../../../src/client/lib/copy.js'
import type { SessionDetailWire } from '../../../../src/shared/wire.js'

const detail: SessionDetailWire = {
  cwd: 'C:/p',
  createdAt: 1,
  lastActivity: 2,
  logTitle: '日志标题',
  models: [],
  turnCount: 0,
  userMessageCount: 0,
  assistantMessageCount: 0,
  toolCallCount: 0,
  injectedCount: 0,
  blocks: [],
  olderCursor: null,
}

const rows: readonly DetailInfoRow[] = [
  { label: '项目', value: 'C:/a/very/long/path/to/the/project', copyable: true },
  { label: '创建', value: '2026-12-23 09:00' },
  { label: '会话 id', value: 'session-b8aa2680-a54b-4f54-9383-5dd847db4772', code: true, copyable: true },
]

let writeText: ReturnType<typeof vi.fn>

beforeEach(() => {
  writeText = vi.fn(() => Promise.resolve())
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
})

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard')
  vi.restoreAllMocks()
})

function renderModal(): HTMLElement {
  render(
    <SessionInfoModal
      open
      onClose={() => undefined}
      head={{ displayName: '会话标题', sizeText: null }}
      infoRows={rows}
      detail={detail}
      t={zhTranslate}
    />,
  )
  return screen.getByRole('dialog', { name: '会话信息' })
}

describe('会话信息弹层 · 字段复制', () => {
  it('可复制的字段各有一颗按字段命名的按钮，复制完整值并给出活区反馈', async () => {
    const dialog = renderModal()
    const sessionId = within(dialog).getByRole('button', { name: '复制会话 id' })
    expect(within(dialog).getByRole('button', { name: '复制项目' })).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '复制创建' })).toBeNull()

    fireEvent.click(sessionId)
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('session-b8aa2680-a54b-4f54-9383-5dd847db4772')
    })
    await waitFor(() => {
      expect(screen.getByText('已复制')).toBeInTheDocument()
    })
  })

  it('完整值仍直接渲染，长串不靠悬停标题才看得到', () => {
    const dialog = renderModal()
    expect(within(dialog).getByText('session-b8aa2680-a54b-4f54-9383-5dd847db4772')).toBeInTheDocument()
    expect(within(dialog).getByText('C:/a/very/long/path/to/the/project')).toBeInTheDocument()
  })
})
