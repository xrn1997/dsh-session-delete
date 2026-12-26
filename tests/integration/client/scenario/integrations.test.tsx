/** 「其他」档沿面板真实装配，网络替身只提供列表、预览与回执。 */
import { StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import { UndoToast } from '../../../../src/client/features/write/index.js'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import type { IntegrationRowWire, IntegrationsWire } from '../../../../src/shared/wire.js'
import { createFakeRemote, remoteFail, remoteOk } from '../../../client/support/fake-remote.js'
import { installWidthObserver } from '../../../client/support/observe-width.js'
import { deleteOutcomes, restoreOutcomes, trashRow } from '../../../client/support/outcomes.js'

const history: IntegrationRowWire = {
  sessionId: 'history-1',
  title: '春季预算',
  location: 'session',
  role: 'history',
  archived: true,
  movable: true,
}
const next = { ...history, sessionId: 'history-2', title: '夏季预算' }
const locked: IntegrationRowWire = {
  ...history,
  sessionId: 'shared',
  title: '共享预算',
  reason: 'protected',
  movable: false,
}
const trashed: IntegrationRowWire = {
  ...history,
  sessionId: 'old',
  title: '旧记录',
  location: 'trash',
  entryId: 'entry-old',
  movable: false,
}
const report: IntegrationsWire = {
  revision: 'a'.repeat(64),
  sources: [
    {
      id: 'bot',
      label: 'DS-Bot',
      status: 'ok',
      groups: [
        { id: 'alpha', label: '对话 A', members: [history, locked, trashed] },
        {
          id: 'beta',
          label: '对话 B',
          members: [
            next,
            { ...history, role: 'current', sessionId: 'now', title: '进行中', movable: false, reason: 'protected' },
          ],
        },
      ],
    },
    {
      id: 'qq',
      label: 'QQ',
      status: 'ok',
      groups: [{ id: 'alpha', label: '群聊', members: [{ ...locked, role: 'binding' }] }],
    },
    {
      id: 'third',
      label: 'External',
      status: 'ok',
      groups: [
        {
          id: 'external',
          label: '归档库',
          members: [
            {
              ...history,
              sessionId: 'outside',
              title: '外部会话',
              role: 'external',
              location: 'external',
              movable: false,
            },
            { ...history, sessionId: 'lost', title: '会话未定位', location: 'missing', movable: false },
            { ...history, sessionId: 'two', title: '候选冲突', location: 'conflict', movable: false },
          ],
        },
      ],
    },
  ],
}

const button = (name: string) => screen.getByRole('button', { name })
const box = (name: string) => screen.getByRole('checkbox', { name })
const grid = () => screen.getByRole('grid', { name: '其他会话' })
const item = (title: string) => within(grid()).getByRole('row', { name: new RegExp(title) })
const multi = () => fireEvent.click(button('多选'))

function mountPanel() {
  getDefaultClientScene().capabilities.applyProbe({ warm: true, integrations: true })
  const deps = createFakeRemote()
  deps.integrations.mockResolvedValue(remoteOk(report))
  render(
    <>
      <TrashPanel deps={deps} />
      <UndoToast deps={deps} />
    </>,
  )
  return deps
}

async function openList() {
  const deps = mountPanel()
  fireEvent.click(button('其他'))
  await screen.findByText('春季预算')
  return deps
}

describe('其他会话', () => {
  it('没有任何来源时，从空列表直达支持清单，不触发额外扫描', async () => {
    const deps = createFakeRemote()
    getDefaultClientScene().capabilities.integrationDisplay.set('always')
    deps.integrations.mockResolvedValue(remoteOk({ ...report, sources: [] }))
    render(<TrashPanel deps={deps} />)
    fireEvent.click(button('其他'))
    fireEvent.click(await screen.findByRole('button', { name: '支持的插件' }))
    expect(button('维护')).toHaveAttribute('aria-pressed', 'true')
    expect(button('其他会话')).toHaveAttribute('aria-current', 'true')
    expect(screen.getByText('DS-Bot')).toBeInTheDocument()
    expect(deps.integrations).toHaveBeenCalledTimes(1)
    expect(deps.capabilities).not.toHaveBeenCalled()
  })

  it('只在进入时加载，离开中止请求，再次进入不让旧响应覆盖新列表', async () => {
    const deps = createFakeRemote()
    getDefaultClientScene().capabilities.applyProbe({ warm: true, integrations: true })
    let finish = () => {}
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    let first: AbortSignal | undefined
    deps.integrations
      .mockImplementationOnce(async (signal) => {
        first = signal
        await pending
        return remoteOk({ ...report, sources: [] })
      })
      .mockResolvedValue(remoteOk(report))
    render(
      <StrictMode>
        <TrashPanel deps={deps} />
      </StrictMode>,
    )
    await screen.findByText('回收站是空的')
    expect(deps.integrations).not.toHaveBeenCalled()
    fireEvent.click(button('其他'))
    await waitFor(() => expect(deps.integrations).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('status')).toHaveTextContent('正在加载其他会话')
    expect(screen.queryByRole('button', { name: '检查' })).toBeNull()
    fireEvent.click(button('回收站'))
    expect(first?.aborted).toBe(true)
    fireEvent.click(button('其他'))
    await screen.findByText('春季预算')
    await act(async () => finish())
    expect(screen.getByText('春季预算')).toBeInTheDocument()
    expect(deps.integrations).toHaveBeenCalledTimes(2)
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('能力迟到只显示入口，切入自动加载，能力撤回时回到回收站并中止请求', async () => {
    const deps = createFakeRemote()
    const scene = getDefaultClientScene()
    let signal: AbortSignal | undefined
    deps.integrations.mockImplementationOnce(async (input) => {
      signal = input
      await new Promise<void>((resolve) => input?.addEventListener('abort', () => resolve(), { once: true }))
      return remoteOk(report)
    })
    render(<TrashPanel deps={deps} />)
    expect(screen.queryByRole('button', { name: '其他' })).toBeNull()
    act(() => scene.capabilities.applyProbe({ warm: true, integrations: true }))
    expect(deps.integrations).not.toHaveBeenCalled()
    fireEvent.click(button('其他'))
    await waitFor(() => expect(deps.integrations).toHaveBeenCalledTimes(1))
    act(() => scene.capabilities.applyProbe({ warm: true, integrations: false }))
    expect(signal?.aborted).toBe(true)
    expect(button('回收站').getAttribute('aria-pressed')).toBe('true')
    await screen.findByText('回收站是空的')
    expect(screen.queryByText('春季预算')).toBeNull()
  })

  it('按插件合并多个实例和重复关联，宽屏点行直接切换详情，键盘、折叠和分栏与归档一致', async () => {
    const observer = installWidthObserver()
    const deps = mountPanel()
    act(() => observer.pump(1200))
    deps.integrations.mockResolvedValueOnce(
      remoteOk({
        ...report,
        sources: [
          ...report.sources,
          {
            id: 'instance-1',
            provider: 'dsh-im',
            label: 'dsh-im · Telegram #1',
            status: 'ok',
            groups: [{ id: 'g', label: '工作群', members: [{ ...locked, role: 'binding' }] }],
          },
          {
            id: 'instance-2',
            provider: 'dsh-im',
            label: 'dsh-im · QQ #1',
            status: 'ok',
            groups: [{ id: 'g', label: '研发群', members: [{ ...locked, role: 'binding' }] }],
          },
        ],
      }),
    )
    fireEvent.click(button('其他'))
    await screen.findByText('春季预算')
    const bot = within(grid()).getByRole('rowgroup', { name: 'DS-Bot' })
    const im = within(grid()).getByRole('rowgroup', { name: 'dsh-im' })
    expect(within(im).getAllByText('共享预算')).toHaveLength(1)
    expect(within(bot).getByText('夏季预算')).toBeInTheDocument()
    expect(screen.getByRole('separator')).toBeInTheDocument()
    expect(deps.archiveDetail).not.toHaveBeenCalled()
    fireEvent.click(item('春季预算'))
    await screen.findByRole('button', { name: '会话信息' })
    expect(item('春季预算')).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('button', { name: '← 返回清单' })).toBeNull()
    fireEvent.keyDown(item('春季预算'), { key: 'ArrowDown' })
    expect(within(bot).getByText('共享预算').closest('[role="row"]')).toHaveFocus()
    fireEvent.click(within(im).getByText('共享预算'))
    expect(screen.getByText(/Telegram #1 · 工作群/)).toBeTruthy()
    expect(screen.getByText(/QQ #1 · 研发群/)).toBeTruthy()
    fireEvent.click(button('收起会话列表'))
    expect(screen.queryByRole('grid')).toBeNull()
    fireEvent.click(button('展开会话列表'))
    fireEvent.click(within(im).getByRole('button', { name: /dsh-im/ }))
    expect(within(im).queryByText('共享预算')).toBeNull()
    expect(within(bot).getByText('共享预算')).toBeInTheDocument()
    expect(deps.integrations).toHaveBeenCalledTimes(1)
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('切到别的会话后中止未完成的条目核对，迟到的结果不能再读正文或覆盖右栏', async () => {
    const observer = installWidthObserver()
    const deps = mountPanel()
    act(() => observer.pump(1200))
    let resolve = () => {}
    const pending = new Promise<void>((done) => {
      resolve = done
    })
    let request: AbortSignal | undefined
    deps.entry.mockImplementationOnce(async (_id, signal) => {
      request = signal
      await pending
      return remoteOk(trashRow('entry-old', 'old'))
    })
    fireEvent.click(button('其他'))
    await screen.findByText('春季预算')
    expect(button('其他')).toHaveAccessibleDescription('8')
    fireEvent.click(item('旧记录'))
    expect(request?.aborted).toBe(false)
    fireEvent.click(item('春季预算'))
    expect(request?.aborted).toBe(true)
    await screen.findByRole('button', { name: '会话信息' })
    await act(async () => resolve())
    expect(item('春季预算')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('history-1')).toBeVisible()
    expect(deps.detail).not.toHaveBeenCalled()
  })

  it('旧清单没有提供读取标识的外部、未定位和冲突记录显示关联信息，Esc 退回原行', async () => {
    const deps = await openList()
    for (const [title, id] of [
      ['外部会话', 'outside'],
      ['会话未定位', 'lost'],
      ['候选冲突', 'two'],
    ] as const) {
      fireEvent.click(item(title))
      expect(screen.queryByRole('grid')).toBeNull()
      expect(screen.getByText(id)).toBeInTheDocument()
      fireEvent.keyDown(button('← 返回清单'), { key: 'Escape' })
      await waitFor(() => expect(item(title)).toHaveFocus())
    }
    expect(deps.detail).not.toHaveBeenCalled()
    expect(deps.entry).not.toHaveBeenCalled()
    expect(deps.integrationDetail).not.toHaveBeenCalled()
    expect(deps.archiveDetail).not.toHaveBeenCalled()
  })

  it('搜索展开已折叠的命中组，清空条件后仍能打开会话', async () => {
    await openList()
    fireEvent.click(within(grid()).getByRole('button', { name: /DS-Bot/ }))
    expect(screen.queryByText('春季预算')).toBeNull()
    const query = screen.getByRole('searchbox')
    fireEvent.change(query, { target: { value: '春季' } })
    expect(item('春季预算')).toBeVisible()
    fireEvent.click(button('筛选'))
    fireEvent.change(query, { target: { value: '没有这一项' } })
    expect(screen.queryByRole('grid')).toBeNull()
    fireEvent.click(button('清空条件'))
    fireEvent.click(item('夏季预算'))
    expect(await screen.findByRole('button', { name: '会话信息' })).toBeVisible()
  })

  it('同一个会话跨插件共用勾选，范围勾选跳过只读行，键盘和确认名单都按会话去重', async () => {
    const deps = mountPanel()
    deps.integrations.mockResolvedValueOnce(
      remoteOk({
        ...report,
        sources: [
          ...report.sources,
          {
            id: 'another',
            label: 'Another',
            status: 'ok',
            groups: [{ id: 'other', label: '工作', members: [history] }],
          },
        ],
      }),
    )
    fireEvent.click(button('其他'))
    await screen.findByText('夏季预算')
    const first = within(grid()).getByRole('rowgroup', { name: 'DS-Bot' })
    const second = within(grid()).getByRole('rowgroup', { name: 'Another' })
    fireEvent.keyDown(item('旧记录'), { key: 'x' })
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.keyDown(within(first).getByRole('row', { name: /春季预算/ }), { key: 'x' })
    expect(within(second).getByRole('checkbox', { name: '勾选「春季预算」' })).toBeChecked()
    fireEvent.click(item('夏季预算'), { shiftKey: true })
    expect(box('勾选「旧记录」')).not.toBeChecked()
    expect(screen.getByText('已选 2 / 2')).toBeVisible()
    fireEvent.keyDown(item('夏季预算'), { key: 'a', ctrlKey: true })
    expect(box('勾选「夏季预算」')).not.toBeChecked()
    fireEvent.keyDown(item('夏季预算'), { key: 'a', ctrlKey: true })
    fireEvent.keyDown(item('夏季预算'), { key: 'Delete' })
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getAllByText('history-1')).toHaveLength(1)
    expect(dialog.getAllByText('history-2')).toHaveLength(1)
    expect(dialog.queryByText('shared')).toBeNull()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('单行移入也先确认，点击动作不会切换详情或直接写入', async () => {
    const deps = await openList()
    fireEvent.click(within(item('春季预算')).getByRole('button', { name: '移入回收站' }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText('history-1')).toBeVisible()
    expect(dialog.queryByText('history-2')).toBeNull()
    fireEvent.click(dialog.getByRole('button', { name: '取消' }))
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
    expect(deps.archiveDetail).not.toHaveBeenCalled()
  })

  it('按来源、分组、状态、标题与 ID 筛选，计数去重，条件变化不带入隐藏勾选', async () => {
    const deps = await openList()
    expect(screen.getAllByText('共享预算')).toHaveLength(2)
    expect(screen.getByText('8 个会话')).toBeTruthy()
    expect(deps.detail).not.toHaveBeenCalled()
    expect(deps.archiveDetail).not.toHaveBeenCalled()
    multi()
    for (const name of ['进行中', '旧记录', '外部会话', '会话未定位', '候选冲突']) {
      expect(box(`勾选「${name}」`).hasAttribute('disabled')).toBe(true)
    }
    expect(screen.getAllByRole('checkbox', { name: '勾选「共享预算」' })).toHaveLength(2)
    fireEvent.click(box('勾选「春季预算」'))
    fireEvent.click(button('筛选'))
    const filter = (name: string, value: string) =>
      fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } })
    filter('全部来源', 'bot')
    expect(screen.getAllByText('共享预算')).toHaveLength(1)
    expect(box('勾选「春季预算」').getAttribute('aria-checked')).toBe('false')
    const group = screen.getByRole<HTMLOptionElement>('option', { name: '对话 A' })
    filter('全部分组', group.value)
    expect(screen.queryByText('夏季预算')).toBeNull()
    filter('全部状态', 'movable')
    expect(screen.queryByText('共享预算')).toBeNull()
    fireEvent.click(button('清空条件'))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'history-2' } })
    expect(screen.queryByText('春季预算')).toBeNull()
    expect(screen.getByText('夏季预算')).toBeTruthy()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '春季' } })
    expect(screen.getByText('春季预算')).toBeTruthy()
    expect(deps.integrations).toHaveBeenCalledTimes(1)
  })

  it('刷新时保留仍有效的来源筛选，来源消失后展示新列表', async () => {
    const deps = await openList()
    fireEvent.click(button('筛选'))
    const source = () => screen.getByRole('combobox', { name: '全部来源' })
    fireEvent.change(source(), { target: { value: 'qq' } })
    expect(screen.getByText('共 1 个命中会话')).toBeInTheDocument()
    fireEvent.click(button('刷新'))
    await screen.findByRole('button', { name: '刷新' })
    expect(source()).toHaveValue('qq')
    deps.integrations.mockResolvedValueOnce(
      remoteOk({ ...report, sources: report.sources.filter((s) => s.id !== 'qq') }),
    )
    fireEvent.click(button('刷新'))
    await screen.findByText('春季预算')
    expect(source()).toHaveValue('')
    expect(screen.getByText('8 个会话')).toBeInTheDocument()
    expect(deps.integrations).toHaveBeenCalledTimes(3)
  })

  it('从保护原因查看同一会话的跨来源关联，保持只读', async () => {
    const deps = await openList()
    fireEvent.click(button('筛选'))
    fireEvent.change(screen.getByRole('combobox', { name: '全部来源' }), { target: { value: 'bot' } })
    fireEvent.click(item('共享预算'))
    fireEvent.click(button('查看全部关联'))
    expect(screen.getAllByText('共享预算')).toHaveLength(2)
    expect(screen.getByText(/当前绑定/)).toBeTruthy()
    expect(screen.getByText('共 1 个命中会话')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '预览并移入回收站…' })).toBeNull()
    expect(deps.integrations).toHaveBeenCalledTimes(1)
  })

  it('全选只覆盖已展开的历史段，更多结果展开后仍需主动勾选，同一会话只确认一次', async () => {
    const deps = mountPanel()
    const members = [
      history,
      history,
      ...Array.from({ length: 190 }, (_, index) => ({
        ...history,
        sessionId: `part-${index}`,
        title: `会话片段 ${index}`,
      })),
    ]
    deps.integrations.mockResolvedValueOnce(
      remoteOk({
        revision: report.revision,
        sources: [{ id: 'long', label: 'DS-Bot', status: 'ok', groups: [{ id: 'thread', label: '长对话', members }] }],
      }),
    )
    fireEvent.click(button('其他'))
    await screen.findByText('春季预算')
    expect(screen.getAllByText('春季预算')).toHaveLength(1)
    expect(screen.queryByText('会话片段 189')).toBeNull()
    multi()
    fireEvent.click(box('全选可见的可移入项'))
    fireEvent.click(screen.getByRole('button', { name: /^显示更多/ }))
    expect(box('勾选「会话片段 189」').getAttribute('aria-checked')).toBe('false')
    fireEvent.click(button('预览并移入回收站…'))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getAllByText('history-1')).toHaveLength(1)
    expect(dialog.queryByText('part-189')).toBeNull()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('按对话勾选只覆盖该组可移入的历史段，同名来源只显示一次', async () => {
    const deps = mountPanel()
    const other = { ...history, sessionId: 'other', title: '冬季预算' }
    deps.integrations.mockResolvedValueOnce(
      remoteOk({
        revision: report.revision,
        sources: [
          {
            id: 'batch',
            label: 'DS-Bot',
            status: 'ok',
            groups: [
              { id: 'thread', label: '预算讨论', members: [history, locked, next, history] },
              { id: 'other', label: 'DS-Bot', members: [other] },
            ],
          },
        ],
      }),
    )
    fireEvent.click(button('其他'))
    await screen.findByText('冬季预算')
    expect(screen.getByRole('rowgroup', { name: 'DS-Bot' })).toBeTruthy()
    fireEvent.click(button('筛选'))
    fireEvent.change(screen.getByRole('combobox', { name: '全部分组' }), {
      target: { value: screen.getByRole<HTMLOptionElement>('option', { name: /预算讨论$/ }).value },
    })
    multi()
    const group = box('勾选「DS-Bot」这 2 条会话')
    fireEvent.click(box('勾选「夏季预算」'))
    expect(group.getAttribute('aria-checked')).toBe('mixed')
    fireEvent.click(group)
    expect(screen.queryByText('冬季预算')).toBeNull()
    fireEvent.click(button('预览并移入回收站…'))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getAllByText('history-1')).toHaveLength(1)
    expect(dialog.getAllByText('history-2')).toHaveLength(1)
    expect(dialog.queryByText('shared')).toBeNull()
    expect(dialog.queryByText('other')).toBeNull()
  })

  it('分组菜单分批显示，搜索可直接定位末尾的分组并保留选择', async () => {
    const deps = mountPanel()
    const groups = Array.from({ length: 154 }, (_, index) => ({
      id: String(index),
      label: `分组 ${index}`,
      members: [{ ...history, sessionId: `part-${index}`, title: `记录 ${index}` }],
    }))
    deps.integrations.mockResolvedValueOnce(
      remoteOk({ revision: report.revision, sources: [{ id: 'batch', label: 'DS-Bot', status: 'ok', groups }] }),
    )
    fireEvent.click(button('其他'))
    await screen.findByText('记录 0')
    fireEvent.click(button('筛选'))
    const menu = screen.getByRole<HTMLSelectElement>('combobox', { name: '全部分组' })
    const options = within(menu)
    expect(options.queryByRole('option', { name: /分组 153$/ })).toBeNull()
    const search = screen.getByRole('searchbox')
    fireEvent.change(search, { target: { value: '记录 153' } })
    const selected = options.getByRole<HTMLOptionElement>('option', { name: /分组 153$/ })
    fireEvent.change(menu, { target: { value: selected.value } })
    fireEvent.change(search, { target: { value: '' } })
    expect(menu.value).toBe(selected.value)
    expect(screen.queryByText('记录 0')).toBeNull()
    expect(screen.getByText('记录 153')).toBeTruthy()
  })

  it('确认期间归档发生变化时不能提交旧名单，刷新后需重新勾选', async () => {
    const deps = await openList()
    multi()
    fireEvent.click(box('勾选「春季预算」'))
    fireEvent.click(button('预览并移入回收站…'))
    act(() => getDefaultClientScene().archiveRevisions.invalidate())
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByRole('button', { name: '移入回收站' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(dialog.getByRole('button', { name: '取消' }))
    expect(box('勾选「春季预算」')).toBeDisabled()
    expect(button('预览「春季预算」')).toBeEnabled()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
    fireEvent.click(button('刷新'))
    await waitFor(() => expect(box('勾选「春季预算」').hasAttribute('disabled')).toBe(false))
    expect(button('预览「春季预算」')).toBeEnabled()
    expect(box('勾选「春季预算」').getAttribute('aria-checked')).toBe('false')
  })

  it('写入期间只显示本次移入的进度、挡住连点，重读失败时不再展示旧名单', async () => {
    const deps = await openList()
    let finish = () => {}
    const wait = new Promise<void>((resolve) => {
      finish = resolve
    })
    deps.applyOutcomes.mockImplementationOnce(async () => {
      await wait
      return remoteOk(deleteOutcomes(['history-1']))
    })
    deps.progress.mockResolvedValue(
      remoteOk({
        status: 'running',
        action: 'delete',
        ids: ['history-1'],
        done: 0,
        total: 1,
        step: 'moving',
        startedAt: Date.now(),
      }),
    )
    deps.integrations.mockResolvedValueOnce(remoteFail({ code: 'sessiondelete/io', message: '重读失败' }))
    multi()
    fireEvent.click(box('勾选「春季预算」'))
    fireEvent.click(button('预览并移入回收站…'))
    const dialog = within(screen.getByRole('dialog'))
    const move = dialog.getByRole('button', { name: '移入回收站' })
    fireEvent.click(move)
    fireEvent.click(move)
    expect(await dialog.findByText(/0\/1 · 移动中/)).toBeTruthy()
    expect(dialog.getByRole('button', { name: '取消' }).hasAttribute('disabled')).toBe(true)
    expect(deps.applyOutcomes).toHaveBeenCalledTimes(1)
    finish()
    await screen.findByText('重读失败')
    expect(screen.queryByText('春季预算')).toBeNull()
    expect(button('撤销')).toBeTruthy()
  })

  it('确认精确名单后带列表版本移入，重读并保留逐条失败，只撤销实际落地的条目', async () => {
    const deps = await openList()
    deps.applyOutcomes
      .mockResolvedValueOnce(remoteOk(deleteOutcomes(['history-1', 'history-2'], ['history-2'], '位置已变化')))
      .mockResolvedValueOnce(remoteOk(restoreOutcomes(['entry-history-1'])))
    multi()
    fireEvent.click(box('全选可见的可移入项'))
    const preview = () => fireEvent.click(button('预览并移入回收站…'))
    preview()
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText('history-1')).toBeTruthy()
    expect(dialog.getByText('history-2')).toBeTruthy()
    expect(dialog.queryByText('shared')).toBeNull()
    fireEvent.click(dialog.getByRole('button', { name: '取消' }))
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
    preview()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '移入回收站' }))
    await waitFor(() => expect(deps.integrations).toHaveBeenCalledTimes(2))
    expect(deps.applyOutcomes).toHaveBeenCalledWith('delete', ['history-1', 'history-2'], {
      integrationRevision: report.revision,
      extraIds: [],
      ownedIds: ['history-1', 'history-2'],
    })
    expect(await screen.findByText(/· 位置已变化/)).toBeTruthy()
    fireEvent.click(button('撤销'))
    await waitFor(() => expect(deps.applyOutcomes).toHaveBeenLastCalledWith('restore', ['entry-history-1']))
    await screen.findByText(/会话状态已变化/)
    expect(box('勾选「春季预算」').hasAttribute('disabled')).toBe(true)
    expect(deps.integrations).toHaveBeenCalledTimes(2)
  })

  it('点行时分位置读详情，窄屏可返回清单，条目归属变更时不读正文', async () => {
    const deps = await openList()
    fireEvent.click(item('春季预算'))
    await waitFor(() =>
      expect(deps.archiveDetail).toHaveBeenCalledWith('history-1', undefined, undefined, expect.any(AbortSignal)),
    )
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.click(button('← 返回清单'))
    await waitFor(() => expect(item('春季预算')).toHaveFocus())
    deps.entry
      .mockResolvedValueOnce(remoteOk(trashRow('entry-old', 'wrong')))
      .mockResolvedValueOnce(remoteOk(trashRow('entry-old', 'old')))
    fireEvent.click(item('旧记录'))
    await screen.findByText(/会话状态已变化/)
    expect(deps.detail).not.toHaveBeenCalled()
    fireEvent.click(button('重试'))
    await waitFor(() => expect(deps.detail).toHaveBeenCalledWith('entry-old', undefined, expect.any(AbortSignal)))
  })

  it('宽屏保留清单，读取失败可重试，单个来源无法识别时仍能查看其他来源', async () => {
    const observer = installWidthObserver()
    const deps = mountPanel()
    act(() => observer.pump(1200))
    deps.integrations
      .mockResolvedValueOnce(remoteFail({ code: 'sessiondelete/io', message: '来源暂不可用' }))
      .mockResolvedValueOnce(
        remoteOk({
          ...report,
          sources: [...report.sources, { id: 'old', label: 'Legacy', status: 'unsupported', groups: [] }],
        }),
      )
    fireEvent.click(button('其他'))
    await screen.findByText('来源暂不可用')
    fireEvent.click(button('重试'))
    await screen.findByText(/无法识别 Legacy/)
    fireEvent.click(item('春季预算'))
    expect(item('夏季预算')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: '会话信息' })).toBeInTheDocument()
    expect(deps.integrations).toHaveBeenCalledTimes(2)
  })
})
