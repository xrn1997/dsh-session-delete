import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Toast } from '../../../src/client/ui/Toast.js'
import { UndoToast } from '../../../src/client/write/undo-toast.js'
import {
  publishFailureNotice,
  publishUndoNotice,
} from '../../../src/client/state/undo-notices.js'
import { createFakeRemote } from '../support/fake-remote.js'

afterEach(() => {
  vi.useRealTimers()
})

describe('Toast 暂停与恢复', () => {
  // 暂停时 timer 与淡出动画一起冻住；恢复时必须从同一冻结点续，重新计满会让冻住的淡出先走完，
  // 留下一条透明却仍占着 `role=alert` 的横幅。
  it('恢复后只续剩余停留，不重新计满', () => {
    vi.useFakeTimers()
    const onDone = vi.fn()
    const view = render(<Toast text="已删除" holdMs={6000} paused={false} onDone={onDone} />)

    act(() => { vi.advanceTimersByTime(2000) })
    view.rerender(<Toast text="已删除" holdMs={6000} paused onDone={onDone} />)
    act(() => { vi.advanceTimersByTime(5000) })
    expect(onDone).not.toHaveBeenCalled()

    view.rerender(<Toast text="已删除" holdMs={6000} paused={false} onDone={onDone} />)
    // 总共 6000 + 1000，已经走了 2000 ⇒ 恢复后应剩 5000，而不是重新计满 7000。
    act(() => { vi.advanceTimersByTime(4999) })
    expect(onDone).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1) })
    expect(onDone).toHaveBeenCalledTimes(1)
  })
})

describe('Toast 正文与副行', () => {
  // 副行（`detail`）排在句尾动作按钮之后：块级进度行另起第二行，不能插在按钮前面把「撤销」挤到第三行。
  it('detail 排在动作按钮之后，首行文案与按钮保持在同一顺序段内', () => {
    render(
      <Toast
        text="会话已移入回收站"
        detail={<span role="status">正在恢复 1/1 · 移动中 · 已用 0 秒</span>}
        holdMs={6000}
        paused
        onDone={vi.fn()}
        actions={[{ label: '撤销', onClick: vi.fn() }]}
      />,
    )
    const body = screen.getByRole('alert').querySelector('.sd-toast-text')
    expect(body).toHaveTextContent('会话已移入回收站')
    expect(body).toHaveTextContent('正在恢复 1/1 · 移动中 · 已用 0 秒')
    const button = screen.getByRole('button', { name: '撤销' })
    const status = screen.getByRole('status')
    expect(button.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('裸失败提示（publishFailure：拖放被拒等无落点失败）', () => {
  it('无横幅时失败原文由 undo-toast 顶上', () => {
    render(<UndoToast deps={createFakeRemote()} />)
    act(() => { publishFailureNotice('运行中的会话不能移入回收站') })
    expect(screen.getByRole('alert')).toHaveTextContent('运行中的会话不能移入回收站')
  })

  it('有横幅时新动作失败立即可见，取代上一条成功横幅', () => {
    render(<UndoToast deps={createFakeRemote()} />)
    act(() => { publishUndoNotice({ entryId: 'e1', title: 'T' }) })
    expect(screen.getByRole('alert')).toHaveTextContent('已移入回收站')
    act(() => { publishFailureNotice('运行中的会话不能移入回收站') })
    expect(screen.getByRole('alert')).toHaveTextContent('运行中的会话不能移入回收站')
    expect(screen.queryByText(/已移入回收站/)).not.toBeInTheDocument()
  })
})

// 焦点与关闭（指南 `persistent-toast-notifications`）：短时自动熄灭的横幅，焦点停在里面时不许卸掉；
// 显式关闭钮可聚焦但不抢焦点，手动关掉后把焦点还给挂载那一刻的落点；横幅统一挂进带名字的 region。
describe('焦点与关闭', () => {
  it('焦点在横幅里的动作上时暂停自动熄灭，离开后从冻结点续', () => {
    vi.useFakeTimers()
    const onDone = vi.fn()
    render(
      <Toast
        text="已删除"
        holdMs={3000}
        onDone={onDone}
        actions={[{ label: '撤销', onClick: vi.fn() }]}
      />,
    )
    const undo = screen.getByRole('button', { name: '撤销' })
    act(() => { undo.focus() })
    act(() => { vi.advanceTimersByTime(60_000) })
    expect(onDone).not.toHaveBeenCalled()

    act(() => { undo.blur() })
    // 3000 停留 + 1000 淡出；焦点进来之前一拍都没走 ⇒ 恢复后仍是整段。
    act(() => { vi.advanceTimersByTime(3_999) })
    expect(onDone).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1) })
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  it('关闭钮手动关掉横幅，并把焦点还给挂载那一刻的落点', () => {
    const onDone = vi.fn()
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    outside.focus()
    render(<Toast text="已删除" holdMs={3000} closeLabel="关闭通知" onDone={onDone} />)
    const close = screen.getByRole('button', { name: '关闭通知' })
    act(() => { close.focus() })
    fireEvent.click(close)
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it('横幅挂进同一个带名字的容器 region', () => {
    render(<Toast text="已删除" holdMs={3000} regionLabel="通知" onDone={vi.fn()} />)
    const region = screen.getByRole('region', { name: '通知' })
    expect(region).toContainElement(screen.getByRole('alert'))
  })
})
