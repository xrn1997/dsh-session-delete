// 关框规则与页脚壳（ADR-0052）住 `ConfirmDialog`：在飞时取消与关闭都按住，各框只交 `busy`。
// 行为经它的 props 判——规则的判据不另立接缝。
import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ConfirmDialog } from '../../../src/client/widgets/confirm-dialog.js'
import { zhTranslate } from '../../../src/client/core/copy.js'
import type { OrphanReportWire } from '../../../src/shared/wire.js'
import type { TrashEntryLike } from '../../../src/client/core/remote.js'
import { TrashConfirm } from '../../../src/client/panel/trash-confirm.js'
import { OrphanConfirm } from '../../../src/client/settings/orphan-confirm.js'
import { createFakeRemote } from '../support/fake-remote.js'

const entry: TrashEntryLike = {
  id: 'a',
  sessionId: 'session-a',
  projectDir: '--p--',
  workspaceId: 'ws',
  wasArchived: false,
  deletedAt: 1,
  sizeBytes: 10,
  releaseBytes: 10,
  title: 'A',
}

const report: OrphanReportWire = {
  roots: ['session-root'],
  totalSessions: 1,
  totalBytes: 10,
  missingParents: 0,
  groups: [{ projectDir: '--p--', sessions: 1, bytes: 10 }],
}

const noop = (): void => {}

/** 现成的壳：四件文案与正文钉死，只留 `busy` / `onCancel` / `danger` / `busyLabel` 四个旋钮。 */
function shell(props: {
  readonly danger?: boolean
  readonly busy?: boolean
  readonly onCancel?: () => void
  readonly busyLabel?: string
} = {}): ReactElement {
  return (
    <ConfirmDialog
      title="壳的标题"
      closeLabel="关闭对话框"
      cancelLabel="取消这一次"
      confirmLabel="确认这一次"
      busy={props.busy ?? false}
      onCancel={props.onCancel ?? noop}
      onConfirm={noop}
      {...(props.danger === undefined ? {} : { danger: props.danger })}
      {...(props.busyLabel === undefined ? {} : { busyLabel: props.busyLabel })}
    >
      <p>壳里的正文</p>
    </ConfirmDialog>
  )
}

// 初始焦点在安全动作上（指南 `dialog`：破坏性确认把自动焦点给取消），而不是 header 那颗关闭钮——
// 忙碌档里后者是 `aria-disabled` 的死键。标题用 h1（模态是作用域里的第一枚标题）。
describe('初始焦点与标题层级', () => {
  it('打开即落在取消上，标题是 level-1', () => {
    render(shell())
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消这一次' }))
    expect(screen.getByRole('heading', { level: 1, name: '壳的标题' })).toBeInTheDocument()
  })

  it('标记了却不可聚焦（忙碌档置灰的取消）时退回首个可聚焦元素', () => {
    render(shell({ busy: true }))
    expect(screen.getByRole('button', { name: '取消这一次' })).toBeDisabled()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '关闭对话框' }))
  })
})

describe('确认框的关闭规则', () => {
  it('busy 时关闭无效且取消键置灰；空闲时才交回 onCancel', () => {
    const onCancel = vi.fn()
    const view = render(shell({ busy: true, onCancel }))
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('button', { name: '关闭对话框' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('button', { name: '取消这一次' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '取消这一次' }))
    fireEvent.click(screen.getByRole('button', { name: '关闭对话框' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onCancel).not.toHaveBeenCalled()

    view.rerender(shell({ busy: false, onCancel }))
    expect(screen.getByRole('dialog')).not.toHaveAttribute('aria-busy')
    expect(screen.getByRole('button', { name: '关闭对话框' })).not.toHaveAttribute('aria-disabled')
    expect(screen.getByRole('button', { name: '取消这一次' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: '关闭对话框' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})

describe('各张确认框都走同一条关框规则', () => {
  it('回收站恢复框：busy 时取消与 Esc 都拦住，空闲才交回', () => {
    const onCancel = vi.fn()
    const view = render(
      <TrashConfirm
        deps={createFakeRemote()}
        pending={{ kind: 'restore', ids: ['a'] }}
        restoreEntries={[entry]}
        busy
        t={zhTranslate}
        onCancel={onCancel}
        onConfirmPurge={noop}
        onConfirmRestore={noop}
      />,
    )
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onCancel).not.toHaveBeenCalled()

    view.rerender(
      <TrashConfirm
        deps={createFakeRemote()}
        pending={{ kind: 'restore', ids: ['a'] }}
        restoreEntries={[entry]}
        busy={false}
        t={zhTranslate}
        onCancel={onCancel}
        onConfirmPurge={noop}
        onConfirmRestore={noop}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('回收站彻底删除框：busy 时取消与 Esc 都拦住，空闲才交回', () => {
    const onCancel = vi.fn()
    const view = render(
      <TrashConfirm
        deps={createFakeRemote()}
        pending={{ kind: 'entry', entry }}
        restoreEntries={[]}
        busy
        t={zhTranslate}
        onCancel={onCancel}
        onConfirmPurge={noop}
        onConfirmRestore={noop}
      />,
    )
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onCancel).not.toHaveBeenCalled()

    view.rerender(
      <TrashConfirm
        deps={createFakeRemote()}
        pending={{ kind: 'entry', entry }}
        restoreEntries={[]}
        busy={false}
        t={zhTranslate}
        onCancel={onCancel}
        onConfirmPurge={noop}
        onConfirmRestore={noop}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('无主子会话清理框：busy 时取消与 Esc 都拦住，空闲才交回', () => {
    const onCancel = vi.fn()
    const view = render(
      <OrphanConfirm
        deps={createFakeRemote()}
        report={report}
        busy
        t={zhTranslate}
        onCancel={onCancel}
        onConfirm={noop}
      />,
    )
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onCancel).not.toHaveBeenCalled()

    view.rerender(
      <OrphanConfirm
        deps={createFakeRemote()}
        report={report}
        busy={false}
        t={zhTranslate}
        onCancel={onCancel}
        onConfirm={noop}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})

// 壳只共这一层（ADR-0052）：四件文案 + 两颗键的材质 + 关框规则。各框的正文与状态机不在这里判。
describe('共用的确认框页脚壳', () => {
  it('标题、关闭钮、两颗页脚键与正文都来自调用方，两颗键各走自己的回调', () => {
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    render(
      <ConfirmDialog
        title="壳的标题"
        closeLabel="关闭对话框"
        cancelLabel="取消这一次"
        confirmLabel="确认这一次"
        busy={false}
        onCancel={onCancel}
        onConfirm={onConfirm}
      >
        <p>壳里的正文</p>
      </ConfirmDialog>,
    )
    expect(screen.getByRole('dialog')).toHaveTextContent('壳的标题')
    expect(screen.getByRole('dialog')).toHaveTextContent('壳里的正文')
    fireEvent.click(screen.getByRole('button', { name: '关闭对话框' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '取消这一次' }))
    expect(onCancel).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: '确认这一次' }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('危险层级是一个旋钮：给了才换主按钮的材质，没给是普通 primary', () => {
    const plain = render(shell())
    const normal = screen.getByRole('button', { name: '确认这一次' })
    expect(normal.getAttribute('style') ?? '').not.toContain('--sd-button-primary-fill')
    plain.unmount()

    render(shell({ danger: true }))
    const danger = screen.getByRole('button', { name: '确认这一次' })
    expect(danger.getAttribute('style') ?? '').toContain('--sd-button-primary-fill')
  })

  it('busy 时两颗键一起按住（关框规则只在页脚壳里判一次）', () => {
    render(shell({ busy: true }))
    expect(screen.getByRole('button', { name: '取消这一次' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '确认这一次' })).toBeDisabled()
  })

  it('busy 时遮罩点击也关不掉框；非 busy 时遮罩照常关框', () => {
    // `Modal` 的遮罩 / 关闭钮 / Esc 都走同一个 `onClose`（页脚壳交给它的 `close`）；
    // 只钉两颗键的 disabled 证明不了这条——遮罩是另一条入口。
    const onCancel = vi.fn()
    const view = render(shell({ busy: true, onCancel }))
    fireEvent.click(document.querySelector('.sd-modal-mask') as Element)
    expect(onCancel).not.toHaveBeenCalled()

    view.rerender(shell({ busy: false, onCancel }))
    fireEvent.click(document.querySelector('.sd-modal-mask') as Element)
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})

// 忙碌面（spinner + 动作文案）：给了 `busyLabel` 才换文案，缺省时维持现状只置灰。
describe('共用的忙碌面', () => {
  it('busy + busyLabel ⇒ 确认钮换 spinner + 动作文案、仍 disabled、关框照旧拦住', () => {
    const onCancel = vi.fn()
    render(shell({ busy: true, busyLabel: '正在彻底删除', onCancel }))
    const button = screen.getByRole('button', { name: '正在彻底删除' })
    expect(button).toBeDisabled()
    expect(button.querySelector('.sd-spinner')).not.toBeNull()
    // 换的是文案不是叠加：原确认文案不该再出现在按钮上。
    expect(screen.queryByRole('button', { name: '确认这一次' })).not.toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('button', { name: '取消这一次' })).toBeDisabled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('busy 但没给 busyLabel ⇒ 维持现状：确认钮还叫确认这一次、只置灰，没有 spinner', () => {
    render(shell({ busy: true }))
    const button = screen.getByRole('button', { name: '确认这一次' })
    expect(button).toBeDisabled()
    expect(button.querySelector('.sd-spinner')).toBeNull()
  })

  it('空闲时 busyLabel 不上屏（它只属于忙碌面）', () => {
    render(shell({ busy: false, busyLabel: '正在彻底删除' }))
    expect(screen.getByRole('button', { name: '确认这一次' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: '正在彻底删除' })).not.toBeInTheDocument()
  })
})
