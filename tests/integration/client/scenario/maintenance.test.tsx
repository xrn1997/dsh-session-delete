/**
 * 主面板「维护」档的**用户场景层**：验证左栏切换、内联预览工作区（不再依赖弹窗看明细）、
 * 底部操作条确认清理、补暖、按条件筛选勾选并移入，以及「可调项」分层的读写闭环。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UndoToast } from '../../../../src/client/features/write/index.js'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import { FILTER_DELETE_CHUNK_SIZE } from '../../../../src/shared/apply-actions.js'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import {
  AGENT_OFF,
  type ApplyOutcome,
  type FilterPreviewWire,
  type OrphanReportWire,
} from '../../../../src/shared/wire.js'
import type { ApplyAction } from '../../../../src/shared/routes.js'
import { zhTranslate, type Translate } from '../../../../src/client/lib/copy.js'
import { DEFAULT_CONFIG } from '../../../../src/server/config.js'
import type { ConfigForm, ConfigSnapshot } from '../../../../src/client/scene.js'
import { installWidthObserver } from '../../../client/support/observe-width.js'
import { createFakeRemote, remoteOk, type FakeRemote } from '../../../client/support/fake-remote.js'
import { outcomes, deleteOutcomes, trashRow, ok } from '../../../client/support/outcomes.js'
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
  moveScope: { kind: 'selection', followers: [] },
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

function makeDeps(over: Partial<FakeRemote> = {}) {
  let snapshot: ConfigSnapshot = {
    status: 'ready',
    revision: 0,
    writable: true,
    value: DEFAULT_CONFIG,
    base: DEFAULT_CONFIG,
    user: {},
  }
  const listeners = new Set<() => void>()
  const publish = (patch: Partial<ConfigSnapshot>) => {
    snapshot = { ...snapshot, ...patch }
    for (const listener of listeners) listener()
  }
  const mutate = vi.fn<ConfigForm['mutate']>(async (ops, revision) => {
    if (snapshot.revision !== revision) return false
    const current = structuredClone(snapshot.value) as Record<string, unknown>
    const user = structuredClone(snapshot.user) as Record<string, unknown>
    const base = snapshot.base as Record<string, unknown>
    const overrides = { ...(user.agent as object) }
    for (const op of ops) {
      const key = op.path.at(-1) ?? ''
      const agent = op.path[0] === 'agent'
      const layer = agent ? overrides : user
      if (agent) user.agent = overrides
      if (op.op === 'unset') Reflect.deleteProperty(layer, key)
      else Object.assign(layer, { [key]: op.value })
      const inherited = agent ? (base.agent as Record<string, unknown>) : base
      Object.assign(agent ? (current.agent as object) : current, { [key]: op.op === 'set' ? op.value : inherited[key] })
    }
    publish({ revision: revision + 1, value: current, user })
    return true
  })
  const get = vi.fn(() => ({
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    mutate,
  }))
  getDefaultClientScene().settings.set({
    get,
    describe: () => ({ getSnapshot: () => ({ error: null }), subscribe: () => () => {}, ensure: async () => {} }),
  })
  return Object.assign(
    createFakeRemote({
      list: vi.fn(async () => remoteOk([])),
      applyOutcomes: vi.fn(
        async (action: ApplyAction, ids: readonly string[]): Promise<RemoteOutcome<ApplyOutcome[]>> =>
          remoteOk(outcomes(action, ids)),
      ),
      ...over,
    }),
    { get, mutate, publish },
  )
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
  afterEach(() => {
    getDefaultClientScene().capabilities.reset()
  })

  it('整批移入按祖先折叠后的分块逐块提交，实际数含折叠与未命中的孩子', async () => {
    const firstChunkIds = Array.from({ length: FILTER_DELETE_CHUNK_SIZE - 1 }, (_, i) => `mnemon-${i + 1}`)
    const secondChunkIds = [`mnemon-${FILTER_DELETE_CHUNK_SIZE}`, `mnemon-${FILTER_DELETE_CHUNK_SIZE + 1}`]
    const sessionIds = ['child', ...firstChunkIds, ...secondChunkIds]
    const total = sessionIds.length + 1
    const report: FilterPreviewWire = {
      ...FILTER_MATCHES,
      sessionIds,
      totalSessions: sessionIds.length,
      unownedCount: sessionIds.length,
      moveScope: {
        kind: 'all',
        total,
        owned: 1,
        chunks: [
          { ids: firstChunkIds, guard: { extraIds: ['child', 'external'], ownedIds: ['external'] } },
          { ids: secondChunkIds, guard: { extraIds: [], ownedIds: [] } },
        ],
      },
    }
    const requests: string[][] = []
    const deps = makeDeps({
      filterPreview: vi.fn(async () => remoteOk(report)),
      applyOutcomes: vi.fn(async (_action: ApplyAction, ids: readonly string[]) => {
        requests.push([...ids])
        return remoteOk(
          ids.map((id) => {
            const row = trashRow(`entry-${id}`, id)
            return ok('delete', id, id === 'mnemon-1' ? { ...row, movedCount: 3 } : row)
          }),
        )
      }),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    const pane = within(slotElement('maintenance-filter'))
    fireEvent.click(pane.getByRole('button', { name: '筛选预览' }))
    const name = zhTranslate('maintenance.filter.confirmAll', { count: total })
    fireEvent.click(await screen.findByRole('button', { name }))
    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.getByText(/其中 1 个会话仍/)).toBeInTheDocument()
    fireEvent.click(dialog.getByRole('button', { name }))
    await waitFor(() => expect(requests).toHaveLength(2))
    expect(requests.flat()).toEqual([...firstChunkIds, ...secondChunkIds])
    expect(deps.applyOutcomes).toHaveBeenNthCalledWith(1, 'delete', firstChunkIds, {
      extraIds: ['child', 'external'],
      ownedIds: ['external'],
    })
    expect(deps.applyOutcomes).toHaveBeenNthCalledWith(2, 'delete', secondChunkIds, { extraIds: [], ownedIds: [] })
    expect(await pane.findByText(zhTranslate('maintenance.filter.done', { count: total }))).toBeInTheDocument()
  })

  it('子会话排在父会话前且同时勾选时，仅提交父会话并把子会话放进 extraIds；取消父时仅提交子会话', async () => {
    const report: FilterPreviewWire = {
      ...FILTER_MATCHES,
      sessionIds: ['child-newer', 'parent-older'],
      totalSessions: 2,
      unownedCount: 2,
      preview: [
        { sessionId: 'child-newer', projectDir: '--bg--', owned: false, archived: false, subagent: true, title: '子' },
        {
          sessionId: 'parent-older',
          projectDir: '--bg--',
          owned: false,
          archived: false,
          subagent: false,
          title: '父',
        },
      ],
      moveScope: { kind: 'selection', followers: [{ sessionId: 'child-newer', owned: false, via: ['parent-older'] }] },
    }
    const applyOutcomes = vi.fn(async (_action: ApplyAction, ids: readonly string[]) =>
      remoteOk(
        ids.map((id) =>
          ok(
            'delete',
            id,
            id === 'parent-older' ? { ...trashRow('entry-p', id), movedCount: 2 } : trashRow('entry-c', id),
          ),
        ),
      ),
    )
    const deps = makeDeps({
      filterPreview: vi.fn(async () => remoteOk(report)),
      applyOutcomes,
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    const pane = within(slotElement('maintenance-filter'))
    fireEvent.click(pane.getByRole('button', { name: '筛选预览' }))
    await pane.findByRole('checkbox', { name: '父' })
    fireEvent.click(within(slotElement('maintenance-actionbar')).getByRole('button', { name: '移入回收站（2 条）' }))
    const dialog = within(await screen.findByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: '移入回收站（2 条）' }))
    await waitFor(() =>
      expect(applyOutcomes).toHaveBeenCalledWith('delete', ['parent-older'], {
        extraIds: ['child-newer'],
        ownedIds: [],
      }),
    )
    expect(await pane.findByText(/已移入回收站 2 个会话/)).toBeInTheDocument()

    // 重新预览并仅勾选子会话：单独移入子会话
    fireEvent.click(pane.getByRole('button', { name: '筛选预览' }))
    fireEvent.click(await pane.findByRole('checkbox', { name: '父' }))
    fireEvent.click(within(slotElement('maintenance-actionbar')).getByRole('button', { name: '移入回收站（1 条）' }))
    const dialog2 = within(await screen.findByRole('dialog'))
    fireEvent.click(dialog2.getByRole('button', { name: '移入回收站（1 条）' }))
    await waitFor(() =>
      expect(applyOutcomes).toHaveBeenNthCalledWith(2, 'delete', ['child-newer'], {
        extraIds: [],
        ownedIds: [],
      }),
    )
  })

  it('取消勾选同组的孩子仍提示随父移入，另一个取消的工作区会话不计入确认', async () => {
    const report: FilterPreviewWire = {
      ...FILTER_MATCHES,
      sessionIds: ['mnemon-1', 'mnemon-2', 'other'],
      totalSessions: 3,
      unownedCount: 1,
      preview: [
        ...FILTER_MATCHES.preview.map((row, index) => ({ ...row, owned: index === 1, subagent: index === 1 })),
        { sessionId: 'other', projectDir: '--bg--', owned: true, archived: false, subagent: false, title: '无关会话' },
      ],
      moveScope: { kind: 'selection', followers: [{ sessionId: 'mnemon-2', owned: true, via: ['mnemon-1'] }] },
    }
    const deps = makeDeps({
      filterPreview: vi.fn(async () => remoteOk(report)),
      applyOutcomes: vi.fn(async () =>
        remoteOk(
          outcomes('delete', ['mnemon-1'], {
            'mnemon-1': { value: { ...trashRow('entry-1', 'mnemon-1'), movedCount: 2 } },
          }),
        ),
      ),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    const pane = within(slotElement('maintenance-filter'))
    fireEvent.click(pane.getByRole('button', { name: '筛选预览' }))
    fireEvent.click(await pane.findByRole('checkbox', { name: '记忆整理 2' }))
    fireEvent.click(pane.getByRole('checkbox', { name: '无关会话' }))
    expect(pane.getByText(/已选 1 个会话，另有 1 个子会话/)).toBeInTheDocument()
    fireEvent.click(within(slotElement('maintenance-actionbar')).getByRole('button', { name: '移入回收站（2 条）' }))
    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.getByText(/已选 1 个会话，另有 1 个子会话/)).toBeInTheDocument()
    expect(dialog.getByText(/其中 1 个会话仍/)).toBeInTheDocument()
    fireEvent.click(dialog.getByRole('button', { name: '移入回收站（2 条）' }))
    await waitFor(() =>
      expect(deps.applyOutcomes).toHaveBeenCalledWith('delete', ['mnemon-1'], {
        extraIds: ['mnemon-2'],
        ownedIds: ['mnemon-2'],
      }),
    )
    expect(await pane.findByText(/已移入回收站 2 个会话/)).toBeInTheDocument()
  })

  it('按条件移入回收站：内联展示项目分布与逐条勾选清单，支持取消勾选后再通过底部操作条移入', async () => {
    const deps = makeDeps({
      filterPreview: vi.fn(async () => remoteOk(FILTER_MATCHES)),
      applyOutcomes: vi.fn(async () => remoteOk(deleteOutcomes(['mnemon-2']))),
    })
    renderWide(deps)
    expect(deps.get).not.toHaveBeenCalled()

    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    expect(deps.filterPreview).not.toHaveBeenCalled()
    expect(deps.scanOrphans).not.toHaveBeenCalled()
    expect(deps.scanAttachmentOrphans).not.toHaveBeenCalled()
    expect(deps.scanProjectionCacheOrphans).not.toHaveBeenCalled()
    expect(deps.warmProjectionCache).not.toHaveBeenCalled()
    expect(deps.get).not.toHaveBeenCalled()

    const pane = slotElement('maintenance-filter')
    fireEvent.click(within(pane).getByRole('button', { name: /^项目与会话/ }))
    fireEvent.change(within(pane).getByLabelText('ID 前缀'), { target: { value: 'mnemon-*' } })
    fireEvent.click(within(pane).getByRole('button', { name: '筛选预览' }))

    // 提交后下拉浮层自动收起，项目分布与命中会话直接内联铺在右侧工作区（打开确认框前就看得见、能勾选）。
    expect(within(pane).queryByLabelText('ID 前缀')).toBeNull()
    expect(await within(pane).findByText(/命中 2 个会话/)).toBeInTheDocument()
    expect(within(pane).getByText('bg · 2 个 · 1.0KB')).toBeInTheDocument()
    expect(within(pane).getByText('记忆整理 1')).toBeInTheDocument()
    expect(within(pane).getByText('记忆整理 2')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    // 在右侧工作区里直接取消勾选第一条，底部操作条计数同步缩成 1 条。
    fireEvent.click(within(pane).getByText('记忆整理 1'))
    expect(within(pane).getByRole('checkbox', { name: '记忆整理 1' })).not.toBeChecked()
    fireEvent.click(within(pane).getByRole('button', { name: '调整条件' }))
    expect(within(pane).getByRole('button', { name: /^来源范围/ })).toHaveFocus()
    fireEvent.click(within(pane).getByRole('button', { name: /^ID 前缀.*mnemon-\*/ }))
    expect(within(pane).getByLabelText('ID 前缀')).toHaveValue('mnemon-*')
    expect(deps.filterPreview).toHaveBeenCalledTimes(1)
    const actionbar = slotElement('maintenance-actionbar')
    expect(within(actionbar).getByText('已选 1 / 2 个会话')).toBeInTheDocument()
    fireEvent.click(within(actionbar).getByRole('button', { name: '移入回收站（1 条）' }))

    // 紧凑确认框只做最终确认，不再复制那份列表。
    const dialog = within(await screen.findByRole('dialog'))
    expect(dialog.queryByText('记忆整理 2')).not.toBeInTheDocument()
    fireEvent.click(dialog.getByRole('button', { name: '移入回收站（1 条）' }))

    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalledWith('delete', ['mnemon-2'], { extraIds: [], ownedIds: [] })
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
    // 缩略图廊直接内联铺在工作区，无需打开确认框就能看图。
    expect(await within(pane).findAllByRole('button', { name: /打开图片/ })).toHaveLength(2)
    expect(deps.scanAttachmentOrphans).toHaveBeenCalledTimes(1)
    expect(pane.querySelector('[data-sd-attachment-strip]')).not.toBeNull()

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

  it('孤儿附件：普通文件与请求图片缓存也在同一段里显示并计入可清理项', async () => {
    const deps = makeDeps({
      scanAttachmentOrphans: vi.fn(async () =>
        remoteOk({
          count: 1,
          totalBytes: 10,
          items: [{ attachmentId: 'file-1', kind: 'file', name: 'report.pdf', bytes: 10 }],
          cache: { files: 2, bytes: 20 },
        }),
      ),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('孤儿附件')
    const pane = slotElement('maintenance-attachments')
    fireEvent.click(within(pane).getByRole('button', { name: '检查' }))
    expect(await within(pane).findByRole('button', { name: /report\.pdf/ })).toBeInTheDocument()
    expect(within(slotElement('attachment-banner')).getByText(/孤儿附件（图片与普通文件） 1 个/)).toBeInTheDocument()
    expect(within(slotElement('maintenance-actionbar')).getByText(/请求图片缓存.*2 个文件/)).toBeInTheDocument()
    expect(
      within(screen.getByRole('navigation', { name: '维护项目' })).getByRole('button', { name: '孤儿附件' })
        .textContent,
    ).toContain('3 个（含缓存）')
    expect(
      within(slotElement('maintenance-actionbar')).getByRole('button', { name: '清理这些附件' }),
    ).toBeInTheDocument()
  })

  it('仅有缓存时只确认并清理缓存，完成后重新检查', async () => {
    const scan = vi.fn(async () => remoteOk({ count: 0, totalBytes: 0, items: [], cache: { files: 0, bytes: 0 } }))
    scan.mockResolvedValueOnce(remoteOk({ count: 0, totalBytes: 0, items: [], cache: { files: 2, bytes: 20 } }))
    const deps = makeDeps({
      scanAttachmentOrphans: scan,
      cleanAttachmentOrphans: vi.fn(async () => remoteOk({ removed: 2, freedBytes: 20, failed: 0 })),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('孤儿附件')
    const pane = within(slotElement('maintenance-attachments'))
    fireEvent.click(pane.getByRole('button', { name: '检查' }))
    fireEvent.click(await screen.findByRole('button', { name: '清理缓存' }))
    const dialog = within(await screen.findByRole('dialog', { name: '清理请求图片缓存？' }))
    expect(deps.cleanAttachmentOrphans).not.toHaveBeenCalled()
    fireEvent.click(dialog.getByRole('button', { name: '清理缓存' }))
    await waitFor(() => expect(scan).toHaveBeenCalledTimes(2))
    expect(deps.cleanAttachmentOrphans).toHaveBeenCalledWith('cache-only')
    expect(pane.queryByRole('button', { name: '清理缓存' })).toBeNull()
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

  it('其他会话设置始终可达，保存显示方式后立即切换入口，隐藏时保留支持列表', async () => {
    const deps = makeDeps()
    renderWide(deps)
    const tab = () => screen.queryByRole('button', { name: '其他' })
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('其他会话')
    const choice = (name: string) => screen.getByRole('radio', { name })
    expect(choice('自动检测')).toBeChecked()
    expect(tab()).toBeNull()
    const catalog = within(screen.getByRole('region', { name: '支持的插件' }))
    const supported = [
      'DS-Bot',
      'dsh-im',
      'AuraBot',
      'dsh-chat-import',
      'dsh-session-manager · hkkz9522',
      'MJ-CJM · DSH-Bot',
      'TsubasaKotori · dsh-qingzhou',
    ]
    expect(catalog.getAllByRole('listitem')).toHaveLength(supported.length)
    for (const label of supported) expect(catalog.getByText(label)).toBeInTheDocument()
    expect(deps.capabilities).not.toHaveBeenCalled()
    expect(deps.integrations).not.toHaveBeenCalled()
    fireEvent.click(choice('始终显示'))
    expect(tab()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(tab()).toBeInTheDocument())
    expect(deps.mutate).toHaveBeenCalledWith([{ op: 'set', path: ['integrationDisplay'], value: 'always' }], 0)
    clickMaintNav('可调项')
    clickMaintNav('其他会话')
    expect(choice('始终显示')).toBeChecked()
    act(() => getDefaultClientScene().capabilities.applyProbe({ warm: true, integrations: true }))
    fireEvent.click(choice('隐藏'))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(tab()).toBeNull())
    expect(screen.getByText('DS-Bot')).toBeInTheDocument()
    expect(deps.mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['integrationDisplay'], value: 'hidden' }], 1)
    fireEvent.click(screen.getByRole('button', { name: /恢复继承/ }))
    expect(choice('自动检测')).toBeChecked()
    expect(tab()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(tab()).toBeInTheDocument())
    expect(deps.mutate).toHaveBeenLastCalledWith([{ op: 'unset', path: ['integrationDisplay'] }], 2)
  })

  it('入口设置被拒时只保留草稿，迟到的保存回执也不能覆盖更新的宿主设置', async () => {
    const deps = makeDeps()
    let finish = (_accepted: boolean) => {}
    deps.mutate.mockResolvedValueOnce(false).mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve
        }),
    )
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('其他会话')
    const always = screen.getByRole('radio', { name: '始终显示' })
    fireEvent.click(always)
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('宿主未接受修改')
    expect(always).toBeChecked()
    expect(screen.queryByRole('button', { name: '其他' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    clickMaintNav('可调项')
    act(() => deps.publish({ revision: 2, value: { ...DEFAULT_CONFIG, integrationDisplay: 'hidden' } }))
    await act(async () => finish(true))
    expect(screen.queryByRole('button', { name: '其他' })).toBeNull()
  })

  it('刷新数据迹象更新自动入口，不扫描会话，失败时保留上次结果', async () => {
    const deps = makeDeps()
    deps.capabilities
      .mockResolvedValueOnce(remoteOk({ warm: true, integrations: true, integrationSources: ['dsh-im'] }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(remoteOk({ warm: true }))
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('其他会话')
    const detect = () => fireEvent.click(screen.getByRole('button', { name: '重新检测' }))
    detect()
    expect(await screen.findByRole('button', { name: '其他' })).toBeInTheDocument()
    expect(screen.getByText('发现数据')).toBeInTheDocument()
    detect()
    await screen.findByText(/检测失败/)
    expect(screen.getByRole('button', { name: '其他' })).toBeInTheDocument()
    detect()
    await waitFor(() => expect(screen.queryByRole('button', { name: '其他' })).toBeNull())
    expect(deps.integrations).not.toHaveBeenCalled()
    expect(deps.mutate).not.toHaveBeenCalled()
  })

  it('缺少宿主表单时仍能查看支持范围，重新检测按服务端偏好恢复入口', async () => {
    const deps = makeDeps()
    deps.capabilities
      .mockResolvedValueOnce(remoteOk({ warm: true, integrationDisplay: 'always' }))
      .mockResolvedValueOnce(remoteOk({ warm: true, integrations: true, integrationDisplay: 'hidden' }))
    getDefaultClientScene().settings.set(null)
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('其他会话')
    expect(screen.getByText(/cordis.patch.yml/)).toBeInTheDocument()
    expect(screen.getByText('AuraBot')).toBeInTheDocument()
    const detect = screen.getByRole('button', { name: '重新检测' })
    fireEvent.click(detect)
    expect(await screen.findByRole('button', { name: '其他' })).toBeInTheDocument()
    fireEvent.click(detect)
    await waitFor(() => expect(screen.queryByRole('button', { name: '其他' })).toBeNull())
  })

  it('Agent 权限：默认关闭，开启和免询问写入分别确认，彻底删除不提供始终允许', async () => {
    const deps = makeDeps()
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('Agent 权限')
    const toggle = await screen.findByRole('switch', { name: '允许 Agent 使用会话管理工具' })
    const trash = screen.getByRole('combobox', { name: '移入回收站' })
    for (const [name, description] of [
      ['查看回收站', 'dsd_list'],
      ['预览移入范围', 'dsd_preview'],
      ['移入回收站', 'dsd_move'],
      ['恢复', 'dsd_restore'],
      ['彻底删除', 'dsd_purge 不可恢复'],
    ] as const) {
      expect(screen.getByRole('combobox', { name })).toHaveAccessibleDescription(description)
    }
    expect(toggle).not.toBeChecked()
    expect(trash).toBeDisabled()
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: '继续配置' }))
    expect(trash).toHaveValue('deny')
    const purge = screen.getByRole('combobox', { name: '彻底删除' })
    expect(purge).toHaveValue('deny')
    expect(within(purge).queryByRole('option', { name: '始终允许' })).toBeNull()
    expect(within(trash).queryByRole('option', { name: '仅在回收站核对' })).toBeNull()
    expect(within(trash).getByRole('option', { name: '每次询问' })).toHaveValue('ask')
    expect([...purge.querySelectorAll('option')].map((option) => option.value)).toEqual(['deny', 'confirm', 'manual'])
    expect([...purge.querySelectorAll('option')].map((option) => option.textContent)).toEqual([
      '禁止',
      '在会话中确认（推荐）',
      '仅在回收站核对',
    ])
    fireEvent.change(purge, { target: { value: 'confirm' } })
    fireEvent.change(trash, { target: { value: 'allow' } })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(trash).toHaveValue('deny')
    fireEvent.change(trash, { target: { value: 'allow' } })
    fireEvent.click(screen.getByRole('button', { name: '始终允许' }))
    expect(deps.mutate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() =>
      expect(deps.mutate).toHaveBeenCalledWith(
        [
          { op: 'set', path: ['agent', 'enabled'], value: true },
          { op: 'set', path: ['agent', 'trash'], value: 'allow' },
          { op: 'set', path: ['agent', 'purge'], value: 'confirm' },
        ],
        0,
      ),
    )
    await screen.findByText('已保存，立即生效。')
    fireEvent.click(toggle)
    expect(trash).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() =>
      expect(deps.mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['agent', 'enabled'], value: false }], 1),
    )
  })

  it('读取已有 confirm 权限不改配置，切换仅发码即时解释核对，保存只修改彻底删除一项，并刷新导入清单入口', async () => {
    const deps = makeDeps()
    let purgeEnabled = false
    deps.capabilities.mockImplementation(async () => remoteOk({ warm: true, purgeSelection: purgeEnabled }))
    const origMutate = deps.mutate.getMockImplementation()
    deps.mutate.mockImplementationOnce(async (ops, revision) => {
      const ok = (await origMutate?.(ops, revision)) ?? false
      if (ok) purgeEnabled = true
      return ok
    })
    const existing = { ...DEFAULT_CONFIG, agent: { ...AGENT_OFF, enabled: true, purge: 'confirm' } }
    deps.publish({ value: existing, base: existing, revision: 4 })
    getDefaultClientScene().capabilities.setPurgeSelection(false)
    renderWide(deps)
    expect(screen.queryByRole('button', { name: '导入清单' })).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('Agent 权限')
    const purge = await screen.findByRole('combobox', { name: '彻底删除' })
    expect(purge).toHaveValue('confirm')
    expect(within(purge).queryByRole('option', { name: /宿主审批/ })).toBeNull()
    expect(within(purge).getByRole('option', { name: '在会话中确认（推荐）' })).toHaveValue('confirm')
    expect(purge).toHaveAccessibleDescription(/确认卡.*never.*回收站核对/)
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
    expect(within(purge).getByRole('option', { name: '仅在回收站核对' })).toHaveValue('manual')
    fireEvent.change(purge, { target: { value: 'manual' } })
    expect(purge).toHaveAccessibleDescription(/回收站.*勾选.*确认/)
    expect(purge).not.toHaveAccessibleDescription(/never/)
    expect(deps.mutate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await screen.findByText('已保存，立即生效。')
    expect(deps.mutate).toHaveBeenCalledWith([{ op: 'set', path: ['agent', 'purge'], value: 'manual' }], 4)
    expect(purge).toHaveValue('manual')
    fireEvent.click(screen.getByRole('button', { name: '回收站' }))
    expect(await screen.findByRole('button', { name: '导入清单' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '维护' }))
    clickMaintNav('Agent 权限')
    const purgeAgain = await screen.findByRole('combobox', { name: '彻底删除' })
    fireEvent.click(screen.getByRole('button', { name: '恢复继承「彻底删除」' }))
    expect(purgeAgain).toHaveValue('confirm')
    expect(purgeAgain).toHaveAccessibleDescription(/确认卡.*never/)
    expect(deps.mutate).toHaveBeenCalledTimes(1)
  })

  it('切档往返后再次保存 Agent 权限，早先晚到的能力探测结果不会覆盖新状态', async () => {
    const deps = makeDeps()
    let resolveFirst!: (value: Awaited<ReturnType<FakeRemote['capabilities']>>) => void
    let resolveSecond!: (value: Awaited<ReturnType<FakeRemote['capabilities']>>) => void
    const first = new Promise<Awaited<ReturnType<FakeRemote['capabilities']>>>((resolve) => {
      resolveFirst = resolve
    })
    const second = new Promise<Awaited<ReturnType<FakeRemote['capabilities']>>>((resolve) => {
      resolveSecond = resolve
    })
    deps.capabilities.mockReturnValueOnce(first).mockReturnValueOnce(second)
    const initial = { ...DEFAULT_CONFIG, agent: { ...AGENT_OFF, enabled: true, purge: 'deny' } }
    deps.publish({ value: initial, base: initial, revision: 1 })
    getDefaultClientScene().capabilities.setPurgeSelection(false)
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('Agent 权限')
    fireEvent.change(await screen.findByRole('combobox', { name: '彻底删除' }), { target: { value: 'manual' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await screen.findByText('已保存，立即生效。')
    fireEvent.click(screen.getByRole('button', { name: '回收站' }))
    fireEvent.click(screen.getByRole('button', { name: '维护' }))
    clickMaintNav('Agent 权限')
    fireEvent.change(await screen.findByRole('combobox', { name: '彻底删除' }), { target: { value: 'deny' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await screen.findByText('已保存，立即生效。')
    await act(async () => {
      resolveSecond(remoteOk({ warm: false, purgeSelection: false }))
      await second
    })
    await act(async () => {
      resolveFirst(remoteOk({ warm: true, purgeSelection: true }))
      await first
    })
    expect(getDefaultClientScene().capabilities.warm()).toBe(false)
    expect(getDefaultClientScene().capabilities.purgeSelection()).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '回收站' }))
    expect(screen.queryByRole('button', { name: '导入清单' })).toBeNull()
  })

  it('可调项保留非法输入和关联错误，放弃后恢复当前值且不写入', async () => {
    const deps = makeDeps()
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('可调项')
    const field = await screen.findByLabelText('孤儿附件预览条数')
    fireEvent.change(field, { target: { value: '9a' } })
    expect(field).toHaveValue('9a')
    expect(field).toHaveAccessibleDescription(/整数/)
    expect(screen.getByRole('alert')).toHaveTextContent('整数')
    fireEvent.click(screen.getByRole('button', { name: '放弃修改' }))
    expect(await screen.findByLabelText('孤儿附件预览条数')).toHaveValue('200')
    expect(deps.mutate).not.toHaveBeenCalled()
  })

  it('只读设置可查看，不会显示正在保存或提交变更', async () => {
    const deps = makeDeps()
    deps.publish({ writable: false, revision: 4 })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('可调项')
    expect(await screen.findByText('设置只读。')).toBeInTheDocument()
    expect(screen.getByLabelText('孤儿附件预览条数')).toBeDisabled()
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
    expect(deps.mutate).not.toHaveBeenCalled()
  })

  it('全部关闭逐项写入禁止，避免恢复继承的授权', async () => {
    const deps = makeDeps()
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('Agent 权限')
    fireEvent.click(await screen.findByRole('button', { name: '全部关闭' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() =>
      expect(deps.mutate).toHaveBeenCalledWith(
        Object.entries(AGENT_OFF).map(([key, value]) => ({ op: 'set', path: ['agent', key], value })),
        0,
      ),
    )
  })

  it('旧权限被撤销后保存冲突，重新加载最新权限，不能重试旧授权', async () => {
    const deps = makeDeps()
    deps.publish({ revision: 1, value: { ...DEFAULT_CONFIG, agent: { ...AGENT_OFF, enabled: true, trash: 'allow' } } })
    deps.mutate.mockImplementationOnce(async () => {
      deps.publish({ revision: 2, value: DEFAULT_CONFIG })
      return false
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('Agent 权限')
    fireEvent.change(await screen.findByRole('combobox', { name: '查看回收站' }), { target: { value: 'ask' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('重新选择')
    expect(screen.getByRole('combobox', { name: '查看回收站' })).toHaveAccessibleDescription(/dsd_list.*请重新选择此项/)
    expect(screen.getByRole('combobox', { name: '查看回收站' })).toHaveValue('ask')
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: '覆盖保存' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '放弃修改' }))
    expect(await screen.findByRole('switch')).not.toBeChecked()
    expect(screen.getByRole('combobox', { name: '移入回收站' })).toHaveValue('deny')
    expect(deps.mutate).toHaveBeenCalledTimes(1)
  })

  it('设置响应缺 Agent 字段时按关闭显示，不整页失败', async () => {
    const deps = makeDeps()
    deps.publish({
      revision: 2,
      value: { orphanPreviewLimit: 200, maxAttachmentBytes: 20 * 1024 * 1024, maxJsonRefBytes: 10 * 1024 * 1024 },
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('Agent 权限')
    const toggle = await screen.findByRole('switch', { name: '允许 Agent 使用会话管理工具' })
    expect(toggle).not.toBeChecked()
    expect(screen.getByRole('combobox', { name: '查看回收站' })).toHaveValue('deny')
    expect(screen.getByRole('combobox', { name: '查看回收站' })).toBeDisabled()
  })

  it('设置响应带未知键时只取已知字段，不阻塞表单', async () => {
    const deps = makeDeps()
    deps.publish({
      revision: 3,
      value: {
        ...DEFAULT_CONFIG,
        futureTop: true,
        agent: { ...AGENT_OFF, enabled: true, list: 'ask', futureTool: 'allow' },
      },
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('Agent 权限')
    expect(await screen.findByRole('switch', { name: '允许 Agent 使用会话管理工具' })).toBeChecked()
    expect(screen.getByRole('combobox', { name: '查看回收站' })).toHaveValue('ask')
  })

  it('同值覆盖也能恢复继承，预览、放弃和保存分开', async () => {
    const deps = makeDeps()
    deps.publish({ user: { orphanPreviewLimit: 200 } })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('可调项')
    fireEvent.click(await screen.findByRole('button', { name: /恢复继承/ }))
    expect(deps.mutate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '放弃修改' }))
    fireEvent.click(screen.getByRole('button', { name: /恢复继承/ }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await screen.findByText('已保存，立即生效。')
    expect(deps.mutate).toHaveBeenCalledWith([{ op: 'unset', path: ['orphanPreviewLimit'] }], 0)
    expect(screen.queryByText('已覆盖')).toBeNull()
  })

  it('外部更新保留草稿，只有显式覆盖才按屏幕上的新版本写入', async () => {
    const deps = makeDeps()
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('可调项')
    const input = await screen.findByLabelText('孤儿附件预览条数')
    fireEvent.change(input, { target: { value: '120' } })
    act(() =>
      deps.publish({
        revision: 5,
        writable: false,
        value: { ...DEFAULT_CONFIG, orphanPreviewLimit: 180, maxJsonRefBytes: 300 },
      }),
    )
    expect(input).toHaveValue('120')
    expect(input).toBeDisabled()
    expect(screen.getByLabelText('附件引用扫描的单 JSON 上限')).toHaveValue('300')
    act(() => deps.publish({ writable: true }))
    fireEvent.submit(screen.getByRole('button', { name: '覆盖保存' }))
    expect(deps.mutate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '覆盖保存' }))
    await screen.findByText('已保存，立即生效。')
    expect(deps.mutate).toHaveBeenCalledWith([{ op: 'set', path: ['orphanPreviewLimit'], value: 120 }], 5)
  })

  it('权限独立于异常的数值，恢复继承开启时也需要确认', async () => {
    const deps = makeDeps()
    deps.publish({
      value: { ...DEFAULT_CONFIG, orphanPreviewLimit: 0 },
      base: { ...DEFAULT_CONFIG, agent: { ...AGENT_OFF, enabled: true } },
      user: { agent: { enabled: false } },
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('Agent 权限')
    fireEvent.click(await screen.findByRole('button', { name: /恢复继承/ }))
    fireEvent.click(screen.getByRole('button', { name: '继续配置' }))
    expect(screen.getByRole('switch')).toBeChecked()
    expect(deps.mutate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await screen.findByText('已保存，立即生效。')
    expect(deps.mutate).toHaveBeenCalledWith([{ op: 'unset', path: ['agent', 'enabled'] }], 0)
  })

  it('保存中切换子页，宿主拒绝后显示未保存的通知', async () => {
    const deps = makeDeps()
    let resolveWrite = (_accepted: boolean) => {}
    deps.mutate.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveWrite = resolve
      }),
    )
    renderWide(deps)
    render(<UndoToast deps={deps} />)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('可调项')
    fireEvent.change(await screen.findByLabelText('孤儿附件预览条数'), { target: { value: '123' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    clickMaintNav('Agent 权限')
    resolveWrite(false)
    expect(await screen.findByText(/未保存的设置/)).toBeInTheDocument()
    clickMaintNav('可调项')
    expect(await screen.findByLabelText('孤儿附件预览条数')).toHaveValue('200')
  })

  it('语言变化不重置未保存的设置草稿', async () => {
    const deps = makeDeps()
    const translate =
      (unavailable: string): Translate =>
      (key, params) =>
        key === 'config.unavailable' ? unavailable : zhTranslate(key, params)
    const observer = installWidthObserver()
    const { rerender } = render(<TrashPanel deps={deps} t={translate('甲')} />)
    act(() => {
      observer.pump(1200)
    })
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    clickMaintNav('可调项')
    const input = await screen.findByLabelText<HTMLInputElement>('孤儿附件预览条数')
    fireEvent.change(input, { target: { value: '120' } })
    expect(deps.get).toHaveBeenCalledTimes(1)
    rerender(<TrashPanel deps={deps} t={translate('乙')} />)
    expect(deps.get).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText<HTMLInputElement>('孤儿附件预览条数')).toHaveValue('120')
  })

  it('可调项：点进维护左栏「可调项」才读一次，修改并保存后回填状态', async () => {
    const deps = makeDeps()
    renderWide(deps)
    expect(deps.get).not.toHaveBeenCalled()

    fireEvent.click(await screen.findByRole('button', { name: '维护' }))
    expect(deps.get).not.toHaveBeenCalled()

    clickMaintNav('可调项')
    await waitFor(() => {
      expect(deps.get).toHaveBeenCalledTimes(1)
    })
    const input = await screen.findByLabelText<HTMLInputElement>('孤儿附件预览条数')
    fireEvent.change(input, { target: { value: '120' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(deps.mutate).toHaveBeenCalledWith([{ op: 'set', path: ['orphanPreviewLimit'], value: 120 }], 0)
    })
    expect(await screen.findByText('已保存，立即生效。')).toBeInTheDocument()
  })

  it('按条件移入支持项目、闲置天数、活动日期范围与日志体积下限，并拦截非法输入', async () => {
    const deps = makeDeps({
      filterPreview: vi.fn(async () => remoteOk(FILTER_MATCHES)),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))

    const pane = within(slotElement('maintenance-filter'))
    // 通过「来源范围」下拉菜单取消默认的「仅未归属」，仅填项目/闲置天数/体积/日期范围也可预览
    fireEvent.click(pane.getByRole('button', { name: /^来源范围/ }))
    fireEvent.click(pane.getByRole('checkbox', { name: '仅未归属任何工作区' }))
    fireEvent.click(pane.getByRole('button', { name: /^项目与会话/ }))
    fireEvent.change(pane.getByLabelText('项目'), { target: { value: 'demo-app' } })
    fireEvent.click(pane.getByRole('button', { name: /^时间与体积/ }))
    fireEvent.change(pane.getByLabelText('闲置天数（至少）'), { target: { value: '30' } })
    fireEvent.change(pane.getByLabelText('日志体积下限（MB）'), { target: { value: '20' } })
    fireEvent.change(pane.getByLabelText('开始日期'), { target: { value: '2026-10-01' } })
    fireEvent.change(pane.getByLabelText('结束日期'), { target: { value: '2026-11-30' } })

    const scanBtn = pane.getByRole('button', { name: '筛选预览' })
    expect(scanBtn).toBeEnabled()
    fireEvent.click(scanBtn)

    await waitFor(() => {
      expect(deps.filterPreview).toHaveBeenCalledWith(
        {
          idPrefix: '',
          titleQuery: '',
          projectQuery: 'demo-app',
          idleDays: 30,
          activityAfter: new Date(2026, 9, 1, 0, 0, 0, 0).getTime(),
          activityBefore: new Date(2026, 10, 30, 23, 59, 59, 999).getTime(),
          minBytes: 20 * 1024 * 1024,
          unownedOnly: false,
          archivedOnly: false,
        },
        expect.any(AbortSignal),
      )
    })

    // 倒置日期范围阻止发送并给出告警；Esc 收起浮层后告警仍保留在工具栏下且焦点回到触发钮
    fireEvent.click(pane.getByRole('button', { name: /^时间与体积/ }))
    const dateFrom = pane.getByLabelText('开始日期')
    fireEvent.change(dateFrom, { target: { value: '2026-12-01' } })
    expect(pane.getByRole('alert')).toHaveTextContent('活动日期范围无效')
    expect(scanBtn).toBeDisabled()
    fireEvent.keyDown(dateFrom, { key: 'Escape' })
    expect(pane.queryByLabelText('开始日期')).toBeNull()
    expect(pane.getByRole('button', { name: /^时间与体积/ })).toHaveFocus()
    expect(pane.getByRole('alert')).toHaveTextContent('活动日期范围无效')

    // 点异常条件标签重新打开浮层，一键清除日期范围后恢复可筛选
    fireEvent.click(pane.getByRole('button', { name: /^活动日期范围/ }))
    fireEvent.click(pane.getByRole('button', { name: '清除日期范围' }))
    expect(pane.queryByRole('alert')).toBeNull()
    expect(scanBtn).toBeEnabled()

    // 快捷预设胶囊点击切换（选中 / 取消）、单项标签移除与清空条件
    const preset90 = pane.getByRole('button', { name: '90 天' })
    fireEvent.click(preset90)
    expect(preset90).toHaveAttribute('aria-pressed', 'true')
    expect(pane.getByLabelText('闲置天数（至少）')).toHaveValue('90')
    fireEvent.click(preset90)
    expect(preset90).toHaveAttribute('aria-pressed', 'false')
    expect(pane.getByLabelText('闲置天数（至少）')).toHaveValue('')

    const preset50 = pane.getByRole('button', { name: '50 MB' })
    fireEvent.click(preset50)
    expect(preset50).toHaveAttribute('aria-pressed', 'true')
    expect(pane.getByLabelText('日志体积下限（MB）')).toHaveValue('50')

    fireEvent.click(pane.getByRole('button', { name: '移除条件「项目 demo-app」' }))
    expect(pane.queryByRole('button', { name: /项目.*demo-app/ })).toBeNull()

    fireEvent.click(pane.getByRole('button', { name: '清空条件' }))
    expect(pane.queryByRole('button', { name: /日志体积下限/ })).toBeNull()
    expect(scanBtn).toBeDisabled()
  })

  it('活动日期范围：支持快捷时间段、斜杠日期失焦归一与内联日历逆序双点自动排序', async () => {
    const deps = makeDeps({
      filterPreview: vi.fn(async () => remoteOk(FILTER_MATCHES)),
    })
    renderWide(deps)
    fireEvent.click(await screen.findByRole('button', { name: '维护' }))

    const pane = within(slotElement('maintenance-filter'))
    fireEvent.click(pane.getByRole('button', { name: /^时间与体积/ }))

    // 快捷预设切换（选中 / 取消）
    const last7 = pane.getByRole('button', { name: '近 7 天' })
    fireEvent.click(last7)
    expect(last7).toHaveAttribute('aria-pressed', 'true')
    const afterInput = pane.getByLabelText<HTMLInputElement>('开始日期')
    const beforeInput = pane.getByLabelText<HTMLInputElement>('结束日期')
    expect(afterInput.value).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(beforeInput.value).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(afterInput.value <= beforeInput.value).toBe(true)
    fireEvent.click(last7)
    expect(afterInput).toHaveValue('')
    expect(beforeInput).toHaveValue('')

    // 手动输入斜杠简写失焦后自动归一为 YYYY-MM-DD
    fireEvent.change(afterInput, { target: { value: '2026/10/5' } })
    fireEvent.blur(afterInput)
    expect(afterInput).toHaveValue('2026-10-05')

    // 展开内联日历，先点 20 日再点 10 日自动排成 10 日 → 20 日；日历内按 Esc 只收起日历
    fireEvent.click(pane.getByRole('button', { name: '选择日期' }))
    const grid = pane.getByRole('grid', { name: '活动日期范围' })
    const day20 = grid.querySelector<HTMLButtonElement>('[data-iso="2026-10-20"]')
    const day10 = grid.querySelector<HTMLButtonElement>('[data-iso="2026-10-10"]')
    if (day20 === null || day10 === null) throw new Error('missing calendar day buttons')
    fireEvent.click(day20)
    expect(afterInput).toHaveValue('2026-10-20')
    expect(beforeInput).toHaveValue('')
    fireEvent.click(day10)
    expect(afterInput).toHaveValue('2026-10-10')
    expect(beforeInput).toHaveValue('2026-10-20')

    fireEvent.keyDown(day10, { key: 'Escape' })
    expect(pane.queryByRole('grid', { name: '活动日期范围' })).toBeNull()
    expect(pane.getByRole('button', { name: '选择日期' })).toHaveFocus()
    // 浮层仍在，直接回车/点预览生效
    expect(pane.getByLabelText('开始日期')).toHaveValue('2026-10-10')

    // 已有起止日期时点击「结束日期」再点日历，应更新结束日期而不是清空结束日期覆盖开始日期
    fireEvent.click(beforeInput)
    const grid2 = pane.getByRole('grid', { name: '活动日期范围' })
    const day15 = grid2.querySelector<HTMLButtonElement>('[data-iso="2026-10-15"]')
    if (day15 === null) throw new Error('missing day 15')
    fireEvent.click(day15)
    expect(afterInput).toHaveValue('2026-10-10')
    expect(beforeInput).toHaveValue('2026-10-15')

    // 松散日期格式无需先失焦即可直接回车提交，且点外部关闭时同步归一；非十进制体积被拒、空白日期不生成标签
    fireEvent.change(pane.getByLabelText('日志体积下限（MB）'), { target: { value: '0x10' } })
    expect(pane.getByRole('alert')).toHaveTextContent('日志体积下限')
    fireEvent.change(pane.getByLabelText('日志体积下限（MB）'), { target: { value: '' } })

    fireEvent.change(afterInput, { target: { value: '2026/10/2' } })
    fireEvent.change(beforeInput, { target: { value: '20261012' } })
    expect(pane.queryByRole('alert')).toBeNull()
    fireEvent.pointerDown(document.body)
    expect(pane.getByRole('button', { name: /^活动日期范围.*2026-10-02 → 2026-10-12/ })).toBeInTheDocument()

    // 空白日期不生成标签也不抬高徽章计数
    fireEvent.click(pane.getByRole('button', { name: /^时间与体积/ }))
    fireEvent.change(pane.getByLabelText('开始日期'), { target: { value: '   ' } })
    fireEvent.change(pane.getByLabelText('结束日期'), { target: { value: '' } })
    fireEvent.pointerDown(document.body)
    expect(pane.queryByRole('button', { name: /活动日期范围/ })).toBeNull()
  })

  it('FilterPopover：校验状态变化或日历展开不反复调用 hidePopover，避免输入失焦', async () => {
    const showPopover = vi.fn(function (this: HTMLElement) {
      this.dataset.mockPopoverOpen = '1'
      // jsdom 的默认 UA 样式对 `[popover]` 设 `display: none` 且不实现原生 `:popover-open` 状态。
      this.style.display = 'block'
    })
    const hidePopover = vi.fn(function (this: HTMLElement) {
      delete this.dataset.mockPopoverOpen
      this.style.display = 'none'
    })
    const origShow = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'showPopover')
    const origHide = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'hidePopover')
    const origMatches = Object.getOwnPropertyDescriptor(Element.prototype, 'matches')
    Object.defineProperty(HTMLElement.prototype, 'showPopover', {
      configurable: true,
      writable: true,
      value: showPopover,
    })
    Object.defineProperty(HTMLElement.prototype, 'hidePopover', {
      configurable: true,
      writable: true,
      value: hidePopover,
    })
    Object.defineProperty(HTMLElement.prototype, 'matches', {
      configurable: true,
      writable: true,
      value(this: HTMLElement, selector: string): boolean {
        if (selector === ':popover-open') return this.dataset.mockPopoverOpen === '1'
        const fallback = origMatches?.value as ((this: Element, s: string) => boolean) | undefined
        return fallback === undefined ? false : fallback.call(this, selector)
      },
    })
    try {
      const deps = makeDeps()
      renderWide(deps)
      fireEvent.click(await screen.findByRole('button', { name: '维护' }))
      const pane = within(slotElement('maintenance-filter'))
      fireEvent.click(pane.getByRole('button', { name: /^时间与体积/ }))
      expect(showPopover).toHaveBeenCalledTimes(1)
      expect(hidePopover).toHaveBeenCalledTimes(0)

      // 输入单个字符触发校验告警、再输入合法日期、展开日历，全程不触发 hidePopover/showPopover 重建
      const afterInput = pane.getByLabelText('开始日期')
      fireEvent.change(afterInput, { target: { value: '2' } })
      fireEvent.change(afterInput, { target: { value: '2026-10-01' } })
      fireEvent.click(pane.getByRole('button', { name: '选择日期' }))
      expect(showPopover).toHaveBeenCalledTimes(1)
      expect(hidePopover).toHaveBeenCalledTimes(0)
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, 'matches')
      if (origShow === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'showPopover')
      else Object.defineProperty(HTMLElement.prototype, 'showPopover', origShow)
      if (origHide === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'hidePopover')
      else Object.defineProperty(HTMLElement.prototype, 'hidePopover', origHide)
    }
  })
})
