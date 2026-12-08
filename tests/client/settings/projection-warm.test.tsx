/**
 * 维护卡「补暖投影缓存」段（`ProjectionWarmSection`）：一个按钮、忙碌禁用、结果行计数、
 * 旧宿主一句「不支持」、通道失败原文。段只呈现，续跑归 `use-projection-warm.ts`（另有用例）。
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { zhTranslate } from '../../../src/client/core/copy.js'
import { ProjectionWarmSection } from '../../../src/client/settings/maintenance-settings.js'
import type { ProjectionWarmView } from '../../../src/client/settings/use-projection-warm.js'

const view = (over: Partial<ProjectionWarmView> = {}): ProjectionWarmView => ({
  busy: false,
  result: null,
  notice: null,
  failure: null,
  run: vi.fn(async () => {}),
  ...over,
})

describe('ProjectionWarmSection', () => {
  it('点按钮触发一次续跑；忙碌时禁用并换文案', () => {
    const run = vi.fn(async () => {})
    const { rerender } = render(<ProjectionWarmSection warm={view({ run })} t={zhTranslate} />)
    expect(screen.getByText(zhTranslate('maintenance.warm.title'))).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('maintenance.warm.run') }))
    expect(run).toHaveBeenCalledTimes(1)

    rerender(<ProjectionWarmSection warm={view({ run, busy: true })} t={zhTranslate} />)
    const busyButton = screen.getByRole('button', { name: zhTranslate('maintenance.warm.running') })
    expect(busyButton).toHaveProperty('disabled', true)
  })

  it('结果行报累计条数；失败条数单独一句', () => {
    render(<ProjectionWarmSection warm={view({ result: { filled: 200, failed: 3 } })} t={zhTranslate} />)
    expect(screen.getByText(/已补暖 200 条/)).toBeTruthy()
    expect(screen.getByText(/3 条没补上/)).toBeTruthy()
  })

  it('旧宿主：一句「不支持」的中性提示，不出失败块', () => {
    render(<ProjectionWarmSection warm={view({ notice: zhTranslate('maintenance.warm.unsupported') })} t={zhTranslate} />)
    expect(screen.getByText(zhTranslate('maintenance.warm.unsupported'))).toBeTruthy()
    expect(document.querySelector('[data-dsh-session-delete="maintenance-warm-failure"]')).toBeNull()
  })

  it('通道失败：原文进失败块', () => {
    render(<ProjectionWarmSection warm={view({ failure: '补暖失败：通道断了' })} t={zhTranslate} />)
    const block = document.querySelector('[data-dsh-session-delete="maintenance-warm-failure"]')
    expect(block?.textContent).toContain('通道断了')
  })
})
