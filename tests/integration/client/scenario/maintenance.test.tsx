/**
 * 主面板「维护」档的**用户场景层**：验证左栏切换、内联预览工作区（不再依赖弹窗看明细）、
 * 底部操作条确认清理、补暖、按条件筛选勾选并移入，以及「可调项」分层的读写闭环。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import type { ApplyOutcome, FilterPreviewWire, OrphanReportWire } from '../../../../src/shared/wire.js'
import type { ApplyAction } from '../../../../src/shared/routes.js'
import { installWidthObserver } from '../../../client/support/observe-width.js'
import { createFakeRemote, remoteOk, type FakeRemote } from '../../../client/support/fake-remote.js'
import { outcomes } from '../../../client/support/outcomes.js'
import type { RemoteOutcome } from '../../../../src/client/api/remote.js'

/** 无主子会话报告：一组两个孩子，字节按组给。 */
const ORPHANS: OrphanReportWire = {
  roots: ['kid-1', 'kid-2'],
  totalSessions: 2,
  totalBytes: 4096,
  missingParents: 1,
  groups: [{ projectDir: '--p--', sessions: 2, bytes: 4096 }],
}

const FILTER_MATCHES: FilterPreviewWire = {
  available: true,
  sessionIds: ['mnemon-1', 'mnemon-2'],
  totalSessions: 2,
  totalBytes: 1024,
  missingSizeCount: 0,
  archivedCount: 0,
  unownedCount: 2,
  subagentCount: 0,
  groups: [{ projectDir: '--bg--', count: 2, bytes: 1024 }],
  preview: [
    {
      sessionId: 'mnemon-1',
      projectDir: '--bg--',
      title: '记忆整理 1',
      owned: false,
      archived: false,
      subagent: false,
      sizeBytes: 512,
    },
    {
      sessionId: 'mnemon-2',
      projectDir: '--bg--',
      title: '记忆整理 2',
      owned: false,
      archived: false,
      subagent: false,
      sizeBytes: 512,
    },
  ],
}

function makeDeps(over: Partial<FakeRemote> = {}): FakeRemote {
  return createFakeRemote({
    list: vi.fn(async () => remoteOk([])),
    applyOutcomes: vi.fn(
      async (action: ApplyAction, ids: readonly string[]): Promise<RemoteOutcome<ApplyOutcome[]>> =>
        remoteOk(outcomes(action, ids)),
    ),
    ...over,
  })
}

/** 宽档：左清单右详情（jsdom 量不到宽度，这趟替身是必需的）。 */
function renderWide(deps: FakeRemote): void {
  const observer = installWidthObserver()
  render(<TrashPanel deps={deps} />)
  act(() => {
    observer.pump(1200)
  })
}

function slotElement(slot: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-dsh-session-delete="${slot}"]`)
  if (element === null) throw new Error(`missing slot element: ${slot}`)
  return element
}

function clickMaintNav(name: string): void {
  const nav = within(screen.getByRole('navigation', { name: '维护项目' }))
  fireEvent.click(nav.getByRole('button', { name }))
}

describe('面板维护与设置 · 用户场景', () => {
  it('按条件移入回收站：内联展示项目分布与逐条勾选清单，支持取消勾选后再通过底部操作条移入', async () => {
    const deps = makeDeps({
      filterPreview: vi.fn(async () => remoteOk(FILTER_MATCHES)),
    })
    renderWide(deps)
    expect(deps.config).not.toHaveBeenCalled()

    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    expect(deps.filterPreview).not.toHaveBeenCalled()
    expect(deps.scanOrphans).not.toHaveBeenCalled()
    expect(deps.scanAttachmentOrphans).not.toHaveBeenCalled()
    expect(deps.scanProjectionCacheOrphans).not.toHaveBeenCalled()
    expect(deps.warmProjectionCache).not.toHaveBeenCalled()
    expect(deps.config).not.toHaveBeenCalled()

    const pane = slotElement('maintenance-filter')
    fireEvent.change(within(pane).getByLabelText('ID 前缀'), { target: { value: 'mnemon-*' } })
    fireEvent.click(within(pane).getByRole('button', { name: '筛选预览' }))

    // 项目分布与命中会话直接内联铺在右侧工作区（打开确认框前就看得见、能勾选）。
    expect(await within(pane).findByText(/命中 2 个会话/)).toBeInTheDocument()
    expect(within(pane).getByText('bg · 2 个 · 1.0KB')).toBeInTheDocument()
    expect(within(pane).getByText('记忆整理 1')).toBeInTheDocument()
    expect(within(pane).getByText('记忆整理 2')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    // 在右侧工作区里直接取消勾选第一条，底部操作条计数同步缩成 1 条。
    fireEvent.click(within(pane).getByRole('checkbox', { name: '记忆整理 1' }))
    const actionbar = slotElement('maintenance-actionbar')
    expect(within(actionbar).getByText('已选 1 / 2 个会话')).toBeInTheDocument()
    fireEvent.click(within(actionbar).getByRole('button', { name: '移入回收站（1 条）' }))

    // 紧凑确认框只做最终确认，不再复制那份列表。
    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.queryByText('记忆整理 2')).not.toBeInTheDocument()
    fireEvent.click(dialog.getByRole('button', { name: '移入回收站（1 条）' }))

    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith('delete', ['mnemon-2'])
    })
    expect(await within(pane).findByText('已移入回收站 1 个会话（可随时在回收站恢复）。')).toBeInTheDocument()
  })

  it('孤儿附件：内联平铺缩略图廊供直接浏览，再通过底部操作条确认清理', async () => {
    const deps = makeDeps({
      scanAttachmentOrphans: vi.fn(async () =>
        remoteOk({
          count: 2,
          totalBytes: 2048,
          items: [
            { attachmentId: 'att-1', bytes: 1024 },
            { attachmentId: 'att-2', bytes: 1024 },
          ],
        }),
      ),
      cleanAttachmentOrphans: vi.fn(async () => remoteOk({ removed: 2, freedBytes: 2048, failed: 0 })),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('孤儿附件')

    expect(deps.scanAttachmentOrphans).not.toHaveBeenCalled()
    const pane = slotElement('maintenance-attachments')
    expect(within(pane).getByText('尚未检查')).toBeInTheDocument()

    fireEvent.click(within(pane).getByRole('button', { name: '检查' }))
    await waitFor(() => {
      expect(deps.scanAttachmentOrphans).toHaveBeenCalledTimes(1)
    })
    // 缩略图廊直接内联铺在工作区，无需打开确认框就能看图。
    expect(pane.querySelector('[data-sd-attachment-strip]')).not.toBeNull()
    expect(within(pane).getAllByRole('button', { name: /打开图片/ })).toHaveLength(2)

    const actionbar = slotElement('maintenance-actionbar')
    fireEvent.click(within(actionbar).getByRole('button', { name: '清理这些附件' }))
    const dialog = within(await screen.findByRole('dialog'))
    expect(document.querySelectorAll('[data-sd-attachment-strip]')).toHaveLength(1)
    fireEvent.click(dialog.getByRole('button', { name: '清理这些附件' }))

    await waitFor(() => {
      expect(deps.cleanAttachmentOrphans).toHaveBeenCalledTimes(1)
    })
    expect(await within(pane).findByText(/已清理 2 个/)).toBeInTheDocument()
  })

  it('孤儿会话：内联展示项目分组，切回回收站再切回维护仍保留所在项目与已查报告', async () => {
    const deps = makeDeps({
      scanOrphans: vi.fn(async () => remoteOk(ORPHANS)),
      applyOutcomes: vi.fn(async (action: ApplyAction, ids: readonly string[]) =>
        remoteOk(
          action === 'orphan-clean'
            ? [{ id: 'kid-1', action, ok: true, value: { removed: 2, freedBytes: 4096 } }]
            : outcomes(action, ids),
        ),
      ),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('孤儿会话')

    const pane = slotElement('maintenance-orphans')
    expect(deps.scanOrphans).not.toHaveBeenCalled()
    fireEvent.click(within(pane).getByRole('button', { name: '检查' }))
    await waitFor(() => {
      expect(deps.scanOrphans).toHaveBeenCalledTimes(1)
    })
    expect(await within(slotElement('orphan-banner')).findByText(/回收站之外发现 2 个无主子会话/)).toBeInTheDocument()
    expect(within(pane).getByText('p · 2 个 · 4.0KB')).toBeInTheDocument()
    // 左栏状态跟着这一档的检查结果走（不必切进右栏也能看见有没有查、查出几条）。
    await waitFor(() => {
      expect(
        within(screen.getByRole('navigation', { name: '维护项目' })).getByRole('button', { name: '孤儿会话' })
          .textContent,
      ).toContain('2 个')
    })

    // 切到回收站再切回来，当前左栏项目（「孤儿会话」）与已查报告一起保留。
    fireEvent.click(screen.getByRole('button', { name: /^回收站/ }))
    fireEvent.click(screen.getByRole('button', { name: '维护' }))
    expect(within(slotElement('orphan-banner')).getByText(/回收站之外发现 2 个无主子会话/)).toBeInTheDocument()

    const actionbar = slotElement('maintenance-actionbar')
    fireEvent.click(within(actionbar).getByRole('button', { name: '清理' }))
    const dialog = within(await screen.findByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: '清理' }))
    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith('orphan-clean', ['kid-1', 'kid-2'])
    })
  })

  it('投影缓存：孤儿检查/清理与补暖在「投影缓存」页共存并各自工作', async () => {
    const deps = makeDeps({
      scanProjectionCacheOrphans: vi.fn(async () => remoteOk({ count: 3 })),
      cleanProjectionCacheOrphans: vi.fn(async () => remoteOk({ removed: 3, failed: 0 })),
      warmProjectionCache: vi.fn(async () => remoteOk({ available: true, filled: 5, failed: 0 })),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('投影缓存')

    const pane = slotElement('maintenance-projection')
    fireEvent.click(within(pane).getByRole('button', { name: '检查' }))
    expect(await within(pane).findByText('发现 3 条没有对应会话的投影缓存记录')).toBeInTheDocument()

    fireEvent.click(within(pane).getByRole('button', { name: '清理这些记录' }))
    const dialog = within(await screen.findByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: '清理这些记录' }))
    await waitFor(() => {
      expect(deps.cleanProjectionCacheOrphans).toHaveBeenCalledTimes(1)
    })
    expect(await within(pane).findByText('已清理 3 条投影缓存记录')).toBeInTheDocument()

    fireEvent.click(within(pane).getByRole('button', { name: '开始补暖' }))
    expect(await within(pane).findByText('已补暖 5 条')).toBeInTheDocument()
  })

  it('维护段空态：未检查时只提示怎么开始，查出结果后空态收起、清理动作落在底部操作条', async () => {
    const deps = makeDeps({
      scanProjectionCacheOrphans: vi.fn(async () => remoteOk({ count: 2 })),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('投影缓存')

    const pane = slotElement('maintenance-projection')
    const hint = within(pane).getByRole('status')
    expect(hint).toHaveTextContent('检查')
    expect(document.querySelector('[data-dsh-session-delete="maintenance-actionbar"]')).toBeNull()

    fireEvent.click(within(pane).getByRole('button', { name: '检查' }))
    expect(await within(pane).findByText('发现 2 条没有对应会话的投影缓存记录')).toBeInTheDocument()
    expect(hint).not.toBeInTheDocument()

    // 清理动作从横幅移到常驻底部操作条：查出结果后唯一入口在这里。
    const actionbar = slotElement('maintenance-actionbar')
    expect(within(actionbar).getByRole('button', { name: '清理这些记录' })).toBeInTheDocument()
  })

  it('激活探测到宿主没有补暖面 ⇒ 补暖区整块隐藏，投影缓存检查照常', async () => {
    getDefaultClientScene().capabilities.setWarm(false)
    const deps = makeDeps({
      scanProjectionCacheOrphans: vi.fn(async () => remoteOk({ count: 0 })),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('投影缓存')

    const pane = slotElement('maintenance-projection')
    expect(within(pane).queryByRole('button', { name: '开始补暖' })).toBeNull()
    expect(within(pane).queryByText('补暖投影缓存')).toBeNull()

    fireEvent.click(within(pane).getByRole('button', { name: '检查' }))
    expect(await within(pane).findByText('没有发现')).toBeInTheDocument()
    expect(within(pane).getByRole('status')).toHaveTextContent('没有需要清理的项目')
    expect(within(pane).queryByRole('button', { name: '清理这些记录' })).toBeNull()
  })

  it('可调项：点进维护左栏「可调项」才读一次，修改并保存后回填状态', async () => {
    const deps = makeDeps()
    renderWide(deps)
    expect(deps.config).not.toHaveBeenCalled()

    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    expect(deps.config).not.toHaveBeenCalled()

    clickMaintNav('可调项')
    await waitFor(() => {
      expect(deps.config).toHaveBeenCalledTimes(1)
    })
    const input = await screen.findByLabelText<HTMLInputElement>('孤儿附件预览条数')
    fireEvent.change(input, { target: { value: '120' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(deps.saveConfig).toHaveBeenCalledWith(expect.objectContaining({ orphanPreviewLimit: 120 }))
    })
    expect(await screen.findByText('已保存；插件正在重启。')).toBeInTheDocument()
  })
})
