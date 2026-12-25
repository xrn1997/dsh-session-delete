/**
 * 归档详情投影（`archive-detail.tsx`）：信息表**恰五行**（项目 / 日志末条 / 会话 id / 大小 / 状态），
 * 无「回收站目录」「原本归档」；标题与大小与**选中行**配对（不重算）。
 * 子会话列表走共享视图：父视图里孩子都可点开（未归档孩子由只读根校验），孩子视图里不再开下一层。
 */
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ArchiveDetail, type ArchiveDetailProps } from '../../../../src/client/features/trash/archive-detail.js'
import { zhTranslate } from '../../../../src/client/lib/copy.js'
import { fileSizeText } from '../../../../src/client/lib/format.js'
import type { ArchiveDetailLike } from '../../../../src/client/api/remote.js'
import type { ArchiveDetailSubject } from '../../../../src/client/features/detail/use-archive-detail-reader.js'
import type { ArchiveRowWire } from '../../../../src/shared/wire.js'
import type { DetailState } from '../../../../src/client/features/detail/use-detail-reader.js'
import type { DetailFrame, DetailPager } from '../../../../src/client/features/detail/use-detail-frame.js'
import type { DetailOutline } from '../../../../src/client/features/detail/use-detail-frame.js'
import { createStore } from '../../../../src/client/state/value-store.js'

const row = (over: Partial<ArchiveRowWire> = {}): ArchiveRowWire => ({
  sessionId: 'session-a',
  projectDir: '--p--',
  title: '日志标题',
  updatedAt: 5,
  updatedAtSource: 'prompt',
  subagent: false,
  ...over,
})

const childSubject = (over: Partial<ArchiveDetailSubject> = {}): ArchiveDetailSubject => ({
  sessionId: 'kid-a',
  projectDir: '--p--',
  title: '孩子甲',
  label: '甲',
  ...over,
})

const detailOf = (over: Partial<ArchiveDetailLike> = {}): ArchiveDetailLike => ({
  sessionId: 'session-a',
  archived: true,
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
  ...over,
})

/** 投影测试不碰提问目录（目录只在栏外壳里渲染）：给一份空目录，只为满足帧的形状。 */
const EMPTY_OUTLINE: DetailOutline = {
  prompts: [],
  loadedIds: new Set(),
  hasOutline: false,
  disabled: false,
  handle: { activeId: createStore<string | null>(null), busyId: null, notice: null, jump: () => {} },
}

const pagerOf = (over: Partial<DetailPager> = {}): DetailPager => ({
  loadingOlder: false,
  olderFailure: null,
  onLoadOlder: vi.fn(),
  ...over,
})

function frameOf(
  state: DetailState<ArchiveDetailSubject, ArchiveDetailLike>,
  pager: DetailPager = pagerOf(),
): DetailFrame<ArchiveDetailSubject, ArchiveDetailLike> {
  return { state, pager, outline: EMPTY_OUTLINE }
}

function openInfo(): HTMLElement {
  fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.info') }))
  return screen.getByRole('dialog', { name: zhTranslate('detail.info') })
}

function detailElement(
  state: DetailState<ArchiveDetailSubject, ArchiveDetailLike>,
  over: Partial<ArchiveDetailProps> = {},
) {
  const props: ArchiveDetailProps = {
    frame: frameOf(state),
    busy: false,
    wide: true,
    detailNav: {},
    onRetry: vi.fn(),
    onBack: vi.fn(),
    t: zhTranslate,
    ...over,
  }
  return <ArchiveDetail {...props} />
}

describe('归档详情投影（ArchiveDetail）', () => {
  it('会话信息弹层里信息表恰五行：项目/日志末条/会话 id/大小/状态（已归档）；正文首屏不铺表', () => {
    render(
      detailElement({
        kind: 'ready',
        subject: row({ sizeBytes: 2048 }),
        detail: detailOf(),
      }),
    )
    // 完整属性表默认收在「会话信息」弹层里；标题下只留项目 / 模型与入口。
    expect(document.querySelectorAll('dt')).toHaveLength(0)
    expect(screen.queryByRole('button', { name: /^子会话/ })).toBeNull()
    const dialog = openInfo()
    const labels = [...dialog.querySelectorAll('dt')].map((dt) => dt.textContent)
    expect(labels).toEqual(['项目', '日志末条', '会话 id', '大小', '状态'])
    expect(within(dialog).getByText('已归档')).toBeInTheDocument()
    expect(within(dialog).queryByText('回收站目录')).not.toBeInTheDocument()
    expect(within(dialog).queryByText('原本归档')).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '复制项目' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '复制会话 id' })).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '复制状态' })).toBeNull()
    // 标题与大小与选中行配对：显示名 = 行的 label/title，大小 = 行的 sizeBytes（详情不重算）。
    expect(screen.getAllByText('日志标题').length).toBeGreaterThanOrEqual(1)
    expect(within(dialog).getByText(fileSizeText(2048))).toBeInTheDocument()
  })

  it('项目路径缺席 ⇒ 项目行显式占位且不挂复制钮，空槽不靠空值按钮冒充可复制', () => {
    render(
      detailElement({
        kind: 'ready',
        subject: row(),
        detail: detailOf({ cwd: '' }),
      }),
    )
    const dialog = openInfo()
    expect(within(dialog).getByText('未记录项目')).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '复制项目' })).toBeNull()
    expect(within(dialog).getByRole('button', { name: '复制会话 id' })).toBeInTheDocument()
  })

  it('sizeText 缺席 ⇒ 大小显式「—」、计量行不摆大小（详情不重算、不拿 0 冒充）', () => {
    render(
      detailElement({
        kind: 'ready',
        subject: row(), // 无 sizeBytes
        detail: detailOf(),
      }),
    )
    const dialog = openInfo()
    // 信息表的「大小」行显式「—」；计量行没有「大小」那一格（没有可信读数就不摆）。
    expect(within(dialog).getByText('—')).toBeInTheDocument()
    expect(within(dialog).getAllByText('大小')).toHaveLength(1)
  })

  it('sizeText 由行给 ⇒ 只有信息表那一行显示，计量行不重复', () => {
    render(
      detailElement({
        kind: 'ready',
        subject: row({ sizeBytes: 2048 }),
        detail: detailOf(),
      }),
    )
    const dialog = openInfo()
    expect(within(dialog).getAllByText('大小')).toHaveLength(1)
    expect(within(dialog).getAllByText(fileSizeText(2048))).toHaveLength(1)
  })

  it('标题排：行 label 最优先，其次详情自己的 label（独立子会话没有父行兜底）', () => {
    render(
      detailElement({
        kind: 'ready',
        subject: row({ label: '行 label', title: '清单标题' }),
        detail: detailOf({ label: '详情 label', logTitle: '日志标题' }),
      }),
    )
    expect(screen.getByText('行 label')).toBeInTheDocument()
    expect(screen.queryByText('详情 label')).not.toBeInTheDocument()
  })

  it('标题排：行没有 label 时用详情自己的 label，先于清单标题与日志标题', () => {
    render(
      detailElement({
        kind: 'ready',
        subject: row({ title: '清单标题' }),
        detail: detailOf({ label: '详情 label', logTitle: '日志标题' }),
      }),
    )
    expect(screen.getByText('详情 label')).toBeInTheDocument()
    expect(screen.queryByText('清单标题')).not.toBeInTheDocument()
  })

  it('归档子会话列表按总数和合计显示，列出的孩子都可以只读查看', () => {
    const onOpenChild = vi.fn()
    const childA = {
      sessionId: 'kid-a',
      archived: false,
      projectDir: '--p--',
      title: '孩子甲',
      label: '甲',
      updatedAt: 3,
      updatedAtSource: 'prompt' as const,
      sizeBytes: 10,
    }
    const childB = {
      sessionId: 'kid-b',
      archived: false,
      projectDir: '--p--',
      title: '孩子乙',
      sizeBytes: 20,
    }
    render(
      detailElement(
        {
          kind: 'ready',
          subject: row(),
          detail: detailOf({ subagents: [childA, childB], subagentsTotal: 4, subagentsSizeBytes: 1024 }),
        },
        { detailNav: { onOpenChild } },
      ),
    )

    expect(screen.queryByRole('dialog', { name: '子会话' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^子会话\s*4$/ }))
    const sheet = within(screen.getByRole('dialog', { name: '子会话' }))
    expect(sheet.getByText('子会话随归档父会话只读查看；它们不会随之归档或取消归档。')).toBeInTheDocument()
    expect(sheet.getByText('仅列出前 2 条，共 4 条')).toBeInTheDocument()
    expect(sheet.getByText(`合计 ${fileSizeText(1024)}`)).toBeInTheDocument()
    expect(sheet.getByRole('button', { name: /孩子乙/ })).toBeEnabled()
    fireEvent.click(sheet.getByRole('button', { name: /^甲/ }))
    expect(screen.queryByRole('dialog', { name: '子会话' })).toBeNull()
    expect(onOpenChild).toHaveBeenCalledWith('kid-a')
  })

  it('孩子视图：状态行说「随归档父会话查看」，孩子段不再交出下一层入口', () => {
    const onBack = vi.fn()
    const grandchild = { sessionId: 'grand-1', archived: false, projectDir: '--p--', title: '孙辈' }
    render(
      detailElement(
        {
          kind: 'ready',
          subject: childSubject(),
          detail: detailOf({ sessionId: 'kid-a', archived: false, subagents: [grandchild] }),
        },
        {
          detailNav: { parentContext: { title: '父会话', onBack } },
        },
      ),
    )
    expect(screen.queryByRole('button', { name: /^子会话/ })).toBeNull()
    const dialog = openInfo()
    expect(within(dialog).getByText('随归档父会话查看')).toBeInTheDocument()
    expect(within(dialog).queryByText('已归档')).not.toBeInTheDocument()
  })

  it('孩子视图：状态行认这一读的归档态——已归档孩子照实说「已归档」', () => {
    // 清单不可见（重读失败 / 语料缺席）时已归档孩子也会进孩子视图：状态行认 `ArchiveDetailWire.archived`
    // 这一格，不认 `parentContext` 在场与否，也不认主体上的旧快照（导航道会串，这一读的归档态不会）。
    render(
      detailElement(
        {
          kind: 'ready',
          subject: childSubject(),
          detail: detailOf({ sessionId: 'kid-a', archived: true }),
        },
        {
          detailNav: { parentContext: { title: '父会话', onBack: vi.fn() } },
        },
      ),
    )
    const dialog = openInfo()
    expect(within(dialog).getByText('已归档')).toBeInTheDocument()
    expect(within(dialog).queryByText('随归档父会话查看')).not.toBeInTheDocument()
  })

  it('导出 Markdown：支持选择仅对话 / 完整记录、携带 rootSessionId、处理截断提示与失败告警', async () => {
    const createObjectURL = vi.fn(() => 'blob:mock-md')
    // jsdom 不支持下载导航，真实文件下载由 Playwright 验证。
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const revokeObjectURL = vi.fn()
    const origCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
    const origRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeObjectURL })
    try {
      const exportArchive = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true as const,
          value: { filename: 'child.md', markdown: '# Child\n', truncated: true },
        })
        .mockResolvedValueOnce({
          ok: false as const,
          failure: { code: 'sessiondelete/io', message: '读不出日志' },
        })

      render(
        detailElement(
          {
            kind: 'ready',
            subject: childSubject(),
            detail: detailOf({ sessionId: 'kid-a', archived: false }),
          },
          {
            exportArchive,
            rootSessionId: 'parent-root',
            detailNav: { parentContext: { title: '父会话', onBack: vi.fn() } },
          },
        ),
      )

      // 1. 导出仅对话并触发下载 + 截断提示
      fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.export') }))
      fireEvent.click(screen.getByRole('menuitem', { name: zhTranslate('detail.export.dialogue') }))
      expect(await screen.findByText(zhTranslate('detail.export.truncated'))).toBeInTheDocument()
      expect(exportArchive).toHaveBeenCalledWith('kid-a', 'dialogue', 'parent-root', expect.any(AbortSignal))
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(download).toHaveBeenCalledTimes(1)

      // 2. 导出完整记录失败时显示 alert
      fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.export') }))
      fireEvent.click(screen.getByRole('menuitem', { name: zhTranslate('detail.export.full') }))
      expect(await screen.findByRole('alert')).toHaveTextContent('导出失败：读不出日志')
      expect(exportArchive).toHaveBeenLastCalledWith('kid-a', 'full', 'parent-root', expect.any(AbortSignal))
    } finally {
      download.mockRestore()
      if (origCreate === undefined) Reflect.deleteProperty(URL, 'createObjectURL')
      else Object.defineProperty(URL, 'createObjectURL', origCreate)
      if (origRevoke === undefined) Reflect.deleteProperty(URL, 'revokeObjectURL')
      else Object.defineProperty(URL, 'revokeObjectURL', origRevoke)
    }
  })

  it('导出反馈与在飞请求：切到 loading / holding / 另一条会话时立即中止并清空旧告警', async () => {
    let capturedSignal: AbortSignal | undefined
    const exportArchive = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false as const,
        failure: { code: 'sessiondelete/io', message: '旧会话导出失败' },
      })
      .mockImplementationOnce((_id, _mode, _root, signal: AbortSignal) => {
        capturedSignal = signal
        return new Promise(() => {})
      })

    const { rerender } = render(
      detailElement(
        {
          kind: 'ready',
          subject: childSubject(),
          detail: detailOf({ sessionId: 'kid-a', archived: false }),
        },
        { exportArchive },
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.export') }))
    fireEvent.click(screen.getByRole('menuitem', { name: zhTranslate('detail.export.dialogue') }))
    expect(await screen.findByRole('alert')).toHaveTextContent('旧会话导出失败')

    // 切到 failed / loading 态（ExportAction 卸载）：旧告警不得残留。
    rerender(
      detailElement(
        {
          kind: 'failed',
          subject: { sessionId: 'other-id', title: '另一条', projectDir: '--p--' },
          message: '加载失败',
        },
        { exportArchive },
      ),
    )
    expect(screen.queryByText(/旧会话导出失败/)).toBeNull()

    // 回到 ready 发起在飞导出，进入 holding 立即中止在飞请求。
    rerender(
      detailElement(
        {
          kind: 'ready',
          subject: childSubject(),
          detail: detailOf({ sessionId: 'kid-a', archived: false }),
        },
        { exportArchive },
      ),
    )
    fireEvent.click(screen.getByRole('button', { name: zhTranslate('detail.export') }))
    fireEvent.click(screen.getByRole('menuitem', { name: zhTranslate('detail.export.full') }))
    expect(capturedSignal?.aborted).toBe(false)
    const exportingButton = screen.getByRole('button', { name: zhTranslate('detail.export.exporting') })
    expect(exportingButton).toHaveFocus()
    expect(exportingButton).toHaveAttribute('aria-disabled', 'true')
    expect(exportingButton).not.toBeDisabled()

    rerender(
      detailElement(
        {
          kind: 'holding',
          subject: childSubject(),
          detail: detailOf({ sessionId: 'kid-a', archived: false }),
        },
        { exportArchive },
      ),
    )
    expect(capturedSignal?.aborted).toBe(true)
  })
})
