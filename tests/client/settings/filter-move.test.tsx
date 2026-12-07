/**
 * 设置页「按条件移入回收站」手动段（`filter-move.tsx`）：
 * 初始态零请求、条件校验、筛选预览各态、未截断单条剔除、超块大小分块执行、中途失败中止与修订台通知。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { zhTranslate } from '../../../src/client/core/copy.js'
import { getDefaultClientScene } from '../../../src/client/scene.js'
import {
  FILTER_DELETE_CHUNK_SIZE,
  FilterMoveSection,
} from '../../../src/client/settings/filter-move.js'
import type { FilterPreviewWire } from '../../../src/shared/wire.js'
import { createFakeRemote, remoteFail, remoteOk, type FakeRemote } from '../support/fake-remote.js'
import { failed, ok, outcomes } from '../support/outcomes.js'

function renderSection(over: Partial<FakeRemote> = {}) {
  const deps = createFakeRemote(over)
  const view = render(<FilterMoveSection deps={deps} t={zhTranslate} />)
  return { deps, ...view }
}

const sampleReport = (over: Partial<Extract<FilterPreviewWire, { available: true }>> = {}): FilterPreviewWire => ({
  available: true,
  sessionIds: ['mnemon-1', 'mnemon-2'],
  totalSessions: 2,
  totalBytes: 2048,
  missingSizeCount: 0,
  archivedCount: 1,
  unownedCount: 2,
  subagentCount: 1,
  groups: [{ projectDir: '--p--', count: 2, bytes: 2048 }],
  preview: [
    {
      sessionId: 'mnemon-1',
      projectDir: '--p--',
      title: '记忆任务 1',
      sizeBytes: 1024,
      archived: true,
      owned: false,
      subagent: true,
    },
    {
      sessionId: 'mnemon-2',
      projectDir: '--p--',
      title: '记忆任务 2',
      sizeBytes: 1024,
      archived: false,
      owned: false,
      subagent: false,
    },
  ],
  ...over,
})

describe('按条件移入回收站 · 初始与条件门槛', () => {
  it('挂载不发请求，默认勾选「仅未归属任何工作区」，全空时禁用筛选按钮', () => {
    const { deps } = renderSection()
    expect(deps.filterPreview).not.toHaveBeenCalled()
    expect(screen.queryByText('尚未检查')).not.toBeInTheDocument()
    const unowned = screen.getByRole('checkbox', { name: '仅未归属任何工作区' })
    const archived = screen.getByRole('checkbox', { name: '仅已归档会话' })
    expect(unowned).toBeChecked()
    expect(archived).not.toBeChecked()

    const scanBtn = screen.getByRole('button', { name: '筛选预览' })
    expect(scanBtn).toBeEnabled()

    // 只填星号并取消勾选：无有效条件时禁用并出提示。
    fireEvent.change(screen.getByLabelText('ID 前缀'), { target: { value: '***' } })
    fireEvent.click(unowned)
    expect(scanBtn).toBeDisabled()
    expect(screen.getByText('请至少输入一个条件或勾选一个范围。')).toBeInTheDocument()
  })
})

describe('按条件移入回收站 · 筛选预览各态', () => {
  it('语料不可见 / 筛选失败可重试 / 零命中各自上屏', async () => {
    const filterPreview = vi.fn()
      .mockResolvedValueOnce(remoteOk({ available: false }))
      .mockResolvedValueOnce(remoteFail({ code: 'sessiondelete/io', message: '读挂了' }))
      .mockResolvedValueOnce(remoteOk(sampleReport({
        sessionIds: [], totalSessions: 0, totalBytes: 0, archivedCount: 0, unownedCount: 0, subagentCount: 0,
        groups: [], preview: [],
      })))
    renderSection({ filterPreview })

    fireEvent.click(screen.getByRole('button', { name: '筛选预览' }))
    await waitFor(() => expect(screen.getByText('宿主的会话查询服务不可用，暂时无法筛选。')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '筛选预览' }))
    await waitFor(() => expect(screen.getByText('筛选失败：读挂了')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.getByText('没有符合条件的会话')).toBeInTheDocument())
  })

  it('命中含工作区会话时在横幅与确认框均给出醒目提示', async () => {
    renderSection({
      filterPreview: vi.fn(async () => remoteOk(sampleReport({ unownedCount: 1 }))),
    })
    fireEvent.change(screen.getByLabelText('ID 前缀'), { target: { value: 'mnemon-*' } })
    fireEvent.click(screen.getByRole('button', { name: '筛选预览' }))
    await waitFor(() => expect(screen.getByText('注意：其中 1 个会话当前仍属于某个工作区。')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '预览并移入回收站…' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('其中 1 个会话仍在工作区列表中可见；移入回收站后会同时从对应工作区摘除。')).toBeInTheDocument()
    // 可恢复动作不标实心红 danger。
    const confirmBtn = within(dialog).getByRole('button', { name: '移入回收站（2 条）' })
    expect(confirmBtn.getAttribute('style') ?? '').not.toContain('state-error')
  })
})

describe('按条件移入回收站 · 预览剔除与分块执行', () => {
  it('未截断列表允许取消勾选个别会话，确认后仅移入所选并戳两台修订台', async () => {
    const scene = getDefaultClientScene()
    const trashBefore = scene.trashRevisions.read()
    const archiveBefore = scene.archiveRevisions.read()
    const { deps } = renderSection({
      filterPreview: vi.fn(async () => remoteOk(sampleReport())),
    })
    fireEvent.click(screen.getByRole('button', { name: '筛选预览' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '预览并移入回收站…' })).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '预览并移入回收站…' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '记忆任务 2' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '移入回收站（1 条）' }))

    await waitFor(() => expect(deps.applyOutcomes).toHaveBeenCalledWith('delete', ['mnemon-1']))
    await waitFor(() => expect(screen.getByText('已移入回收站 1 个会话（可随时在回收站恢复）。')).toBeInTheDocument())
    expect(scene.trashRevisions.read()).toBe(trashBefore + 1)
    expect(scene.archiveRevisions.read()).toBe(archiveBefore + 1)
  })

  it('命中超过预览样本时仅列样本并按块大小分块串行提交；中途通道失败立即中止并如实报告剩余量', async () => {
    // 服务端预览样本上限是 100（`FILTER_PREVIEW_LIMIT`）；块大小与预览样本是两件事。
    const PREVIEW_SAMPLE_SIZE = 100
    const total = FILTER_DELETE_CHUNK_SIZE + 5
    const ids = Array.from({ length: total }, (_, i) => `mnemon-${i}`)
    const preview = ids.slice(0, PREVIEW_SAMPLE_SIZE).map((sessionId) => ({
      sessionId,
      projectDir: '--p--',
      title: sessionId,
      sizeBytes: 10,
      archived: true,
      owned: false,
      subagent: false,
    }))
    const applyOutcomes = vi.fn()
      .mockResolvedValueOnce(remoteOk(outcomes('delete', ids.slice(0, FILTER_DELETE_CHUNK_SIZE))))
      .mockResolvedValueOnce(remoteFail({ code: 'client/unknown', message: '连接断开' }))

    const scene = getDefaultClientScene()
    const trashBefore = scene.trashRevisions.read()
    const archiveBefore = scene.archiveRevisions.read()
    renderSection({
      filterPreview: vi.fn(async () => remoteOk(sampleReport({
        sessionIds: ids,
        totalSessions: total,
        totalBytes: total * 10,
        archivedCount: total,
        unownedCount: total,
        subagentCount: 0,
        preview,
      }))),
      applyOutcomes,
    })

    fireEvent.click(screen.getByRole('button', { name: '筛选预览' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '预览并移入回收站…' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '预览并移入回收站…' }))

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText(`以下仅预览前 ${PREVIEW_SAMPLE_SIZE} 条，确认后会处理全部 ${total} 条命中会话；请先核对条件无误后再执行。`))
      .toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: `全部移入回收站（${total} 条）` }))

    await waitFor(() => expect(applyOutcomes).toHaveBeenCalledTimes(2))
    expect(applyOutcomes.mock.calls[0]).toEqual(['delete', ids.slice(0, FILTER_DELETE_CHUNK_SIZE)])
    expect(applyOutcomes.mock.calls[1]).toEqual(['delete', ids.slice(FILTER_DELETE_CHUNK_SIZE)])
    await waitFor(() => {
      expect(screen.getByText(`已移入 ${FILTER_DELETE_CHUNK_SIZE} 个，后续 5 个因通道失败未处理：连接断开`))
        .toBeInTheDocument()
    })
    expect(scene.trashRevisions.read()).toBe(trashBefore + 1)
    expect(scene.archiveRevisions.read()).toBe(archiveBefore + 1)
  })

  it('2 块全部成功时同样只在整趟结束后统一失效两台修订台一次', async () => {
    const PREVIEW_SAMPLE_SIZE = 100
    const total = FILTER_DELETE_CHUNK_SIZE + 5
    const ids = Array.from({ length: total }, (_, i) => `mnemon-${i}`)
    const preview = ids.slice(0, PREVIEW_SAMPLE_SIZE).map((sessionId) => ({
      sessionId,
      projectDir: '--p--',
      title: sessionId,
      sizeBytes: 10,
      archived: true,
      owned: false,
      subagent: false,
    }))
    const applyOutcomes = vi.fn()
      .mockResolvedValueOnce(remoteOk(outcomes('delete', ids.slice(0, FILTER_DELETE_CHUNK_SIZE))))
      .mockResolvedValueOnce(remoteOk(outcomes('delete', ids.slice(FILTER_DELETE_CHUNK_SIZE))))

    const scene = getDefaultClientScene()
    const trashBefore = scene.trashRevisions.read()
    const archiveBefore = scene.archiveRevisions.read()
    renderSection({
      filterPreview: vi.fn(async () => remoteOk(sampleReport({
        sessionIds: ids,
        totalSessions: total,
        totalBytes: total * 10,
        archivedCount: total,
        unownedCount: total,
        subagentCount: 0,
        preview,
      }))),
      applyOutcomes,
    })

    fireEvent.click(screen.getByRole('button', { name: '筛选预览' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '预览并移入回收站…' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '预览并移入回收站…' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: `全部移入回收站（${total} 条）` }))

    await waitFor(() => expect(applyOutcomes).toHaveBeenCalledTimes(2))
    await waitFor(() => {
      expect(screen.getByText(`已移入回收站 ${total} 个会话（可随时在回收站恢复）。`)).toBeInTheDocument()
    })
    expect(scene.trashRevisions.read()).toBe(trashBefore + 1)
    expect(scene.archiveRevisions.read()).toBe(archiveBefore + 1)
  })

  it('单块内部分会话失败（如运行中）时汇报已移入与失败数', async () => {
    const applyOutcomes = vi.fn(async () => remoteOk([
      ok('delete', 'mnemon-1', {
        id: 'e1', sessionId: 'mnemon-1', projectDir: '--p--', workspaceId: '', wasArchived: true,
        deletedAt: 1, title: '记忆任务 1', sizeBytes: 1024,
      }),
      failed('delete', 'mnemon-2', '会话正在运行', 'sessiondelete/live'),
    ]))
    renderSection({
      filterPreview: vi.fn(async () => remoteOk(sampleReport())),
      applyOutcomes,
    })
    fireEvent.click(screen.getByRole('button', { name: '筛选预览' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '预览并移入回收站…' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '预览并移入回收站…' }))
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '移入回收站（2 条）' }))
    })
    await waitFor(() => expect(screen.getByText('已移入 1 个，1 个未能移入：会话正在运行')).toBeInTheDocument())
  })
})
