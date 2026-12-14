/**
 * 剪贴板写入的两条路（`src/client/ui/clipboard.ts`）：异步 Clipboard API 优先，
 * 缺席或被拒时退回隐藏 textarea + `execCommand('copy')`，并把焦点还给触发按钮。
 *
 * jsdom 两条都缺，所以每条用例自己把要测的那条装上；返回的布尔是调用方唯一的判据。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeClipboard } from '../../../src/client/ui/clipboard.js'

const originalExec = Object.getOwnPropertyDescriptor(document, 'execCommand')

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard')
  if (originalExec === undefined) Reflect.deleteProperty(document, 'execCommand')
  else Object.defineProperty(document, 'execCommand', originalExec)
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('writeClipboard', () => {
  it('有异步 Clipboard API 且它接受时，不碰 execCommand', async () => {
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const exec = vi.fn(() => true)
    Object.defineProperty(document, 'execCommand', { configurable: true, value: exec })

    await expect(writeClipboard('甲')).resolves.toBe(true)
    expect(writeText).toHaveBeenCalledWith('甲')
    expect(exec).not.toHaveBeenCalled()
  })

  it('异步 API 被拒时退回 execCommand，且用完把临时 textarea 摘干净', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(() => Promise.reject(new Error('denied'))) },
    })
    const exec = vi.fn(() => true)
    Object.defineProperty(document, 'execCommand', { configurable: true, value: exec })

    await expect(writeClipboard('乙')).resolves.toBe(true)
    expect(exec).toHaveBeenCalledWith('copy')
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('两条都不可用时返回 false，不吃掉调用方的失败路径', async () => {
    Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => false) })
    await expect(writeClipboard('丙')).resolves.toBe(false)
  })

  it('兜底写完把焦点还给原来的按钮（键盘用户不被扔回页首）', async () => {
    Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => true) })
    const button = document.createElement('button')
    document.body.append(button)
    button.focus()

    await writeClipboard('丁')
    expect(document.activeElement).toBe(button)
  })
})
