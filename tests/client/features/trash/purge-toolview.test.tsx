import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PurgeToolview } from '../../../../src/client/features/trash/purge-toolview.js'
import { PANEL_ID } from '../../../../src/client/lib/plugin.js'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import type { ClientContextLike } from '../../../../src/client/lib/context.js'

function bindLayout(selectPanel: (panelId: string | null) => void): void {
  const ctx = {
    get: (name: string) => (name === 'layout' ? { selectPanel } : undefined),
  } as unknown as ClientContextLike
  getDefaultClientScene().panelNav.bind(ctx)
}

function resultBlock(value: unknown): { phase: 'result'; block: Record<string, unknown> } {
  return {
    phase: 'result',
    block: {
      kind: 'tool-result',
      content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
      isError: false,
    },
  }
}

const MANUAL = {
  status: 'manual-required',
  selectionCode: 'K7M9-X2PF',
  groupCount: 2,
  expiresIn: 1800,
  deleted: false,
}

describe('dsd_purge 工具回执卡', () => {
  it('执行中读入参 ids 计数；准备态读 argsRaw 回退', () => {
    const { rerender } = render(
      <PurgeToolview
        phase="start"
        block={{ phase: 'start', args: { value: (key: string) => (key === 'ids' ? ['a', 'b'] : undefined) } }}
      />,
    )
    expect(screen.getByText('正在处理彻底删除 · 条目数：2')).toBeInTheDocument()
    rerender(
      <PurgeToolview phase="start" block={{ phase: 'start', argsRaw: JSON.stringify({ ids: ['a', 'b', 'c'] }) }} />,
    )
    expect(screen.getByText('正在处理彻底删除 · 条目数：3')).toBeInTheDocument()
    rerender(<PurgeToolview phase="preparing" block={{ phase: 'preparing' }} />)
    expect(screen.getByText('正在处理彻底删除…')).toBeInTheDocument()
  })

  it('人工核对态：表明未删除、展示原因与清单码，layout 就绪时点击直达并投递递增票号', () => {
    const selectPanel = vi.fn()
    bindLayout(selectPanel)
    const scene = getDefaultClientScene()
    render(<PurgeToolview {...resultBlock({ ...MANUAL, reason: 'scope-too-large' })} />)
    expect(screen.getByText('尚未删除任何会话')).toBeInTheDocument()
    expect(screen.getByText(/超出确认卡可完整展示的上限/)).toBeInTheDocument()
    expect(screen.getByText('共 2 组 · 30 分钟内有效')).toBeInTheDocument()
    expect(screen.getByText('K7M9-X2PF')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制清单码' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /在回收站核对/ }))
    expect(selectPanel).toHaveBeenCalledWith(PANEL_ID)
    expect(scene.pendingPurgeImport.get()).toEqual({ token: 1, code: 'K7M9-X2PF' })
    fireEvent.click(screen.getByRole('button', { name: /在回收站核对/ }))
    expect(scene.pendingPurgeImport.get()).toEqual({ token: 2, code: 'K7M9-X2PF' })
  })

  it('旧回执的 policy-never 原因仍按人工核对卡渲染，不落入未识别回执', () => {
    bindLayout(vi.fn())
    render(<PurgeToolview {...resultBlock({ ...MANUAL, reason: 'policy-never' })} />)
    expect(screen.getByText('尚未删除任何会话')).toBeInTheDocument()
    expect(screen.getByText(/当前 DSH 会话的审批策略为 never/)).toBeInTheDocument()
    expect(screen.getByText('K7M9-X2PF')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /在回收站核对/ })).toBeInTheDocument()
  })

  it('layout 缺席或抛错时隐藏直达按钮，保留复制清单码与手动导入提示', () => {
    const selectPanel = vi.fn(() => {
      throw new Error('layout.selectPanel: main panel is not registered')
    })
    bindLayout(selectPanel)
    const scene = getDefaultClientScene()
    render(<PurgeToolview {...resultBlock(MANUAL)} />)
    expect(screen.getByRole('button', { name: /在回收站核对/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /在回收站核对/ }))
    expect(scene.pendingPurgeImport.get()).toBeNull()
    expect(screen.queryByRole('button', { name: /在回收站核对/ })).toBeNull()
    expect(screen.getByText('可在回收站选择「导入清单」并输入清单码。')).toBeInTheDocument()

    act(() => {
      scene.panelNav.bind({ get: () => undefined } as unknown as ClientContextLike)
    })
    expect(screen.queryByRole('button', { name: /在回收站核对/ })).toBeNull()
    expect(screen.getByText('可在回收站选择「导入清单」并输入清单码。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制清单码' })).toBeInTheDocument()
  })

  it('逐条结果：汇总成功组数 / 会话数 / 释放字节 / 附件摘要，高亮部分失败并可展开明细', () => {
    render(
      <PurgeToolview
        {...resultBlock([
          {
            id: 'a',
            action: 'purge',
            ok: true,
            value: {
              removed: 2,
              freedBytes: 2048,
              attachments: { removed: 1, failed: 0, freedBytes: 512, skipped: false },
            },
          },
          {
            id: 'b',
            action: 'purge',
            ok: false,
            error: { code: 'sessiondelete/not-found', reason: 'selection-changed' },
          },
        ])}
      />,
    )
    expect(screen.getByText('部分组已彻底删除，其余未完成')).toBeInTheDocument()
    expect(screen.getByText('删除组数：1 · 删除会话：2 · 释放：2.0KB')).toBeInTheDocument()
    expect(screen.getByText('独占附件：已清理 1（512B），失败 0')).toBeInTheDocument()
    expect(screen.getByText('未完成组数：1')).toBeInTheDocument()
    expect(screen.getByText(/未完成的组可能已删除部分成员/)).toBeInTheDocument()
    expect(screen.queryByText('尚未删除任何会话')).toBeNull()
    expect(screen.getAllByText(/清单已失效或范围已变/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/sessiondelete\/not-found/).length).toBeGreaterThan(0)
    expect(screen.getByText('逐条明细')).toBeInTheDocument()
    expect(screen.getByText(/a · 删除会话：2 · 释放：2.0KB/)).toBeInTheDocument()
  })

  it('逐条失败只带文案码、缺参数时退回机器码，不把 {cause} 占位符原文摆给用户', () => {
    render(
      <PurgeToolview
        {...resultBlock([
          {
            id: 'a',
            action: 'purge',
            ok: false,
            error: { code: 'sessiondelete/io', reason: 'operation-failed' },
          },
          {
            id: 'b',
            action: 'purge',
            ok: false,
            error: { code: 'sessiondelete/io', reason: '旧版自定义原因' },
          },
        ])}
      />,
    )
    expect(screen.getByText('旧版自定义原因')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('{cause}')
    // 列表与明细各出现一次机器码，都没有「操作失败：{cause}」半截句
    expect(screen.getAllByText('sessiondelete/io').length).toBeGreaterThanOrEqual(1)
  })

  it('普通失败标题用本地化通用句，原始拒绝句收进可展开详情而不当标题', () => {
    render(
      <PurgeToolview
        phase="result"
        block={{
          kind: 'tool-result',
          isError: true,
          content: [{ type: 'text', text: 'Error: 本次彻底删除已被拒绝' }],
        }}
      />,
    )
    expect(screen.getByText('彻底删除未完成，请在回收站界面核对结果。')).toBeInTheDocument()
    const raw = screen.getByText('本次彻底删除已被拒绝')
    expect(raw.closest('details')).not.toBeNull()
    expect(raw.closest('details')).not.toHaveAttribute('open')
  })

  it('宿主取消不中断已起 body：只有 ABORTED_BEFORE_DISPATCH / TOOL_NOT_STARTED 说未开始，其余中止都说结果未知', () => {
    const { rerender } = render(
      <PurgeToolview
        phase="result"
        block={{
          kind: 'tool-result',
          isError: true,
          error: { name: 'AbortError', code: 'ABORTED' },
          content: [{ type: 'text', text: 'Error: tool call aborted' }],
        }}
      />,
    )
    // 这是宿主 toolAbortedResult 的真实载荷：body 可能已跑完删除，不能谎称没执行。
    expect(screen.getByText('操作已中止，无法确认是否已删除，请在回收站核对。')).toBeInTheDocument()
    expect(screen.queryByText('已取消，彻底删除未开始执行。')).toBeNull()

    for (const block of [
      {
        kind: 'tool-result',
        isError: true,
        error: { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' },
        content: [{ type: 'text', text: 'Error: tool call aborted before dispatch' }],
      },
      {
        kind: 'tool-result',
        isError: true,
        error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
        content: [
          { type: 'text', text: 'The tool call was interrupted before the Harness recorded it as started. Retry it.' },
        ],
      },
    ]) {
      rerender(<PurgeToolview phase="result" block={block} />)
      expect(screen.getByText('已取消，彻底删除未开始执行。')).toBeInTheDocument()
    }

    for (const block of [
      { kind: 'tool-result', isError: true, error: { name: 'Interrupted', code: 'interrupted' }, content: [] },
      {
        kind: 'tool-result',
        isError: true,
        error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' },
        content: [
          {
            type: 'text',
            text: 'The tool call was interrupted after it was recorded, but no result was durably recorded. Its outcome is unknown. Do not retry blindly.',
          },
        ],
      },
    ]) {
      rerender(<PurgeToolview phase="result" block={block} />)
      expect(screen.getByText('操作已中止，无法确认是否已删除，请在回收站核对。')).toBeInTheDocument()
      expect(screen.queryByText(/Do not retry blindly/)).toBeNull()
    }
  })

  it('整批行全部 ok:false 时不谎称「尚未删除任何会话」', () => {
    render(
      <PurgeToolview
        {...resultBlock([
          { id: 'a', action: 'purge', ok: false, error: { code: 'sessiondelete/io', reason: 'operation-failed' } },
        ])}
      />,
    )
    expect(screen.getByText('彻底删除未完成，请在回收站界面核对结果。')).toBeInTheDocument()
    expect(screen.getByText('未完成组数：1')).toBeInTheDocument()
    expect(screen.queryByText('尚未删除任何会话')).toBeNull()
    expect(document.body.textContent).not.toContain('{cause}')
  })

  it('未知或旧版回执回退为紧凑文本，不白屏', () => {
    const { rerender } = render(<PurgeToolview {...resultBlock({ legacy: true })} />)
    expect(screen.getByText('未识别的工具回执，以下为原始内容。')).toBeInTheDocument()
    expect(screen.getByText('{"legacy":true}')).toBeInTheDocument()
    rerender(
      <PurgeToolview
        phase="result"
        block={{ kind: 'tool-result', content: [{ type: 'text', text: 'not json at all' }], isError: false }}
      />,
    )
    expect(screen.getByText('not json at all')).toBeInTheDocument()
  })
})
