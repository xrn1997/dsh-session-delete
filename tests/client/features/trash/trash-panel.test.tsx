// jsdom 不计算布局。按场景模拟 ResizeObserver，覆盖宽档、窄档与两者切换。
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import { UndoToast } from '../../../../src/client/features/write/undo-toast.js'
import { invalidateTrash } from '../../../../src/client/state/trash-store.js'
import type { ApplyOutcome, TrashRowWire, ReleasePreviewWire } from '../../../../src/shared/wire.js'
import type { ApplyAction } from '../../../../src/shared/routes.js'
import type { ArchiveDetailLike, RemoteOutcome, TrashDetailLike } from '../../../../src/client/api/remote.js'
import type { ArchiveListWire } from '../../../../src/shared/wire.js'
import type { ArchiveRowWire } from '../../../../src/shared/wire.js'
import { installWidthObserver, type WidthObserver } from '../../support/observe-width.js'
import { listOk, createFakeRemote, remoteFail, remoteOk, type FakeRemote } from '../../support/fake-remote.js'
import { failed, ok, outcomes, restoreOutcomes, trashRow } from '../../support/outcomes.js'
import { must, pick } from '../../../support/fixture.js'

import { trashRow as listRow, orphanReport } from '../../support/fixtures.js'

const rows = [listRow({ sizeBytes: 224 * 1024, groupBytes: 224 * 1024, title: '/code-review' })]

const detailFixture: TrashDetailLike = {
  entryId: 'a',
  cwd: 'C:/develop/p',
  createdAt: 1,
  lastActivity: 2,
  logTitle: '日志里的标题',
  models: ['m-1'],
  turnCount: 1,
  userMessageCount: 1,
  assistantMessageCount: 1,
  toolCallCount: 3,
  injectedCount: 7,
  blocks: [
    { kind: 'user', id: '0', time: 1, text: '先看改动', truncated: false, attachments: [] },
    { kind: 'assistant', id: '1', time: 2, text: '改动分四层', truncated: false, attachments: [] },
  ],
  olderCursor: null,
}

/** 逐条 `apply` 回执：面板的恢复走单条读法（N=1 的 `null` 是协议错）⇒ 成功支要让 support 给真行，
 *  其余动作按动作的中性默认值；`fail` 里点名的 id 换成那一句失败原文。 */
function outcomesOf(
  action: ApplyAction,
  ids: readonly string[],
  fail: Readonly<Record<string, string>> = {},
): ApplyOutcome[] {
  const receipts = action === 'restore' ? restoreOutcomes(ids) : outcomes(action, ids)
  return receipts.map((outcome) => {
    const message = fail[outcome.id]
    return message === undefined ? outcome : failed(action, outcome.id, message)
  })
}

function makeDeps(over: Partial<FakeRemote> = {}): FakeRemote {
  return createFakeRemote({
    list: vi.fn(async () => listOk(rows)),
    applyOutcomes: vi.fn(async (action: ApplyAction, ids: readonly string[]) => remoteOk(outcomesOf(action, ids))),
    emptyTrash: vi.fn(async () => remoteOk({ removed: 1, freedBytes: 1 })),
    detail: vi.fn(async () => remoteOk(detailFixture)),
    ...over,
  })
}

/** 一段可以手动决定何时落地的 promise（测「保持旧详情」用）。 */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((inResolve) => {
    resolve = inResolve
  })
  return { promise, resolve }
}

function renderWide(deps: FakeRemote) {
  const observer: WidthObserver = installWidthObserver()
  const view = render(<TrashPanel deps={deps} />)
  act(() => {
    observer.pump(1100)
  })
  return { ...view, observer }
}

/** 窄档：RO 交回 400 ⇒ 点行下钻。 */
function renderNarrow(deps: FakeRemote) {
  const observer: WidthObserver = installWidthObserver()
  const view = render(<TrashPanel deps={deps} />)
  act(() => {
    observer.pump(400)
  })
  return { ...view, observer }
}

describe('回收站面板', () => {
  it('空回收站显示空态且没有清空按钮', async () => {
    render(<TrashPanel deps={makeDeps({ list: vi.fn(async () => listOk([])) })} />)
    expect(await screen.findByText('回收站是空的')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '清空回收站…' })).not.toBeInTheDocument()
    // 空态是普通内容块，不是「空的 grid」：没有行时不挂 grid 与它的 aria。
    expect(screen.queryByRole('grid')).toBeNull()
  })

  it('宽档自动选中首行，恢复后等待新清单时不再请求旧详情', async () => {
    const refreshed = deferred<ReturnType<typeof listOk>>()
    const deps = makeDeps({ list: vi.fn().mockResolvedValueOnce(listOk(rows)).mockReturnValue(refreshed.promise) })
    renderWide(deps)
    const row = await screen.findByRole('row', { name: /code-review/ })
    expect(row).toHaveAttribute('aria-selected', 'true')
    await screen.findAllByText('先看改动')
    expect(within(row).getByRole('button', { name: /^彻底删除/ })).toBeEnabled()
    fireEvent.click(within(row).getByRole('button', { name: /^恢复/ }))
    await waitFor(() => expect(deps.list).toHaveBeenCalledTimes(2))
    expect(deps.applyOutcomes).toHaveBeenCalledWith('restore', ['a'])
    expect(deps.detail).toHaveBeenCalledTimes(1)
    refreshed.resolve(listOk([]))
    expect(await screen.findByText('回收站是空的')).toBeVisible()
  })

  it('恢复失败的原因写在那一行上，不弹全局错误', async () => {
    const deps = makeDeps({
      applyOutcomes: vi.fn(
        async (action: ApplyAction, ids: readonly string[]): Promise<RemoteOutcome<ApplyOutcome[]>> =>
          remoteOk(
            ids.map((id) => ({
              id,
              action,
              ok: false as const,
              error: { code: 'sessiondelete/project-missing', message: '原项目目录已不存在' },
            })),
          ),
      ),
    })
    renderWide(deps)
    const row = await screen.findByRole('row', { name: /code-review/ })
    fireEvent.click(within(row).getByRole('button', { name: /^恢复/ }))
    // 断言钉在那一行上：详情正文每个对话块也各带一条 `role="status"` 的复制反馈，
    // 页级查询会同时看见它们；而这条规则本来就是「失败只坏这一行」。
    expect(await within(row).findByRole('status')).toHaveTextContent(/原项目目录已不存在/)
  })
})

describe('回收站面板 · 两栏与下钻', () => {
  it('窄档：先只有清单（动作照样在行右侧），点行才下钻出详情；「← 返回清单」回得去且选中还在', async () => {
    const deps = makeDeps()
    const { container } = renderNarrow(deps)
    const row = await screen.findByRole('row', { name: /code-review/ })
    expect(within(row).getByRole('button', { name: /^恢复/ })).toBeInTheDocument()
    expect(container.querySelector('[data-dsh-session-delete="trash-detail"]')).not.toBeInTheDocument()

    fireEvent.click(row)
    expect(await screen.findByText('先看改动')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '← 返回清单' }))
    expect(screen.getByRole('row', { name: /code-review/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('button', { name: '← 返回清单' })).not.toBeInTheDocument()
    expect(deps.detail).toHaveBeenCalledTimes(1)
  })

  it('详情首屏：标题下只留项目/模型与「会话信息」入口，完整属性表与计量收在弹层里', async () => {
    renderWide(makeDeps())
    await screen.findByText('先看改动')
    expect(screen.getByText('C:/develop/p')).toBeInTheDocument()
    expect(screen.getByText('m-1')).toBeInTheDocument()
    // 七行属性与计量不在首屏正文；点入口才打开。
    expect(screen.queryByText('回收站目录')).not.toBeInTheDocument()
    expect(screen.queryByText('工具调用')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '会话信息' }))
    const dialog = await screen.findByRole('dialog', { name: '会话信息' })
    expect(within(dialog).getByText('回收站目录')).toBeInTheDocument()
    expect(within(dialog).getByText('工具调用')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '复制会话 id' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '复制回收站目录' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '复制项目' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '复制模型' })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }))
    expect(screen.queryByRole('dialog', { name: '会话信息' })).not.toBeInTheDocument()
  })

  it('项目与模型没有值 ⇒ 项目显式占位、两行都不挂复制钮，会话 id 仍可复制', async () => {
    const deps = makeDeps({
      detail: vi.fn(async () => remoteOk({ ...detailFixture, cwd: '', models: [] })),
    })
    renderWide(deps)
    await screen.findByText('先看改动')
    fireEvent.click(screen.getByRole('button', { name: '会话信息' }))
    const dialog = await screen.findByRole('dialog', { name: '会话信息' })
    expect(within(dialog).getByText('未记录项目')).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '复制项目' })).toBeNull()
    expect(within(dialog).queryByRole('button', { name: '复制模型' })).toBeNull()
    expect(within(dialog).getByRole('button', { name: '复制会话 id' })).toBeInTheDocument()
  })

  it('宽档首读完成后自动选中第一条（右栏不该空着）', async () => {
    const deps = makeDeps()
    renderWide(deps)
    expect(await screen.findByText('先看改动')).toBeInTheDocument()
    expect(screen.getByRole('row', { name: /code-review/ })).toHaveAttribute('aria-selected', 'true')
  })
})

describe('回收站面板 · 详情分页与折叠状态', () => {
  it('点「加载更早」补页：二次 /detail 带游标，早页 prepend 在尾页之前', async () => {
    const tail: TrashDetailLike = {
      ...detailFixture,
      blocks: [{ kind: 'user', id: '10', time: 1, text: '尾页正文', truncated: false, attachments: [] }],
      olderCursor: 10,
    }
    const older: TrashDetailLike = {
      ...detailFixture,
      blocks: [{ kind: 'user', id: '7', time: 1, text: '更早正文', truncated: false, attachments: [] }],
      olderCursor: null,
    }
    const deps = makeDeps({
      detail: vi.fn(async (_entryId: string, before?: number) => remoteOk(before === undefined ? tail : older)),
    })
    const { container } = renderWide(deps)

    expect(await screen.findByText('尾页正文')).toBeInTheDocument()
    // 分页只由读者点按钮发起：滚动不再代劳，jsdom 里也不必伪造 scrollTop。
    fireEvent.click(await screen.findByRole('button', { name: '加载更早' }))
    expect(await screen.findByText('更早正文')).toBeInTheDocument()
    expect(deps.detail).toHaveBeenLastCalledWith('a', 10, expect.anything())

    const messages = [...container.querySelectorAll('[data-dsh-session-delete="trash-detail"] [data-sd-msg]')].map(
      (node) => node.textContent,
    )
    expect(messages[0]).toContain('更早正文')
    expect(messages[1]).toContain('尾页正文')
  })
})

describe('回收站面板 · 键盘', () => {
  const two = [
    { ...pick(rows, 0), id: 'a', projectDir: '--p--', title: '第一条', deletedAt: 300 },
    { ...pick(rows, 0), id: 'b', projectDir: '--p--', title: '第二条', deletedAt: 100 },
  ]

  it('ArrowDown 第一次落到第一条、第二次走到下一条；Enter 在窄档进下钻', async () => {
    const deps = makeDeps({ list: vi.fn(async () => listOk(two)) })
    renderNarrow(deps)
    const first = await screen.findByRole('row', { name: /第一条/ })
    // 还没选中任何东西时，ArrowDown 的标准语义是"落到第一项"，不是跳过第一项
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(screen.getByRole('row', { name: /第一条/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(screen.getByRole('row', { name: /第二条/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(screen.getByRole('row', { name: /第二条/ }), { key: 'Enter' })
    expect(await screen.findByRole('button', { name: '← 返回清单' })).toBeInTheDocument()
    expect(screen.getByText('先看改动')).toBeInTheDocument()
  })

  it('窄档方向键只移选中、不读详情；Enter 下钻那一下才读', async () => {
    const deps = makeDeps({ list: vi.fn(async () => listOk(two)) })
    renderNarrow(deps)
    const first = await screen.findByRole('row', { name: /第一条/ })
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(screen.getByRole('row', { name: /第一条/ })).toHaveAttribute('aria-selected', 'true')
    // 方向键只移选中：这一步不碰 `/detail`（详情栏也还没进屏）。
    expect(deps.detail).not.toHaveBeenCalled()

    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(screen.getByRole('row', { name: /第二条/ })).toHaveAttribute('aria-selected', 'true')
    expect(deps.detail).not.toHaveBeenCalled()

    fireEvent.keyDown(screen.getByRole('row', { name: /第二条/ }), { key: 'Enter' })
    await waitFor(() => {
      expect(deps.detail).toHaveBeenCalledWith('b', undefined, expect.anything())
    })
    expect(await screen.findByRole('button', { name: '← 返回清单' })).toBeInTheDocument()
  })
})

describe('回收站面板 · 其余行为', () => {
  it('清单页脚给出移入时合计（不在页签下再摆摘要；也不是「可释放」或盘上实测）', async () => {
    render(<TrashPanel deps={makeDeps()} />)
    expect(await screen.findByText('移入时共 224KB')).toBeInTheDocument()
    expect(screen.queryByText('1 个会话 · 移入时合计 224KB')).not.toBeInTheDocument()
  })

  // 「刷新」图标 2026-10-16 按用户裁定删除（清单每次读都对账，它没有别人替代不了的活）；
  // 这里钉住"它确实没了"，免得哪天又被顺手加回来。

  it.each(['已显示', '还在读取'])('刷新时同一条目换代，关闭旧确认并拒绝旧正文（%s）', async (state) => {
    const old = listRow({ title: '旧会话名' })
    const fresh = { ...old, purgeRevision: 'b'.repeat(43), title: '新会话名' }
    const late = deferred<RemoteOutcome<TrashDetailLike>>()
    const changed: TrashDetailLike = {
      ...detailFixture,
      blocks: [{ kind: 'user', id: '1', time: 2, text: '新版本正文', truncated: false, attachments: [] }],
    }
    const deps = makeDeps({
      list: vi
        .fn()
        .mockResolvedValueOnce(listOk([old]))
        .mockResolvedValue(listOk([fresh])),
      detail: vi
        .fn()
        .mockReturnValueOnce(state === '已显示' ? Promise.resolve(remoteOk(detailFixture)) : late.promise)
        .mockResolvedValue(remoteOk(changed)),
    })
    renderWide(deps)
    const line = await screen.findByRole('row', { name: /旧会话名/ })
    if (state === '已显示') await screen.findAllByText('先看改动')
    else await waitFor(() => expect(deps.detail).toHaveBeenCalled())
    fireEvent.click(within(line).getByRole('button', { name: /^彻底删除/ }))
    expect(screen.getByRole('dialog')).toBeVisible()
    act(() => {
      invalidateTrash()
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await screen.findByRole('row', { name: /新会话名/ })
    await screen.findAllByText('新版本正文')
    await act(async () => {
      late.resolve(remoteOk(detailFixture))
      await late.promise
    })
    expect(screen.queryByText('先看改动')).toBeNull()
    expect(screen.getAllByText('新版本正文').length).toBeGreaterThan(0)
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('确认框的释放量三态：先「正在测量…」，再落实测值', async () => {
    const gate = deferred<RemoteOutcome<ReleasePreviewWire>>()
    const deps = makeDeps({
      list: vi.fn(async () => listOk([{ ...pick(rows, 0), subagentCount: 2, strandedSubagents: 3 }])),
      releasePreview: vi.fn(() => gate.promise),
    })
    renderWide(deps)
    const row = await screen.findByRole('row', { name: /code-review/ })
    fireEvent.click(within(row).getByRole('button', { name: /^彻底删除/ }))
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('含 2 个子会话')
    expect(dialog).toHaveTextContent('盘上还剩 3 个子会话')
    expect(within(dialog).getByText(/正在测量/)).toBeInTheDocument()
    gate.resolve({
      ok: true,
      value: { groups: [{ id: pick(rows, 0).id, bytes: 2048, purgeRevision: pick(rows, 0).purgeRevision }] },
    })
    expect(await within(dialog).findByText(/2\.0KB/)).toBeInTheDocument()
  })

  it('清单本身读不到时把原文摆在面板上，不是空态', async () => {
    const deps = makeDeps({
      list: vi.fn(async () => remoteFail({ code: 'sessiondelete/io', message: '回收站清单损坏' })),
    })
    render(<TrashPanel deps={deps} />)
    expect(await screen.findByText(/回收站清单损坏/)).toBeInTheDocument()
    expect(screen.queryByText('回收站是空的')).not.toBeInTheDocument()
  })

  // 改版前 `entries === null` 那一拍什么都不画：读得慢就是一块没有解释的空。
  it('首读未回时不是空态（不拿「回收站是空的」骗人）', async () => {
    let release: (value: ReturnType<typeof listOk>) => void = () => {}
    const deps = makeDeps({
      list: vi.fn(
        () =>
          new Promise<ReturnType<typeof listOk>>((resolve) => {
            release = resolve
          }),
      ),
    })
    render(<TrashPanel deps={deps} />)
    expect(screen.queryByText('回收站是空的')).not.toBeInTheDocument()
    expect(screen.getByText('正在读回收站…')).toBeInTheDocument()
    // 加载中也还没有行：容器不挂 grid。
    expect(screen.queryByRole('grid')).toBeNull()
    // 挂载读排到生命周期微任务：先等它真的发出，再结算这份悬挂的响应。
    await act(async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve()
    })
    release(listOk(rows))
    expect(await screen.findByRole('grid')).toBeInTheDocument()
    expect(await screen.findByText('/code-review')).toBeInTheDocument()
  })
})

describe('回收站面板 · 分组卡片（2026-10-01 视觉改版的结构，两栏之后一条没让）', () => {
  const twoProjects: TrashRowWire[] = [
    {
      ...pick(rows, 0),
      id: 'a',
      projectDir: '--D-develop-GitHub-dsh-novel--',
      title: '书源解析回归',
      deletedAt: 100,
      projectRank: 0,
    },
    {
      ...pick(rows, 0),
      id: 'b',
      projectDir: '--D-develop-GitHub-dsh-novel--',
      title: '合并冲突',
      deletedAt: 300,
      projectRank: 0,
    },
    { ...pick(rows, 0), id: 'c', projectDir: '--C-Users-xrn--', title: '兼容排查', deletedAt: 200, projectRank: 1 },
  ]

  const groupsOf = (container: HTMLElement) =>
    Array.from(container.querySelectorAll<HTMLElement>('[data-dsh-session-delete="trash-group"]'))

  it('组按宿主工作区顺序（projectRank），不按最新一条；组内按删除时间倒序', async () => {
    // C 组最新一条只有 200、D 组有 300：按旧规则 D 在前；给 C rank 0 之后，组序必须跟工作区位置。
    const ranked = twoProjects.map((entry) =>
      entry.projectDir === '--C-Users-xrn--' ? { ...entry, projectRank: 0 } : { ...entry, projectRank: 1 },
    )
    const { container } = render(<TrashPanel deps={makeDeps({ list: vi.fn(async () => listOk(ranked)) })} />)
    await screen.findByText('书源解析回归')
    const groups = groupsOf(container)
    expect(within(pick(groups, 0)).getByText('兼容排查')).toBeInTheDocument()
    expect(pick(groups, 1).textContent).toMatch(/合并冲突[\s\S]*书源解析回归/)
  })

  // 宿主客户端把 `origin:"subagent"` 的行整排藏掉（连「未分组」那一桶也过同一个过滤器）⇒ 删了父会话之后
  // 还剩多少孩子，用户从界面上**一个字都看不见**。这一栏就是把那个数说出来；没有计数时（宿主服务没挂、
  // 或这一条确实没孩子）半句都不许出现——不许拿「含 0 个」冒充「不知道」。

  // 两个数不能互相冒充：`subagentCount` 是**跟着父一起进回收站**的孩子，
  // `strandedSubagents` 是**还留在盘上没被带走**的（级联落地之前删掉的那些存量）。
  // 后者说"含"就成了假话——用户会以为回收站里有它们、恢复能捞回来。

  // 盘上还剩的孩子也会被彻底删除/清空连带带走（清册作用域的 `purge`），所以"共多少"与确认框那句
  // 「我即将失去多少」都读 Node 半算好的 `groupBytes`（唯一算式在 `api/trash-rows.ts` 的 `toWire`），
  // 同一屏不许两套口径。

  // 整页只有一块实心红（2026-10-01 立的层级，两栏改版一步没让）。
})

describe('回收站面板 · 折叠 / 收起 / 拖栏（2026-10-15 视图三件）', () => {
  const twoProjects = [
    { ...pick(rows, 0), id: 'a', projectDir: '--P-one--', title: '甲组第一条', deletedAt: 300 },
    { ...pick(rows, 0), id: 'b', projectDir: '--P-one--', title: '甲组第二条', deletedAt: 200 },
    { ...pick(rows, 0), id: 'c', projectDir: '--P-two--', title: '乙组第一条', deletedAt: 100 },
  ]
  const depsOf = (): FakeRemote => makeDeps({ list: vi.fn(async () => listOk(twoProjects)) })
  const heads = (container: HTMLElement) =>
    [...container.querySelectorAll('[data-dsh-session-delete="trash-group-head"]')] as HTMLElement[]
  const visibleRows = (container: HTMLElement) =>
    [...container.querySelectorAll('[data-dsh-session-delete="trash-row"]')].map((el) =>
      el.getAttribute('data-entry-id'),
    )

  it('组头是带 aria-expanded 的按钮：折叠那一组后条目**不进 DOM**，别组照在', async () => {
    const { container } = renderNarrow(depsOf())
    await screen.findByText('甲组第一条')
    expect(heads(container)).toHaveLength(2)
    expect(pick(heads(container), 0).getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(pick(heads(container), 0))
    expect(screen.queryByText('甲组第一条')).not.toBeInTheDocument()
    expect(screen.queryByText('甲组第二条')).not.toBeInTheDocument()
    expect(screen.getByText('乙组第一条')).toBeInTheDocument()
    expect(pick(heads(container), 0).getAttribute('aria-expanded')).toBe('false')
    // 组头本身不能被一起收掉——收掉就没有再点开的地方了
    expect(heads(container)).toHaveLength(2)
  })

  // 开合指示学宿主工作区行：默认官方文件夹图标（开/闭随状态），悬停换成实心三角并旋转（条件住 layout-*.css）。

  // 排序菜单（检索框下方）：按项目 / 时间倒序 / 时间正序。平铺时没有组头、折叠钮退场；
  // 行序必须真的跨项目按时间走，不能只是把组头藏掉。
  it('排序菜单：时间倒序 / 正序都不画组头、跨项目按删除时间走，折叠钮退场；切回分组恢复原序', async () => {
    const interleaved = [
      { ...pick(rows, 0), id: 'a', projectDir: '--P-one--', title: '甲组较早', deletedAt: 100 },
      { ...pick(rows, 0), id: 'b', projectDir: '--P-two--', title: '乙组最新', deletedAt: 300 },
      { ...pick(rows, 0), id: 'c', projectDir: '--P-one--', title: '甲组中间', deletedAt: 200 },
    ]
    const { container } = renderNarrow(makeDeps({ list: vi.fn(async () => listOk(interleaved)) }))
    await screen.findByText('甲组较早')
    const chooseSort = (current: string, next: string) => {
      fireEvent.click(screen.getByRole('button', { name: current }))
      fireEvent.click(screen.getByRole('menuitemradio', { name: next }))
    }

    expect(heads(container)).toHaveLength(2)
    expect(visibleRows(container)).toEqual(['c', 'a', 'b'])
    expect(screen.getByRole('button', { name: '全部折叠' })).toBeEnabled()

    chooseSort('按项目', '时间倒序')
    expect(heads(container)).toHaveLength(0)
    expect(visibleRows(container)).toEqual(['b', 'c', 'a'])
    expect(screen.queryByRole('button', { name: '全部折叠' })).toBeNull()
    // 清单仍是 grid（平铺组不包无名 rowgroup，但行本身没退场）。
    expect(screen.getByRole('grid', { name: '回收站清单' })).toBeInTheDocument()

    chooseSort('时间倒序', '时间正序')
    expect(heads(container)).toHaveLength(0)
    expect(visibleRows(container)).toEqual(['a', 'c', 'b'])
    expect(screen.queryByRole('button', { name: '全部折叠' })).toBeNull()

    chooseSort('时间正序', '按项目')
    expect(heads(container)).toHaveLength(2)
    expect(visibleRows(container)).toEqual(['c', 'a', 'b'])
    expect(screen.getByRole('button', { name: '全部折叠' })).toBeEnabled()
  })

  // 那一排住面板体顶端、不住清单列里：它原先在滚动容器内，长清单滚到底会把开关滚走。
})

describe('回收站面板 · 详情首屏控制面', () => {
  it('标题区的视图档位与提问目录开关随元信息一起显示，开合目录复用同一颗按钮', async () => {
    const { container, observer } = renderWide(
      makeDeps({
        detail: vi.fn(async () => remoteOk({ ...detailFixture, prompts: [{ id: '0', at: 1, preview: '先看改动' }] })),
      }),
    )
    await screen.findAllByText('/code-review')
    await screen.findByText('先看改动')
    const meta = must(
      container.querySelector<HTMLElement>('[data-dsh-session-delete="session-detail-meta"]'),
      '会话元信息行',
    )
    act(() => {
      observer.pump(1100)
    })
    const toggle = await screen.findByRole<HTMLButtonElement>('button', { name: /提问目录/ })
    const mode = await screen.findByRole<HTMLButtonElement>('button', { name: '工作步骤展示' })
    expect(meta.contains(toggle)).toBe(true)
    expect(meta.contains(mode)).toBe(true)
    await waitFor(() => {
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
    })

    fireEvent.click(mode)
    fireEvent.click(screen.getByRole('menuitemradio', { name: '详细' }))
    expect(mode).toHaveTextContent('详细')

    fireEvent.click(toggle)
    await waitFor(() => {
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
    })
    expect(screen.queryByRole('navigation', { name: '提问目录' })).toBeNull()
    // 复用原来的按钮，开合目录不丢失焦点。
    expect(meta.contains(toggle)).toBe(true)
    fireEvent.click(toggle)
    await waitFor(() => {
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
    })
  })

  it('保持期：标题下的元信息行与控制面不断供', async () => {
    const gate = deferred<RemoteOutcome<TrashDetailLike>>()
    const deps = makeDeps({
      list: vi.fn(async () =>
        listOk([
          { ...pick(rows, 0), id: 'a', sessionId: 'session-a', title: '会话甲' },
          { ...pick(rows, 0), id: 'b', sessionId: 'session-b', title: '会话乙' },
        ]),
      ),
      detail: vi.fn((entryId: string) =>
        entryId === 'a' ? Promise.resolve(remoteOk({ ...detailFixture, entryId: 'a' })) : gate.promise,
      ),
    })
    renderWide(deps)
    await screen.findByRole('row', { name: /会话甲/ })
    fireEvent.click(await screen.findByRole('row', { name: /会话乙/ }))
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-session-delete="session-detail-hold-body"]')).not.toBeNull()
    })
    expect(document.querySelector('[data-dsh-session-delete="session-detail-meta"]')).not.toBeNull()
    expect(screen.getByRole('button', { name: '会话信息' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '工作步骤展示' })).toBeInTheDocument()
    await act(async () => {
      gate.resolve(remoteOk({ ...detailFixture, entryId: 'b' }))
      await Promise.resolve()
    })
  })

  it('提问编号按索引定号：索引外的附件-only 块不编号，不撞已索引的号', async () => {
    const numberedDetail: TrashDetailLike = {
      ...detailFixture,
      prompts: [
        { id: 'u1', at: 1, preview: '第一句' },
        { id: 'u3', at: 3, preview: '第三句' },
      ],
      blocks: [
        { kind: 'user', id: 'u1', time: 1, text: '第一句', truncated: false, attachments: [] },
        { kind: 'user', id: 'u2', time: 2, text: '', truncated: false, attachments: [] },
        { kind: 'user', id: 'u3', time: 3, text: '第三句', truncated: false, attachments: [] },
      ],
    }
    renderWide(makeDeps({ detail: vi.fn(async () => remoteOk(numberedDetail)) }))
    await screen.findAllByText('第一句')
    expect(screen.getAllByText('01')).toHaveLength(1)
    expect(screen.getAllByText('02')).toHaveLength(1)
  })
})

describe('回收站面板 · 多选与批量动作（2026-10-15 删；2026-10-17 补恢复）', () => {
  const three = [
    listRow({ id: 'a', projectDir: '--P-one--', title: '第一条', deletedAt: 300 }),
    listRow({ id: 'b', projectDir: '--P-one--', title: '第二条', deletedAt: 200 }),
    listRow({ id: 'c', projectDir: '--P-one--', title: '第三条', deletedAt: 100 }),
  ]
  const depsOf = (over: { list?: FakeRemote['list']; applyOutcomes?: FakeRemote['applyOutcomes'] } = {}): FakeRemote =>
    makeDeps({
      list: over.list ?? vi.fn(async () => listOk(three)),
      applyOutcomes:
        over.applyOutcomes ??
        vi.fn(async (action: ApplyAction, ids: readonly string[]) => remoteOk(outcomesOf(action, ids))),
    })

  const boxes = (container: HTMLElement) => [
    ...container.querySelectorAll<HTMLInputElement>('[data-dsh-session-delete="trash-row"] input[type="checkbox"]'),
  ]
  const rowOf = (container: HTMLElement, id: string) =>
    container.querySelector(`[data-dsh-session-delete="trash-row"][data-entry-id="${id}"]`) as HTMLElement
  const footerButton = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })

  it('目录无法核实时保留恢复，只阻止涉及该组的永久删除和清空', async () => {
    const rows = three.map((row) => (row.id === 'a' ? { ...row, purgeRevision: null } : row))
    renderNarrow(depsOf({ list: vi.fn().mockResolvedValue(listOk(rows)) }))
    const first = within(await screen.findByRole('row', { name: /第一条/ }))
    expect(first.getByText(/无法核实/)).toBeVisible()
    expect(first.getByRole('button', { name: /^彻底删除/ })).toBeDisabled()
    expect(first.getByRole('button', { name: '恢复' })).toBeEnabled()
    expect(footerButton('清空回收站…')).toBeDisabled()
    fireEvent.click(footerButton('多选'))
    fireEvent.click(screen.getByRole('checkbox', { name: /第二条/ }))
    expect(footerButton('彻底删除 1 条')).toBeEnabled()
    fireEvent.click(screen.getByRole('checkbox', { name: /第一条/ }))
    expect(footerButton('彻底删除 2 条')).toBeDisabled()
    expect(footerButton('恢复 2 条')).toBeEnabled()
  })

  it('同名同大小的条目换代，撤回批量确认并仅取消这一组的勾选', async () => {
    const next = three.map((row) => (row.id === 'a' ? { ...row, purgeRevision: 'Z'.repeat(43) } : row))
    const deps = depsOf({ list: vi.fn().mockResolvedValueOnce(listOk(three)).mockResolvedValue(listOk(next)) })
    renderNarrow(deps)
    fireEvent.click(await screen.findByRole('button', { name: '多选' }))
    const box = (name: RegExp) => screen.getByRole('checkbox', { name })
    fireEvent.click(box(/第一条/))
    fireEvent.click(box(/第二条/))
    fireEvent.click(footerButton('彻底删除 2 条'))
    expect(await screen.findByRole('dialog')).toBeVisible()
    act(() => invalidateTrash())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(box(/第一条/)).not.toBeChecked()
    expect(box(/第二条/)).toBeChecked()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('点行 = 切换勾选；再点回退；详情那条不动', async () => {
    const { container } = renderWide(depsOf())
    await screen.findAllByText('第一条')
    // 基线要在详情落稳之后取：宽档自动选中首行的详情读是在飞的，清单那道屏障不判它。
    // 不等一下落点，`before` 抓到的是加载态占位，而落地那一帧会被后面那次点击的 act 冲进来
    // ⇒ 快照比较跨了一次异步边界，快机器绿、慢机器红（2026-12-06 CI windows 腿实测假红）。
    await screen.findByText('先看改动')
    const detail = () =>
      (container.querySelector('[data-dsh-session-delete="trash-detail"]') as HTMLElement).textContent
    const before = detail()
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(rowOf(container, 'b'))
    expect(boxes(container).map((box) => box.checked)).toEqual([false, true, false])
    expect(screen.getByText('已选 1 / 3')).toBeInTheDocument()
    fireEvent.click(rowOf(container, 'b'))
    expect(screen.getByText('已选 0 / 3')).toBeInTheDocument()
    expect(detail()).toBe(before)
  })

  it('多选态行内「预览」只换右栏详情，不改勾选', async () => {
    const detail = vi.fn(
      async (entryId: string): Promise<RemoteOutcome<TrashDetailLike>> =>
        remoteOk(
          entryId === 'b'
            ? {
                ...detailFixture,
                entryId: 'b',
                blocks: [{ kind: 'user', id: '0', time: 1, text: '第二条的正文', truncated: false, attachments: [] }],
              }
            : detailFixture,
        ),
    )
    const { container } = renderWide(makeDeps({ list: vi.fn(async () => listOk(three)), detail }))
    await screen.findByText('先看改动')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(within(rowOf(container, 'a')).getByRole('checkbox'))
    const rowB = rowOf(container, 'b')
    fireEvent.click(within(rowB).getByRole('button', { name: /^预览/ }))
    expect(await screen.findByText('第二条的正文')).toBeInTheDocument()
    expect(boxes(container).map((box) => box.checked)).toEqual([true, false, false])
    expect(screen.getByText('已选 1 / 3')).toBeInTheDocument()
  })

  it('窄档多选预览遇到清单读失败时让位给清单状态卡', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce(listOk(three))
      .mockResolvedValueOnce(remoteFail({ code: 'sessiondelete/io', message: '清单损坏' }))
    const { container } = renderNarrow(depsOf({ list }))
    await screen.findByText('第一条')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(within(rowOf(container, 'b')).getByRole('button', { name: /^预览/ }))
    expect(await screen.findByText('先看改动')).toBeInTheDocument()
    act(() => {
      invalidateTrash()
    })
    expect(await screen.findByText('清单损坏')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
    expect(container.querySelector('[data-dsh-session-delete="trash-detail"]')).toBeNull()
  })

  it('窄档多选态：行内「预览」进详情，返回清单后勾选保持', async () => {
    const deps = depsOf()
    const { container } = renderNarrow(deps)
    await screen.findByText('第一条')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(rowOf(container, 'c'))
    expect(boxes(container).map((box) => box.checked)).toEqual([false, false, true])
    fireEvent.click(within(rowOf(container, 'b')).getByRole('button', { name: /^预览/ }))
    expect(await screen.findByText('先看改动')).toBeInTheDocument()
    expect(deps.detail).toHaveBeenCalledWith('b', undefined, expect.anything())
    expect(container.querySelector('[data-dsh-session-delete="trash-detail"]')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '← 返回清单' }))
    expect(screen.getByRole('row', { name: /第二条/ })).toBeInTheDocument()
    expect(boxes(container).map((box) => box.checked)).toEqual([false, false, true])
    expect(screen.getByText('已选 1 / 3')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '退出多选' })).toBeInTheDocument()
  })

  it('窄档多选预览：Esc 先回清单，再按才退出多选', async () => {
    const { container } = renderNarrow(depsOf())
    await screen.findByText('第一条')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(rowOf(container, 'b'))
    fireEvent.click(within(rowOf(container, 'b')).getByRole('button', { name: /^预览/ }))
    expect(await screen.findByText('先看改动')).toBeInTheDocument()
    expect(fireEvent.keyDown(document, { key: 'Escape' })).toBe(false)
    expect(await screen.findByRole('row', { name: /第一条/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '退出多选' })).toBeInTheDocument()
    expect(boxes(container).map((box) => box.checked)).toEqual([false, true, false])
    expect(fireEvent.keyDown(document, { key: 'Escape' })).toBe(false)
    expect(screen.queryByRole('button', { name: '退出多选' })).toBeNull()
  })

  // `Checkbox` 里那句 stopPropagation 的钉子：不拦住冒泡，点框这一下会被行再处理一次 ⇒ 看着像点不动。

  it('页脚那颗换成「彻底删除 N 条」：**一次** apply 带走整批（顺序仍是清单从上往下），并重读一次', async () => {
    const applyOutcomes = vi.fn(async (action: ApplyAction, ids: readonly string[]) =>
      remoteOk(outcomesOf(action, ids)),
    )
    const list = vi.fn(async () => listOk(three))
    const { container } = renderNarrow(depsOf({ applyOutcomes, list }))
    await screen.findByText('第一条')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(rowOf(container, 'b'))
    fireEvent.click(rowOf(container, 'a'))
    expect(footerButton('彻底删除 2 条').disabled).toBe(false)
    fireEvent.click(footerButton('彻底删除 2 条'))
    expect(await screen.findByText('彻底删除 2 个会话？')).toBeInTheDocument()
    const confirmation = within(screen.getByRole('dialog'))
    expect(confirmation.getByText('第一条')).toBeInTheDocument()
    expect(confirmation.getByText('第二条')).toBeInTheDocument()
    expect(confirmation.queryByText('第三条')).not.toBeInTheDocument()
    expect(screen.getByText(/没有任何副本可以恢复/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '彻底删除' }))
    await waitFor(() => expect(applyOutcomes).toHaveBeenCalledTimes(1))
    // 顺序按清单从上往下，不按点击顺序；**不是**每条一次请求（那是"恢复很慢"的那个形状）
    expect(applyOutcomes).toHaveBeenCalledWith('purge', ['a', 'b'], {
      purgeRevisions: three.slice(0, 2).map((row) => row.purgeRevision),
    })
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
  })

  // 跨项目多选是**扁平 entries 序**与**屏幕分组序**唯一会分叉的地方：组间按各组最新一条排，
  // 组内按删除时间排；顺序若取扁平序，批量动作的"清单从上往下"就是假话。

  it('部分失败：删掉的走、没删掉的把原文留在它自己那一行，多选态不退', async () => {
    const applyOutcomes = vi.fn(async (_action: string, ids: readonly string[]) =>
      remoteOk(outcomesOf('purge', ids, { b: '该会话正被占用' })),
    )
    const list = vi
      .fn()
      .mockResolvedValueOnce(listOk(three))
      .mockResolvedValue(listOk(three.slice(1)))
    const { container } = renderNarrow(depsOf({ applyOutcomes, list }))
    await screen.findByText('第一条')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(rowOf(container, 'a'))
    fireEvent.click(rowOf(container, 'b'))
    fireEvent.click(footerButton('彻底删除 2 条'))
    fireEvent.click(await screen.findByRole('button', { name: '彻底删除' }))
    expect(await screen.findByText('该会话正被占用')).toBeInTheDocument()
    expect(rowOf(container, 'b').textContent).toContain('该会话正被占用')
    expect(screen.getByRole('button', { name: '退出多选' })).toBeInTheDocument()
  })

  it('多选态「全选」只勾当前可见行：折叠组里的行不被带上，再点一次取消这些可见行，并支持清理不可见勾选', async () => {
    const grouped = [
      { ...pick(rows, 0), id: 'a', projectDir: '--P-one--', title: '甲组第一条', deletedAt: 300 },
      { ...pick(rows, 0), id: 'b', projectDir: '--P-one--', title: '甲组第二条', deletedAt: 200 },
      { ...pick(rows, 0), id: 'c', projectDir: '--P-two--', title: '乙组第一条', deletedAt: 100 },
    ]
    const { container } = renderWide(makeDeps({ list: vi.fn(async () => listOk(grouped)) }))
    await screen.findAllByText('甲组第一条')
    const heads = () => [...container.querySelectorAll<HTMLElement>('[data-dsh-session-delete="trash-group-head"]')]
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    // 折掉甲组（两条）：可见的只剩乙组那一条。
    fireEvent.click(must(heads()[0], '甲组组头'))
    fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
    expect(screen.getByText('已选 1 / 1')).toBeInTheDocument()
    fireEvent.click(must(heads()[0], '甲组组头'))
    expect(boxes(container).map((box) => box.checked)).toEqual([false, false, true])
    // 再点全选：把当前三条可见行都带上；再折掉甲组会出现「其中 2 条不在当前视图」清理按钮。
    fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
    expect(screen.getByText('已选 3 / 3')).toBeInTheDocument()
    fireEvent.click(must(heads()[0], '甲组组头'))
    expect(screen.getByText('已选 3 条')).toBeInTheDocument()
    expect(footerButton('恢复 3 条')).toBeEnabled()
    fireEvent.click(footerButton('取消勾选隐藏的 2 条'))
    expect(screen.getByText('已选 1 / 1')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: '取消全选' }))
    expect(screen.getByText('已选 0 / 1')).toBeInTheDocument()
  })

  it('多选快捷键：X 进入多选并勾当前行、Shift+ArrowDown 扩选、Esc 退出', async () => {
    const { container } = renderNarrow(depsOf())
    await screen.findAllByText('第一条')
    const rowA = rowOf(container, 'a')
    rowA.focus()
    fireEvent.keyDown(rowA, { key: 'x' })
    expect(screen.getByText('已选 1 / 3')).toBeInTheDocument()

    fireEvent.keyDown(rowOf(container, 'a'), { key: 'ArrowDown', shiftKey: true })
    expect(boxes(container).map((box) => box.checked)).toEqual([true, true, false])
    expect(rowOf(container, 'b')).toHaveFocus()

    fireEvent.keyDown(rowOf(container, 'b'), { key: 'Escape' })
    expect(screen.queryByRole('button', { name: '退出多选' })).toBeNull()
  })

  it('多选时从焦点所在行扩选，不从右侧详情所在行起步', async () => {
    const { container } = renderWide(depsOf())
    await screen.findAllByText('第一条')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    const second = pick(boxes(container), 1)
    second.focus()
    fireEvent.click(second)
    fireEvent.keyDown(second, { key: 'ArrowDown', shiftKey: true })
    expect(boxes(container).map((box) => box.checked)).toEqual([false, true, true])
    expect(rowOf(container, 'c')).toHaveFocus()
  })

  it('焦点在提问目录抽屉里时，Esc 只关抽屉，保留勾选', async () => {
    const { container } = renderWide(
      makeDeps({
        detail: vi.fn(async () => remoteOk({ ...detailFixture, prompts: [{ id: '0', at: 1, preview: '先看改动' }] })),
      }),
    )
    const toggle = await screen.findByRole('button', { name: /提问目录/ })
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(rowOf(container, 'a'))
    fireEvent.click(toggle)
    const drawer = await screen.findByRole('navigation', { name: '提问目录' })
    fireEvent.keyDown(within(drawer).getByRole('button', { name: /先看改动/ }), { key: 'Escape' })
    expect(drawer).not.toBeInTheDocument()
    expect(footerButton('恢复 1 条')).toBeEnabled()
  })

  it('多选快捷键：Ctrl+A 全选可见、Ctrl+Enter 走恢复、Delete 走彻底删除；面板外的按键不归面板', async () => {
    renderWide(depsOf())
    await screen.findAllByText('第一条')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))

    // 焦点在面板外时，同一组键不归面板（不给面板开确认框）。
    const outside = document.createElement('button')
    document.body.append(outside)
    fireEvent.keyDown(outside, { key: 'a', ctrlKey: true })
    expect(screen.getByText('已选 0 / 3')).toBeInTheDocument()
    outside.remove()

    fireEvent.keyDown(document, { key: 'a', ctrlKey: true })
    expect(screen.getByText('已选 3 / 3')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: 'Enter', ctrlKey: true })
    expect(await screen.findByText('恢复 3 个会话？')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.keyDown(document, { key: 'Delete' })
    expect(await screen.findByText('彻底删除 3 个会话？')).toBeInTheDocument()
  })

  it('多选态焦点在行上按 Ctrl+Enter 只走次动作，不顺带切换该行勾选', async () => {
    const { container } = renderWide(depsOf())
    await screen.findAllByText('第一条')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.click(rowOf(container, 'a'))
    const rowB = rowOf(container, 'b')
    rowB.focus()
    fireEvent.keyDown(rowB, { key: 'Enter', ctrlKey: true })
    expect(await screen.findByText('恢复 1 个会话？')).toBeInTheDocument()
    expect(screen.getByText('已选 1 / 3')).toBeInTheDocument()
  })

  it('多选态：grid 声明可多选，aria-selected 说的是勾选；退出后回到"选中看详情"那套', async () => {
    // 用宽档：窄档点行会下钻，清单整块离开 DOM，那时候量不到 grid 的 aria。
    const { container } = renderWide(depsOf())
    await screen.findAllByText('第一条')
    const list = must(container.querySelector('[data-dsh-session-delete="trash-list"]'), 'trash-list 元素')
    expect(list.getAttribute('aria-multiselectable')).toBeNull()
    fireEvent.click(rowOf(container, 'a'))
    expect(rowOf(container, 'a').getAttribute('aria-selected')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    expect(list.getAttribute('aria-multiselectable')).toBe('true')
    expect(rowOf(container, 'a').getAttribute('aria-selected')).toBe('false')
    fireEvent.click(rowOf(container, 'c'))
    expect(rowOf(container, 'c').getAttribute('aria-selected')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: '退出多选' }))
    expect(list.getAttribute('aria-multiselectable')).toBeNull()
  })
})

describe('回收站面板 · 手动维护', () => {
  it('挂载与写后重读都不发 /orphans，面板上也没有孤儿提示', async () => {
    const deps = makeDeps({ scanOrphans: vi.fn(async () => remoteOk(orphanReport())) })
    renderWide(deps)
    await screen.findByRole('row', { name: /code-review/ })
    // 写后重读（失效通告）也不许顺手扫一次。
    act(() => {
      invalidateTrash()
    })
    await waitFor(() => expect(deps.list).toHaveBeenCalledTimes(2))
    expect(deps.scanOrphans).not.toHaveBeenCalled()
    expect(screen.queryByText(/无主子会话/)).not.toBeInTheDocument()
    expect(document.querySelector('[data-dsh-session-delete="orphan-banner"]')).toBeNull()
  })
})

const KID_ROW = {
  id: 'kid',
  sessionId: 'session-kid',
  projectDir: '--p--',
  workspaceId: 'ws',
  wasArchived: false,
  deletedAt: 1,
  title: '孩子会话',
  sizeBytes: 1024,
  parentEntryId: 'a',
}

function kidDeps(): FakeRemote {
  return makeDeps({
    list: vi.fn(async () => listOk([{ ...pick(rows, 0), subagentCount: 1 }])),
    detail: vi.fn(async (id: string) =>
      remoteOk(
        id === 'kid'
          ? {
              ...detailFixture,
              entryId: 'kid',
              blocks: [{ kind: 'user', id: '0', time: 1, text: '孩子的正文', truncated: false, attachments: [] }],
            }
          : { ...detailFixture, subagents: [KID_ROW] },
      ),
    ),
  })
}

describe('回收站面板 · 子会话详情', () => {
  it('宽档：父详情点子会话 → 孩子正文上屏，清单选中仍在父行；返回父会话可回', async () => {
    renderWide(kidDeps())
    await screen.findByText('先看改动')
    const trigger = screen.getByRole('button', { name: /^子会话\s*1$/ })
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
    expect(screen.queryByText('孩子会话')).toBeNull()
    fireEvent.click(trigger)
    const sheet = within(screen.getByRole('dialog', { name: '子会话' }))
    expect(sheet.getByText('随本条一起恢复或彻底删除')).toBeInTheDocument()
    fireEvent.click(sheet.getByRole('button', { name: /孩子会话/ }))
    expect(screen.queryByRole('dialog', { name: '子会话' })).toBeNull()
    expect(await screen.findByText('孩子的正文')).toBeInTheDocument()
    // 清单选中仍是父行
    const parentRow = screen.getByRole('row', { name: /code-review/ })
    expect(parentRow).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByRole('button', { name: '← 返回父会话' }))
    expect(await screen.findByText('先看改动')).toBeInTheDocument()
  })

  it('子会话从标准档开始，切换档位不改变返回后父会话的档位', async () => {
    renderWide(kidDeps())
    const mode = () => screen.getByRole('button', { name: '工作步骤展示' })
    const trigger = await screen.findByRole('button', { name: /^子会话\s*1$/ })
    fireEvent.click(mode())
    fireEvent.click(screen.getByRole('menuitemradio', { name: '完全展开' }))
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: /孩子会话/ }))
    await screen.findByText('孩子的正文')
    expect(mode()).toHaveTextContent('标准')
    fireEvent.click(mode())
    fireEvent.click(screen.getByRole('menuitemradio', { name: '简洁' }))
    fireEvent.click(screen.getByRole('button', { name: '← 返回父会话' }))
    await screen.findByText('先看改动')
    expect(mode()).toHaveTextContent('完全展开')
  })

  // 单级：下一层的入口只在主体是清单选中那条时交出。更深一代自己不折进父行、占清单行
  // （判据住 `src/server/services/trash/groups.ts`），走清单可达——在孩子视图里再开一层会让那颗返回指着孙辈说话。

  // 孩子视图不是死路：孩子的详情读失败时宽档既没有段（失败态不画正文）也没有「返回清单」，
  // 清单行就是那一扇出口——`select` 无条件收掉孩子视图（判据住本文件用例）。
})

describe('归档档（平级分段）', () => {
  const archiveRow = (sessionId: string, over: Partial<ArchiveRowWire> = {}): ArchiveRowWire => ({
    sessionId,
    projectDir: '--p--',
    title: `${sessionId}-标题`,
    updatedAt: 100,
    updatedAtSource: 'prompt',
    subagent: false,
    ...over,
  })
  const archiveDetailOf = (sessionId: string): ArchiveDetailLike => ({
    sessionId,
    archived: true,
    cwd: 'C:/p',
    createdAt: 1,
    lastActivity: 2,
    logTitle: '',
    models: [],
    turnCount: 0,
    userMessageCount: 0,
    assistantMessageCount: 0,
    toolCallCount: 0,
    injectedCount: 0,
    blocks: [],
    olderCursor: null,
  })
  function makeArchiveDeps(over: Partial<FakeRemote> = {}) {
    return makeDeps({
      archiveList: vi.fn(
        async (): Promise<RemoteOutcome<ArchiveListWire>> =>
          remoteOk({
            available: true,
            rows: [archiveRow('session-x', { label: '子任务名' }), archiveRow('session-y')],
            totalBytes: 0,
            missingSizeCount: 0,
          }),
      ),
      archiveDetail: vi.fn(
        async (sessionId: string): Promise<RemoteOutcome<ArchiveDetailLike>> => remoteOk(archiveDetailOf(sessionId)),
      ),
      ...over,
    })
  }
  const archiveTab = () => screen.getByRole('button', { name: '归档' })
  const rowCount = (container: HTMLElement, attr: string) =>
    container.querySelectorAll(`[data-dsh-session-delete="${attr}"]`).length
  /** 组头在多选态也有一颗勾选框；这里的用例要的是行自己的那几颗。 */
  const rowCheckboxes = () =>
    screen.getAllByRole('checkbox').filter((box) => box.closest('[data-dsh-session-delete="archive-row"]') !== null)

  it('面板头是平级分段：回收站 N | 归档 M；M 惰性（挂载只读 /list，切档才读归档）', async () => {
    const deps = makeArchiveDeps()
    const { container } = renderWide(deps)
    await waitFor(() => {
      expect(rowCount(container, 'trash-row')).toBe(1)
    })
    expect(screen.getByRole('button', { name: '回收站' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '归档' })).toBeInTheDocument()
    // 默认档是回收站：挂载即读 /list、不读 /archive-list（不为可能不打开的档付全语料读）。
    expect(deps.list).toHaveBeenCalled()
    expect(deps.archiveList).not.toHaveBeenCalled()
    expect(document.querySelector('[data-dsh-session-delete="archive-count"]')).toBeNull()
    // 切到归档档才读；M 在首次成功读取后出现。
    fireEvent.click(archiveTab())
    await waitFor(() => {
      expect(rowCount(container, 'archive-row')).toBe(2)
    })
    expect(deps.archiveList).toHaveBeenCalledTimes(1)
    // 拍板形态「回收站 N | 归档 M」：两档计数都在分段里（M 首次成功读取后才出现）。
    expect(
      must(container.querySelector('[data-dsh-session-delete="trash-count"]'), '回收站计数应在场').textContent,
    ).toBe('1')
    expect(
      must(container.querySelector('[data-dsh-session-delete="archive-count"]'), '归档计数应在场').textContent,
    ).toBe('2')
    // 计数由 `aria-describedby` 带进可及描述：按钮名仍是纯档名，描述里能读到 N/M。
    const trashButton = screen.getByRole('button', { name: '回收站' })
    const archiveButton = screen.getByRole('button', { name: '归档' })
    const trashDescribed = trashButton.getAttribute('aria-describedby')
    const archiveDescribed = archiveButton.getAttribute('aria-describedby')
    expect(trashDescribed).not.toBeNull()
    expect(archiveDescribed).not.toBeNull()
    expect(document.getElementById(trashDescribed ?? '')?.textContent).toBe('1')
    expect(document.getElementById(archiveDescribed ?? '')?.textContent).toBe('2')
  })

  // 真机反馈（2026-12-02）：归档档的「全部折叠」「多选」走形。判据是工具行多了一层**自宽 flex 包裹**
  // ——它作为帧工具行的 flex item 按内容宽收缩，检索框拿不到自己的 240px basis、两颗开关被压窄并左移；
  // 回收站档把同样三件直接交给帧工具行，所以两档不一样。这里钉住归属与直接子级，多一层就红。

  // 排序方式按档各记一份：切档不把另一档的方式带走，切回来仍记得自己那一份。

  // 排序方式两档各记各的，但**不跨面板挂载持久化**——重开面板两档都回到按文件夹。

  // 2026-12-03 真机：归档档首次加载时「正在读归档…」上方出现一条被检索框撑满面板的工具行。
  // 判据：清单首读在飞时整条工具行不画；落地有行后才按两栏的清单列宽现身。

  // 例外出口按档各站一次：归档多选态下清单被清空，工具行仍在、退出可点（回收站那种组合另有用例）。

  // 切档保留检索词：新档首读期间框不能跟着退场——它是唯一可见的清空入口（结果区只有焦点在内按 Esc）。

  it('父详情里的未归档孩子只读打开：带父 id 读、孩子视图可返回父', async () => {
    const deps = makeArchiveDeps({
      archiveDetail: vi.fn(
        async (
          sessionId: string,
          _before?: number,
          _rootSessionId?: string,
        ): Promise<RemoteOutcome<ArchiveDetailLike>> => {
          if (sessionId === 'session-x') {
            return remoteOk({
              ...archiveDetailOf(sessionId),
              subagents: [{ sessionId: 'kid-1', archived: false, projectDir: '--p--', title: '孩子一' }],
            })
          }
          return remoteOk(
            sessionId === 'kid-1' ? { ...archiveDetailOf(sessionId), archived: false } : archiveDetailOf(sessionId),
          )
        },
      ),
    })
    const { container } = renderWide(deps)
    fireEvent.click(archiveTab())
    await waitFor(() => {
      expect(rowCount(container, 'archive-row')).toBe(2)
    })
    await waitFor(() => {
      expect(deps.archiveDetail).toHaveBeenCalledWith('session-x', undefined, undefined, expect.anything())
    })

    fireEvent.click(await screen.findByRole('button', { name: /^子会话\s*1$/ }))
    const sheet = within(screen.getByRole('dialog', { name: '子会话' }))
    fireEvent.click(sheet.getByRole('button', { name: /孩子一/ }))
    await waitFor(() => {
      expect(deps.archiveDetail).toHaveBeenCalledWith('kid-1', undefined, 'session-x', expect.anything())
    })
    // 归档态是「会话信息」里的一行读数：默认收在弹层里，正文首屏不再铺信息表。
    fireEvent.click(await screen.findByRole('button', { name: '会话信息' }))
    const childInfo = await screen.findByRole('dialog', { name: '会话信息' })
    expect(within(childInfo).getByText('随归档父会话查看')).toBeInTheDocument()
    fireEvent.click(within(childInfo).getByRole('button', { name: '关闭' }))

    fireEvent.click(screen.getByRole('button', { name: /返回父会话/ }))
    fireEvent.click(await screen.findByRole('button', { name: '会话信息' }))
    const parentInfo = await screen.findByRole('dialog', { name: '会话信息' })
    expect(within(parentInfo).getByText('已归档')).toBeInTheDocument()
    expect(within(parentInfo).queryByText('随归档父会话查看')).not.toBeInTheDocument()
    fireEvent.click(within(parentInfo).getByRole('button', { name: '关闭' }))
    expect(screen.queryByText('随归档父会话查看')).not.toBeInTheDocument()
  })

  // 两档的导航同时挂在一次挂载里（各自一台 `useTrashNav`，都听 `document` 的 Esc）。屏上只有当前档，
  // 所以按键归属也只能是当前档：另一档的下钻状态不许被这一次 Esc 悄悄收走（ADR-0060 决定第 4 条：
  // 两档状态互不相通）。

  it('corpus-missing 是独立块带重试，不折成空态', async () => {
    const deps = makeArchiveDeps({
      archiveList: vi.fn(async (): Promise<RemoteOutcome<ArchiveListWire>> => remoteOk({ available: false })),
    })
    const { container } = renderWide(deps)
    fireEvent.click(archiveTab())
    await screen.findByText('语料不可见')
    expect(screen.getByText('宿主的会话查询服务不可用，归档清单读不出来。')).toBeInTheDocument()
    expect(screen.queryByText('没有已归档的会话')).not.toBeInTheDocument()
    // 语料不可见与空表 / 读失败同档：清单没有行，工具行连容器都不画。
    expect(container.querySelector('[data-dsh-session-delete="archive-toolbar"]')).toBeNull()
    expect(screen.queryByRole('searchbox')).toBeNull()
    // 重试：换成可用后走 ready（空态）。
    must(deps.archiveList, 'archiveList 假件应在场').mockResolvedValue({
      ok: true,
      value: { available: true, rows: [], totalBytes: 0, missingSizeCount: 0 },
    })
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await screen.findByText('没有已归档的会话')
  })

  it('归档档页脚 = 解除所选/移入回收站所选；回收站档页脚不变', async () => {
    const deps = makeArchiveDeps()
    const { container } = renderWide(deps)
    fireEvent.click(archiveTab())
    await waitFor(() => {
      expect(rowCount(container, 'archive-row')).toBe(2)
    })
    // 进多选、勾两条（工具行随档位：这里点多选 = 归档档自己的选择面）。
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    const boxes = rowCheckboxes()
    fireEvent.click(must(boxes[0], '勾选框应在场'))
    fireEvent.click(must(boxes[1], '勾选框应在场'))
    expect(await screen.findByRole('button', { name: '解除所选 2 条' })).toBeInTheDocument()
    const moveButton = screen.getByRole('button', { name: '移入回收站所选 2 条' })
    expect(moveButton).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: '解除所选 2 条' }))
    await waitFor(() => {
      expect(deps.applyOutcomes).toHaveBeenCalled()
    })
    const [action, ids] = must(deps.applyOutcomes.mock.calls.at(-1), 'unarchive 应发过一趟')
    expect(action).toBe('unarchive')
    expect([...ids].sort()).toEqual(['session-x', 'session-y'])
    // 回收站档页脚不变（清空回收站仍在）。
    fireEvent.click(screen.getByRole('button', { name: '回收站' }))
    await waitFor(() => {
      expect(rowCount(container, 'trash-row')).toBe(1)
    })
    expect(screen.getByRole('button', { name: '清空回收站…' })).toBeInTheDocument()
  })

  it('归档多选从宽屏缩到窄屏后，勾选与批量动作仍在眼前', async () => {
    const { observer } = renderWide(makeArchiveDeps())
    fireEvent.click(archiveTab())
    fireEvent.click(await screen.findByRole('button', { name: '多选' }))
    fireEvent.click(pick(rowCheckboxes(), 1))
    act(() => observer.pump(400))
    expect(screen.getByRole('button', { name: '移入回收站所选 1 条' })).toBeEnabled()
    expect(pick(rowCheckboxes(), 1)).toBeChecked()
  })

  it('归档多选态行内「预览」只换详情，不改勾选', async () => {
    const deps = makeArchiveDeps({
      archiveDetail: vi.fn(async (sessionId: string) =>
        remoteOk({
          ...archiveDetailOf(sessionId),
          blocks: [
            { kind: 'user', id: '0', time: 1, text: `归档正文-${sessionId}`, truncated: false, attachments: [] },
          ],
        }),
      ),
    })
    const { container } = renderWide(deps)
    fireEvent.click(archiveTab())
    await waitFor(() => {
      expect(rowCount(container, 'archive-row')).toBe(2)
    })
    await screen.findByText('归档正文-session-x')
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    const rowX = must(
      container.querySelector<HTMLElement>('[data-dsh-session-delete="archive-row"][data-session-id="session-x"]'),
      '归档行 session-x',
    )
    const rowY = must(
      container.querySelector<HTMLElement>('[data-dsh-session-delete="archive-row"][data-session-id="session-y"]'),
      '归档行 session-y',
    )
    fireEvent.click(within(rowX).getByRole('checkbox'))
    fireEvent.click(within(rowY).getByRole('button', { name: /^预览/ }))
    expect(await screen.findByText('归档正文-session-y')).toBeInTheDocument()
    expect(within(rowX).getByRole('checkbox')).toBeChecked()
    expect(within(rowY).getByRole('checkbox')).not.toBeChecked()
    expect(screen.getByText('已选 1 / 2')).toBeInTheDocument()
  })

  it('窄档归档多选：行内「预览」进详情，返回清单后勾选保持', async () => {
    const deps = makeArchiveDeps()
    const { container } = renderNarrow(deps)
    fireEvent.click(archiveTab())
    await waitFor(() => {
      expect(rowCount(container, 'archive-row')).toBe(2)
    })
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    const rowOf = (sessionId: string) =>
      must(
        container.querySelector<HTMLElement>(`[data-dsh-session-delete="archive-row"][data-session-id="${sessionId}"]`),
        `归档行 ${sessionId}`,
      )
    fireEvent.click(within(rowOf('session-y')).getByRole('checkbox'))
    fireEvent.click(within(rowOf('session-x')).getByRole('button', { name: /^预览/ }))
    expect(await screen.findByRole('button', { name: '← 返回清单' })).toBeInTheDocument()
    expect(deps.archiveDetail).toHaveBeenCalledWith('session-x', undefined, undefined, expect.anything())
    expect(container.querySelector('[data-dsh-session-delete="archive-detail"]')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '← 返回清单' }))
    expect(await screen.findByRole('row', { name: /子任务名/ })).toBeInTheDocument()
    expect(within(rowOf('session-y')).getByRole('checkbox')).toBeChecked()
    expect(within(rowOf('session-x')).getByRole('checkbox')).not.toBeChecked()
    expect(screen.getByRole('button', { name: '退出多选' })).toBeInTheDocument()
  })

  it('窄档归档多选预览：Esc 先回清单，再按才退出多选', async () => {
    const { container } = renderNarrow(makeArchiveDeps())
    fireEvent.click(archiveTab())
    await waitFor(() => {
      expect(rowCount(container, 'archive-row')).toBe(2)
    })
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    const rowOf = (sessionId: string) =>
      must(
        container.querySelector<HTMLElement>(`[data-dsh-session-delete="archive-row"][data-session-id="${sessionId}"]`),
        `归档行 ${sessionId}`,
      )
    fireEvent.click(within(rowOf('session-y')).getByRole('checkbox'))
    fireEvent.click(within(rowOf('session-x')).getByRole('button', { name: /^预览/ }))
    expect(await screen.findByRole('button', { name: '← 返回清单' })).toBeInTheDocument()
    expect(fireEvent.keyDown(document, { key: 'Escape' })).toBe(false)
    expect(await screen.findByRole('row', { name: /子任务名/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '退出多选' })).toBeInTheDocument()
    expect(within(rowOf('session-y')).getByRole('checkbox')).toBeChecked()
    expect(fireEvent.keyDown(document, { key: 'Escape' })).toBe(false)
    expect(screen.queryByRole('button', { name: '退出多选' })).toBeNull()
  })

  it('窄档多选预览切档回来回到清单，不把预览留成普通详情', async () => {
    const { container } = renderNarrow(makeArchiveDeps())
    await waitFor(() => {
      expect(rowCount(container, 'trash-row')).toBe(1)
    })
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    const trashRow = must(container.querySelector<HTMLElement>('[data-dsh-session-delete="trash-row"]'), '回收站行')
    fireEvent.click(within(trashRow).getByRole('button', { name: /^预览/ }))
    expect(await screen.findByRole('button', { name: '← 返回清单' })).toBeInTheDocument()
    fireEvent.click(archiveTab())
    await waitFor(() => {
      expect(rowCount(container, 'archive-row')).toBe(2)
    })
    fireEvent.click(screen.getByRole('button', { name: '回收站' }))
    await waitFor(() => {
      expect(rowCount(container, 'trash-row')).toBe(1)
    })
    expect(container.querySelector('[data-dsh-session-delete="trash-detail"]')).toBeNull()
    expect(screen.getByRole('button', { name: '多选' })).toBeInTheDocument()

    fireEvent.click(archiveTab())
    await waitFor(() => {
      expect(rowCount(container, 'archive-row')).toBe(2)
    })
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    const archiveRowY = must(
      container.querySelector<HTMLElement>('[data-dsh-session-delete="archive-row"][data-session-id="session-y"]'),
      '归档行 session-y',
    )
    fireEvent.click(within(archiveRowY).getByRole('button', { name: /^预览/ }))
    expect(await screen.findByRole('button', { name: '← 返回清单' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '回收站' }))
    await waitFor(() => {
      expect(rowCount(container, 'trash-row')).toBe(1)
    })
    fireEvent.click(archiveTab())
    await waitFor(() => {
      expect(rowCount(container, 'archive-row')).toBe(2)
    })
    expect(container.querySelector('[data-dsh-session-delete="archive-detail"]')).toBeNull()
    expect(screen.getByRole('button', { name: '多选' })).toBeInTheDocument()
  })

  it('归档档快捷键：Ctrl+Enter 解除所选、Delete 移入回收站所选', async () => {
    const applyOutcomes = vi.fn(async (action: ApplyAction, ids: readonly string[]) =>
      remoteOk(
        action === 'delete' ? ids.map((id) => ok('delete', id, trashRow(`entry-${id}`, id))) : outcomesOf(action, ids),
      ),
    )
    const deps = makeArchiveDeps({ applyOutcomes })
    const { container } = renderWide(deps)
    fireEvent.click(archiveTab())
    await waitFor(() => {
      expect(rowCount(container, 'archive-row')).toBe(2)
    })
    fireEvent.click(screen.getByRole('button', { name: '多选' }))
    fireEvent.keyDown(document, { key: 'a', ctrlKey: true })
    expect(await screen.findByText('已选 2 / 2')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: 'Enter', ctrlKey: true })
    await waitFor(() => {
      expect(applyOutcomes).toHaveBeenCalledWith('unarchive', ['session-x', 'session-y'])
    })

    // 假清单原样返回，勾选保留；等这一趟落定再按主动作。
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '移入回收站所选 2 条' })).toBeEnabled()
    })
    fireEvent.keyDown(document, { key: 'Delete' })
    await waitFor(() => {
      expect(applyOutcomes).toHaveBeenCalledWith('delete', ['session-x', 'session-y'])
    })
  })

  it('移入已归档会话后撤销横幅带归档句：面板即执行 → 撤销提示整条链', async () => {
    const deps = makeArchiveDeps({
      applyOutcomes: vi.fn(
        async (action: ApplyAction, ids: readonly string[]): Promise<RemoteOutcome<ApplyOutcome[]>> =>
          remoteOk(
            action === 'delete'
              ? ids.map((id) => ok('delete', id, { ...trashRow(`entry-${id}`, id), wasArchived: true }))
              : outcomes(action, ids),
          ),
      ),
    })
    const { container } = render(
      <>
        <TrashPanel deps={deps} />
        <UndoToast deps={deps} />
      </>,
    )
    fireEvent.click(archiveTab())
    await waitFor(() => {
      expect(rowCount(container, 'archive-row')).toBe(2)
    })
    const archiveRow = must(
      container.querySelector<HTMLElement>('[data-dsh-session-delete="archive-row"]'),
      '归档行应已渲染',
    )
    fireEvent.click(within(archiveRow).getByRole('button', { name: '移入回收站' }))
    await waitFor(() => {
      expect(screen.getByText(/撤销后回到「归档」/)).toBeInTheDocument()
    })
    expect(deps.applyOutcomes).toHaveBeenCalledWith('delete', ['session-x'])
  })
})
