/** 「其他」档沿面板真实装配，网络替身只提供列表、预览与回执。 */
import { undoGuard } from '../../../client/support/fixtures.js'
import { StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import { UndoToast } from '../../../../src/client/features/write/index.js'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import type { IntegrationRowWire, IntegrationsWire } from '../../../../src/shared/wire.js'
import {
  createStatefulRemote,
  createFakeRemote,
  outcomeOf,
  remoteFail,
  remoteOk,
} from '../../../client/support/fake-remote.js'
import { installWidthObserver } from '../../../client/support/observe-width.js'
import { failed, ok, trashRow } from '../../../client/support/outcomes.js'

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
      installation: 'uninstalled',
      groups: [
        { id: 'alpha', label: '对话 A', members: [history, trashed] },
        { id: 'common', label: '共享对话', blocked: 'shared', members: [locked] },
        {
          id: 'beta',
          label: '对话 B',
          members: [next, { ...history, role: 'current', sessionId: 'now', title: '当前记录', archived: false }],
        },
      ],
    },
    {
      id: 'qq',
      label: 'QQ',
      status: 'ok',
      installation: 'installed',
      groups: [{ id: 'qq-group', label: '群聊', members: [{ ...locked, role: 'binding' }] }],
    },
    {
      id: 'third',
      label: 'External',
      status: 'ok',
      installation: 'unknown',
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

function mountPanel(deps = createFakeRemote()) {
  getDefaultClientScene().capabilities.applyProbe({ warm: true, integrations: true })
  deps.integrations.mockResolvedValue(remoteOk(report))
  render(
    <>
      <TrashPanel deps={deps} />
      <UndoToast deps={deps} />
    </>,
  )
  return deps
}

async function openList(deps = createFakeRemote()) {
  mountPanel(deps)
  fireEvent.click(button('其他'))
  await screen.findByText('春季预算')
  return deps
}

describe('其他会话', () => {
  it('同 ID 同时是 V2 旧标记和 Canvas 当前绑定时，列表优先显示当前绑定并保留旧关联', async () => {
    const deps = mountPanel()
    deps.integrations.mockResolvedValueOnce(
      remoteOk({
        ...report,
        sources: [
          {
            id: 'v2',
            provider: 'dsh-aurabot',
            label: 'V2',
            installation: 'installed',
            status: 'ok',
            groups: [
              {
                id: 'old',
                label: '旧映射',
                blocked: 'reference',
                members: [
                  { ...locked, role: 'annotation' },
                  { ...trashed, role: 'annotation' },
                ],
              },
            ],
          },
          {
            id: 'canvas',
            provider: 'dsh-aurabot',
            label: 'Canvas',
            installation: 'installed',
            status: 'ok',
            groups: [
              {
                id: 'current',
                label: '当前映射',
                blocked: 'protected',
                members: [
                  { ...locked, role: 'binding' },
                  { ...next, role: 'binding', movable: false },
                ],
              },
            ],
          },
        ],
      }),
    )
    fireEvent.click(button('其他'))
    await screen.findByText('共享预算')
    expect(within(grid()).getAllByText('当前映射')).toHaveLength(1)
    expect(item('共享预算')).toHaveTextContent('当前绑定')
    fireEvent.click(item('共享预算'))
    expect(screen.getByText(/旧映射.*旧绑定/)).toBeVisible()
    expect(screen.getByText(/当前映射.*当前绑定/)).toBeVisible()
  })
  it('AuraBot 安装中同组旧绑定只是标记，保护原因和筛选以实际会话为准', async () => {
    const deps = mountPanel()
    deps.integrations.mockResolvedValueOnce(
      remoteOk({
        ...report,
        sources: [
          {
            id: 'v2',
            provider: 'dsh-aurabot',
            label: 'AuraBot',
            installation: 'installed',
            status: 'ok',
            groups: [
              {
                id: 'one',
                label: 'Chat #1',
                blocked: 'protected',
                members: [
                  { ...locked, role: 'binding', modes: ['live'] },
                  { ...next, role: 'binding', modes: ['debug'], reason: 'protected', movable: false },
                  { ...history, role: 'annotation', movable: false },
                ],
              },
            ],
          },
        ],
      }),
    )
    fireEvent.click(button('其他'))
    await screen.findByText('春季预算')
    expect(item('共享预算')).toHaveTextContent('正式')
    expect(item('夏季预算')).toHaveTextContent('调试')
    fireEvent.click(item('春季预算'))
    expect(screen.queryByText(/插件仍可能使用/)).toBeNull()
    expect(screen.getByText(/此关联仅供定位/)).toBeVisible()
    fireEvent.click(button('← 返回清单'))
    fireEvent.click(button('筛选'))
    fireEvent.change(screen.getByRole('combobox', { name: '状态' }), { target: { value: 'protected' } })
    expect(within(grid()).queryByText('春季预算')).toBeNull()
    fireEvent.click(item('共享预算'))
    expect(screen.getByText(/插件仍可能使用/)).toBeVisible()
  })
  it('已安装、未核实或整段受阻时只可查看，行上快捷键也不能发起迁移', async () => {
    const deps = mountPanel()
    deps.integrations.mockResolvedValueOnce(
      remoteOk({
        ...report,
        sources: [
          ...report.sources.filter((source) => source.id !== 'bot'),
          {
            id: 'bot',
            label: 'DS-Bot',
            status: 'ok',
            installation: 'uninstalled',
            groups: [{ id: 'blocked', label: '预算', blocked: 'live', members: [{ ...history, movable: false }] }],
          },
        ],
      }),
    )
    fireEvent.click(button('其他'))
    await screen.findByText('春季预算')
    expect(within(grid()).getByRole('rowgroup', { name: 'QQ' })).toHaveTextContent('已安装')
    expect(within(grid()).getByRole('rowgroup', { name: 'External' })).toHaveTextContent('安装状态未核实')
    expect(within(grid()).getByRole('rowgroup', { name: 'DS-Bot' })).toHaveTextContent('已卸载')
    expect(screen.getByText(/DSH_HOME/)).toHaveTextContent(/profile/)
    expect(screen.queryByRole('button', { name: /多选|迁移整段|移入回收站/ })).toBeNull()
    for (const title of ['共享预算', '外部会话', '春季预算']) {
      fireEvent.keyDown(item(title), { key: 'x' })
      expect(screen.queryByRole('checkbox')).toBeNull()
    }
    fireEvent.click(item('春季预算'))
    await screen.findByRole('button', { name: '会话信息' })
    expect(screen.getByText(/正在运行/)).toBeVisible()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('切档保留上次读到的数量，刷新期间保留旧值，成功后可更新为零', async () => {
    const deps = mountPanel()
    await screen.findByText('回收站是空的')
    expect(button('其他')).not.toHaveAccessibleDescription()
    expect(deps.integrations).not.toHaveBeenCalled()
    fireEvent.click(button('其他'))
    await screen.findByText('春季预算')
    fireEvent.click(button('回收站'))
    expect(button('其他')).toHaveAccessibleDescription('8')
    expect(deps.integrations).toHaveBeenCalledTimes(1)
    fireEvent.click(button('其他'))
    await screen.findByText('春季预算')
    let finish = () => {}
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    deps.integrations.mockImplementationOnce(async () => {
      await pending
      return remoteOk({ ...report, sources: [] })
    })
    fireEvent.click(button('刷新'))
    expect(screen.getByRole('button', { name: /刷新/, busy: true })).toBeDisabled()
    expect(button('其他')).toHaveAccessibleDescription('8')
    await act(async () => finish())
    expect(button('其他')).toHaveAccessibleDescription('0')
    expect(deps.integrations).toHaveBeenCalledTimes(3)
  })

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
            installation: 'installed',
            groups: [{ id: 'g', label: '工作群', members: [{ ...locked, role: 'binding' }] }],
          },
          {
            id: 'instance-2',
            provider: 'dsh-im',
            label: 'dsh-im · QQ #1',
            status: 'ok',
            installation: 'installed',
            groups: [{ id: 'g-qq', label: '研发群', members: [{ ...locked, role: 'binding' }] }],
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
    expect(within(bot).getByText('旧记录').closest('[role="row"]')).toHaveFocus()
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

  it('快捷键和范围勾选以对话为单位，跳过只读关联，整段仅一颗勾选框', async () => {
    const deps = await openList()
    fireEvent.keyDown(item('旧记录'), { key: 'x' })
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.keyDown(item('春季预算'), { key: 'x' })
    expect(box('勾选整段「对话 A」')).toBeChecked()
    expect(box('勾选「DS-Bot」的可迁移对话')).toBePartiallyChecked()
    fireEvent.click(item('夏季预算'), { shiftKey: true })
    expect(within(item('旧记录')).queryByRole('checkbox')).toBeNull()
    expect(within(item('当前记录')).queryByRole('checkbox')).toBeNull()
    expect(box('勾选整段「对话 B」')).toBeChecked()
    expect(box('勾选「DS-Bot」的可迁移对话')).toBeChecked()
    expect(screen.getByText('已选 2 / 2')).toBeVisible()
    fireEvent.keyDown(item('夏季预算'), { key: 'a', ctrlKey: true })
    expect(box('勾选整段「对话 B」')).not.toBeChecked()
    fireEvent.keyDown(item('夏季预算'), { key: 'a', ctrlKey: true })
    fireEvent.keyDown(item('夏季预算'), { key: 'Delete' })
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getAllByText('history-1')).toHaveLength(1)
    expect(dialog.getAllByText('history-2')).toHaveLength(1)
    expect(dialog.getAllByText('now')).toHaveLength(1)
    expect(dialog.queryByText('shared')).toBeNull()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('当前段未定位时标明角色，确认名单只提交仍在场的历史段', async () => {
    const deps = mountPanel()
    const missing: IntegrationRowWire = {
      sessionId: 'missing-current',
      role: 'current',
      location: 'missing',
      archived: false,
      movable: false,
    }
    deps.integrations.mockResolvedValueOnce(
      remoteOk({
        ...report,
        sources: [
          {
            id: 'bot',
            provider: 'ds-bot',
            label: 'DS-Bot',
            status: 'ok',
            installation: 'uninstalled',
            groups: [{ id: 'thread', label: '预算', members: [missing, { ...history, order: 1 }] }],
          },
        ],
      }),
    )
    fireEvent.click(button('其他'))
    await screen.findByText('春季预算')
    fireEvent.click(button('迁移整段「预算」'))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByRole('list', { name: '仅供定位' })).toHaveTextContent(/当前段.*未定位/)
    expect(dialog.getByRole('list', { name: '移入回收站' })).toHaveTextContent(/历史段 #1/)
    fireEvent.click(dialog.getByRole('button', { name: '移入回收站' }))
    await waitFor(() =>
      expect(deps.applyOutcomes).toHaveBeenCalledWith('delete', ['history-1'], {
        integrationRevision: report.revision,
        integrationGroups: ['thread'],
        extraIds: [],
        ownedIds: ['history-1'],
      }),
    )
  })

  it('区分可整段迁移的导入会话和仅供查看的旧绑定', async () => {
    const deps = mountPanel()
    deps.integrations.mockResolvedValueOnce(
      remoteOk({
        ...report,
        sources: [
          {
            id: 'import',
            provider: 'dsh-chat-import',
            label: '聊天记录',
            status: 'ok',
            installation: 'uninstalled',
            groups: [{ id: 'imported', label: '预算导入', members: [{ ...history, role: 'annotation' }] }],
          },
          {
            id: 'aura',
            provider: 'dsh-aurabot',
            label: '助手',
            status: 'ok',
            installation: 'uninstalled',
            groups: [
              {
                id: 'old',
                label: '旧对话',
                blocked: 'reference',
                members: [{ ...next, role: 'annotation', movable: false }],
              },
            ],
          },
        ],
      }),
    )
    fireEvent.click(button('其他'))
    await screen.findByText('春季预算')
    expect(item('春季预算')).toHaveTextContent('导入会话')
    expect(item('夏季预算')).toHaveTextContent('旧绑定')
    expect(screen.queryByRole('button', { name: /迁移整段.*旧对话/ })).toBeNull()
    fireEvent.click(button('迁移整段「预算导入」'))
    expect(screen.getByRole('dialog')).toHaveTextContent('导入会话')
    expect(screen.getByRole('dialog')).not.toHaveTextContent('旧绑定')
  })

  it('搜索只命中一段时仍按整段确认，未归档会话一起提交，缺失和已移入的只展示定位', async () => {
    const deps = mountPanel()
    const current = { ...history, role: 'current' as const, sessionId: 'now', title: '当前记录', archived: false }
    const missing = {
      ...history,
      sessionId: 'lost',
      title: '找不到的会话',
      location: 'missing' as const,
      movable: false,
    }
    deps.integrations.mockResolvedValueOnce(
      remoteOk({
        ...report,
        sources: [
          {
            id: 'budget',
            provider: 'ds-bot',
            label: '财务助手',
            status: 'ok',
            installation: 'uninstalled',
            groups: [
              { id: 'full', label: '预算讨论', members: [history, current, missing, trashed] },
              { id: 'summer', label: '单独预算', members: [next] },
            ],
          },
        ],
      }),
    )
    fireEvent.click(button('其他'))
    await screen.findByText('春季预算')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '春季' } })
    expect(screen.queryByText('当前记录')).toBeNull()
    expect(within(item('春季预算')).queryByRole('button', { name: /迁移|移入/ })).toBeNull()
    const open = () => fireEvent.click(button('迁移整段「预算讨论」'))
    open()
    const dialog = within(screen.getByRole('dialog'))
    const targets = dialog.getByRole('list', { name: '移入回收站' })
    const untouched = dialog.getByRole('list', { name: '仅供定位' })
    expect(targets).toHaveTextContent('history-1')
    expect(targets).toHaveTextContent('当前记录')
    expect(targets).toHaveTextContent('未归档')
    expect(untouched).toHaveTextContent('lost')
    expect(untouched).toHaveTextContent('旧记录')
    expect(untouched).toHaveTextContent('回收站')
    expect(screen.getByRole('dialog')).toHaveTextContent('财务助手')
    expect(screen.getByRole('dialog')).toHaveTextContent(/索引.*冷附件.*重装.*再次清理/)
    expect(dialog.queryByText('history-2')).toBeNull()
    fireEvent.click(dialog.getByRole('button', { name: '取消' }))
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
    expect(deps.archiveDetail).not.toHaveBeenCalled()
    open()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '移入回收站' }))
    await waitFor(() => expect(deps.integrations).toHaveBeenCalledTimes(2))
    expect(deps.applyOutcomes).toHaveBeenCalledWith('delete', ['history-1', 'now'], {
      integrationRevision: report.revision,
      integrationGroups: ['full'],
      extraIds: [],
      ownedIds: ['history-1', 'now'],
    })
  })

  it('按作者账号或名称搜索来源，分组标题只显示项目名', async () => {
    const deps = mountPanel()
    const sources = report.sources.map((source) =>
      source.id === 'third' ? { ...source, provider: 'dsh-qingzhou' as const, label: 'dsh-qingzhou' } : source,
    )
    deps.integrations.mockResolvedValueOnce(remoteOk({ ...report, sources }))
    fireEvent.click(button('其他'))
    await screen.findByText('春季预算')
    for (const query of ['TsubasaKotori', '@tsubasakotori']) {
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: query } })
      expect(within(grid()).getByRole('rowgroup', { name: 'dsh-qingzhou' })).toHaveTextContent('外部会话')
      expect(screen.queryByText('春季预算')).toBeNull()
    }
  })

  it('外部日志在预览中说明迁移边界，服务端复核失败后重读并撤回已重新安装插件的迁移入口', async () => {
    const deps = mountPanel()
    const external: IntegrationRowWire = {
      ...history,
      sessionId: 'outside',
      title: '外部会话',
      location: 'external',
      role: 'external',
      projectDir: 'project-1',
      sizeBytes: 2048,
    }
    deps.integrations
      .mockResolvedValueOnce(
        remoteOk({
          ...report,
          sources: [
            {
              id: 'third',
              provider: 'dsh-qingzhou',
              label: '轻舟',
              status: 'ok',
              installation: 'uninstalled',
              groups: [{ id: 'logs', label: '外部归档', members: [external] }],
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        remoteOk({
          revision: 'b'.repeat(64),
          sources: [
            {
              id: 'third',
              provider: 'dsh-qingzhou',
              label: '轻舟',
              status: 'ok',
              installation: 'installed',
              groups: [
                { id: 'logs', label: '外部归档', blocked: 'protected', members: [{ ...external, movable: false }] },
              ],
            },
          ],
        }),
      )
    deps.applyOutcomes.mockResolvedValueOnce(remoteFail({ code: 'sessiondelete/io', message: '来源已变化' }))
    fireEvent.click(button('其他'))
    await screen.findByText('外部会话')
    multi()
    fireEvent.click(box('勾选整段「外部归档」'))
    fireEvent.click(button('预览并移入回收站…'))
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent(/原生日志目录.*索引.*冷附件/)
    expect(dialog).toHaveTextContent('2.0KB')
    expect(dialog).toHaveTextContent('project-1')
    fireEvent.click(within(dialog).getByRole('button', { name: '移入回收站' }))
    await waitFor(() => expect(item('外部会话')).toHaveTextContent('来源已变化'))
    expect(grid()).toHaveTextContent('已安装')
    expect(screen.queryByRole('button', { name: /迁移整段|移入回收站|多选|撤销/ })).toBeNull()
    expect(deps.applyOutcomes).toHaveBeenCalledWith('delete', ['outside'], {
      integrationRevision: report.revision,
      integrationGroups: ['logs'],
      extraIds: [],
      ownedIds: ['outside'],
    })
  })

  it('按来源、分组、状态、标题与 ID 筛选，计数去重，条件变化不带入隐藏勾选', async () => {
    const deps = await openList()
    expect(screen.getAllByText('共享预算')).toHaveLength(2)
    expect(screen.getByText('8 个会话')).toBeTruthy()
    expect(deps.detail).not.toHaveBeenCalled()
    expect(deps.archiveDetail).not.toHaveBeenCalled()
    multi()
    for (const name of ['共享对话', '归档库', '群聊']) {
      expect(screen.queryByRole('checkbox', { name: `勾选整段「${name}」` })).toBeNull()
    }
    fireEvent.click(box('勾选整段「对话 A」'))
    fireEvent.click(button('筛选'))
    const filter = (name: string, value: string) =>
      fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } })
    filter('来源', 'bot')
    expect(screen.getAllByText('共享预算')).toHaveLength(1)
    expect(box('勾选整段「对话 A」')).not.toBeChecked()
    const group = screen.getByRole<HTMLOptionElement>('option', { name: '对话 A' })
    filter('分组', group.value)
    expect(screen.queryByText('夏季预算')).toBeNull()
    filter('状态', 'movable')
    expect(screen.queryByText('共享预算')).toBeNull()
    expect(screen.queryByText('旧记录')).toBeNull()
    filter('状态', 'trash')
    expect(screen.getByText('旧记录')).toBeVisible()
    expect(screen.queryByRole('button', { name: /多选|迁移整段|移入回收站/ })).toBeNull()
    fireEvent.click(item('旧记录'))
    expect(await screen.findByText('仅供定位')).toBeVisible()
    expect(screen.queryByText('可整段迁移')).toBeNull()
    fireEvent.click(button('← 返回清单'))
    fireEvent.click(screen.getByRole('button', { name: /^筛选/ }))
    fireEvent.click(button('清空条件'))
    filter('状态', 'installed')
    expect(screen.getAllByText('共享预算')).toHaveLength(1)
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.queryByRole('button', { name: /多选|迁移整段|移入回收站/ })).toBeNull()
    filter('状态', 'unknown')
    expect(screen.getByText('外部会话')).toBeVisible()
    expect(screen.queryByText('夏季预算')).toBeNull()
    fireEvent.click(button('清空条件'))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'history-2' } })
    expect(screen.queryByText('春季预算')).toBeNull()
    expect(screen.getByText('夏季预算')).toBeTruthy()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '春季' } })
    expect(screen.getByText('春季预算')).toBeTruthy()
    expect(deps.integrations).toHaveBeenCalledTimes(1)
  })

  it('整批移入成功后收起多选，移除不再适用的位置筛选，保留来源并可直接核对新旧条目', async () => {
    const { deps, state } = createStatefulRemote()
    mountPanel(deps)
    await screen.findByText('回收站是空的')
    state.trash = [trashRow('entry-old', 'old')]
    fireEvent.click(button('其他'))
    await screen.findByText('春季预算')
    expect(button('回收站')).toHaveAccessibleDescription('0')
    deps.integrations.mockImplementation(async () =>
      remoteOk<IntegrationsWire>(
        state.trash.some((row) => row.sessionId === history.sessionId)
          ? {
              ...report,
              sources: [
                {
                  id: 'bot',
                  label: 'DS-Bot',
                  status: 'ok',
                  installation: 'uninstalled',
                  groups: [
                    {
                      id: 'alpha',
                      label: '对话 A',
                      blocked: 'empty',
                      trashEntryIds: ['entry-history-1', 'entry-old'],
                      members: [{ ...history, location: 'trash', entryId: 'entry-history-1', movable: false }, trashed],
                    },
                    { id: 'beta', label: '对话 B', members: [next] },
                  ],
                },
              ],
            }
          : report,
      ),
    )
    fireEvent.click(button('筛选'))
    fireEvent.change(screen.getByRole('combobox', { name: '来源' }), { target: { value: 'bot' } })
    fireEvent.change(screen.getByRole('combobox', { name: '状态' }), { target: { value: 'movable' } })
    multi()
    fireEvent.click(box('勾选整段「对话 A」'))
    fireEvent.click(button('预览并移入回收站…'))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '移入回收站' }))
    expect(await screen.findByRole('button', { name: '在回收站管理' })).toBeEnabled()
    await waitFor(() => expect(button('回收站')).toHaveAccessibleDescription('2'))
    expect(deps.list).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('combobox', { name: '来源' })).toHaveValue('bot')
    expect(screen.getByText('旧记录')).toBeVisible()
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(button('迁移整段「对话 B」')).toBeEnabled()
    fireEvent.click(button('回收站'))
    await screen.findByRole('row', { name: /entry-history-1/ })
    expect(deps.list).toHaveBeenCalledTimes(2)
  })

  it('刷新时保留仍有效的来源筛选，来源消失后展示新列表', async () => {
    const deps = await openList()
    fireEvent.click(button('筛选'))
    const source = () => screen.getByRole('combobox', { name: '来源' })
    fireEvent.change(source(), { target: { value: 'qq' } })
    expect(screen.getByText('共 1 个命中会话')).toBeInTheDocument()
    fireEvent.click(button('刷新'))
    expect(await screen.findByRole('button', { name: '刷新' })).toHaveAccessibleDescription('已刷新')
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
    fireEvent.change(screen.getByRole('combobox', { name: '来源' }), { target: { value: 'bot' } })
    fireEvent.click(item('共享预算'))
    fireEvent.click(button('查看全部关联'))
    expect(screen.getAllByText('共享预算')).toHaveLength(2)
    expect(screen.getByText(/当前绑定/)).toBeTruthy()
    expect(screen.getByText('共 1 个命中会话')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '预览并移入回收站…' })).toBeNull()
    expect(deps.integrations).toHaveBeenCalledTimes(1)
  })

  it('长对话首页只有缺失段时仍能从标题迁移，单个缺失段与仅命中缺失段的筛选不能发起移入', async () => {
    const deps = mountPanel()
    const notes = Array.from({ length: 176 }, (_, i) => ({
      ...history,
      sessionId: `lost-${i}`,
      title: `遗留段 ${i}`,
      hasSegmentNote: true as const,
      location: 'missing' as const,
      movable: false,
    }))
    deps.integrations.mockResolvedValueOnce(
      remoteOk({
        revision: report.revision,
        sources: [
          {
            id: 'ds-bot',
            provider: 'ds-bot',
            label: 'DS-Bot',
            installation: 'uninstalled',
            status: 'ok',
            groups: [
              { id: 'first', label: '对话 A', members: [next] },
              { id: 'middle', label: '对话 B', members: [{ ...next, sessionId: 'mid', title: '中间段' }] },
              { id: 'thread', label: '长对话', members: [...notes, history] },
            ],
          },
        ],
      }),
    )
    fireEvent.click(button('其他'))
    await screen.findByText('遗留段 0')
    expect(screen.queryByText('春季预算')).toBeNull()
    fireEvent.keyDown(item('遗留段 0'), { key: 'x' })
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.click(button('迁移整段「长对话」'))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByRole('list', { name: '移入回收站' })).toHaveTextContent('春季预算')
    expect(dialog.getByRole('list', { name: '仅供定位' })).toHaveTextContent('lost-175')
    fireEvent.click(dialog.getByRole('button', { name: '取消' }))
    multi()
    fireEvent.click(box('勾选整段「对话 A」'))
    fireEvent.click(box('勾选整段「长对话」'), { shiftKey: true })
    expect(box('勾选整段「对话 B」')).toBeChecked()
    expect(box('勾选整段「长对话」')).toBeChecked()
    fireEvent.click(box('全选可见的可迁移对话'))
    expect(box('勾选整段「长对话」')).not.toBeChecked()
    fireEvent.click(box('全选可见的可迁移对话'))
    expect(box('勾选整段「长对话」')).toBeChecked()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '遗留段' } })
    expect(screen.queryByRole('button', { name: /多选|迁移整段/ })).toBeNull()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('选择长对话会带上尚未展开的会话，重复关联只确认一次', async () => {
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
        sources: [
          {
            id: 'long',
            label: 'DS-Bot',
            installation: 'uninstalled',
            status: 'ok',
            groups: [{ id: 'thread', label: '长对话', members }],
          },
        ],
      }),
    )
    fireEvent.click(button('其他'))
    await screen.findByText('春季预算')
    expect(screen.getAllByText('春季预算')).toHaveLength(1)
    expect(screen.queryByText('会话片段 189')).toBeNull()
    multi()
    fireEvent.click(box('全选可见的可迁移对话'))
    expect(box('勾选整段「长对话」')).toBeChecked()
    fireEvent.click(button('预览并移入回收站…'))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getAllByText('history-1')).toHaveLength(1)
    expect(dialog.getByText('part-189')).toBeVisible()
    fireEvent.click(dialog.getByRole('button', { name: '取消' }))
    fireEvent.click(screen.getByRole('button', { name: /^显示更多/ }))
    expect(item('会话片段 189')).toHaveAttribute('aria-selected', 'true')
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('按对话筛选后插件全选只迁移命中的整段对话，同名来源只显示一次', async () => {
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
            installation: 'uninstalled',
            groups: [
              { id: 'thread', label: '预算讨论', members: [history, next, history] },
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
    fireEvent.change(screen.getByRole('combobox', { name: '分组' }), {
      target: { value: screen.getByRole<HTMLOptionElement>('option', { name: /预算讨论$/ }).value },
    })
    multi()
    const group = box('勾选「DS-Bot」的可迁移对话')
    fireEvent.click(group)
    expect(box('勾选整段「预算讨论」')).toBeChecked()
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
      remoteOk({
        revision: report.revision,
        sources: [{ id: 'batch', label: 'DS-Bot', status: 'ok', installation: 'uninstalled', groups }],
      }),
    )
    fireEvent.click(button('其他'))
    await screen.findByText('记录 0')
    fireEvent.click(button('筛选'))
    const menu = screen.getByRole<HTMLSelectElement>('combobox', { name: '分组' })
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
    fireEvent.click(box('勾选整段「对话 A」'))
    fireEvent.click(button('预览并移入回收站…'))
    act(() => getDefaultClientScene().archiveRevisions.invalidate())
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByRole('button', { name: '移入回收站' }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(dialog.getByRole('button', { name: '取消' }))
    expect(box('勾选整段「对话 A」')).toBeDisabled()
    expect(button('退出多选')).toBeEnabled()
    expect(button('预览「春季预算」')).toBeEnabled()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
    fireEvent.click(button('刷新'))
    await waitFor(() => expect(box('勾选整段「对话 A」')).toBeEnabled())
    expect(button('预览「春季预算」')).toBeEnabled()
    expect(box('勾选整段「对话 A」')).not.toBeChecked()
  })

  it('写入期间只显示本次移入的进度、挡住连点，重读失败时不再展示旧名单', async () => {
    let finish = () => {}
    const writeReady = new Promise<void>((resolve) => {
      finish = resolve
    })
    const deps = await openList(createFakeRemote({ memory: { writeReady } }))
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
    fireEvent.click(box('勾选整段「对话 A」'))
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
    const deps = await openList(
      createFakeRemote({
        memory: {
          outcome: (action, id, state) => {
            if (action !== 'delete') return outcomeOf(action, id, state)
            return id === history.sessionId
              ? ok('delete', id, trashRow('entry-' + id, id))
              : failed('delete', id, '位置已变化')
          },
        },
      }),
    )
    multi()
    fireEvent.click(box('全选可见的可迁移对话'))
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
    expect(deps.applyOutcomes).toHaveBeenCalledWith('delete', ['history-1', 'history-2', 'now'], {
      integrationRevision: report.revision,
      integrationGroups: ['alpha', 'beta'],
      extraIds: [],
      ownedIds: ['history-1', 'history-2', 'now'],
    })
    expect(await screen.findAllByText(/· 位置已变化/)).toHaveLength(2)
    await waitFor(() => expect(button('回收站')).toHaveAccessibleDescription('1'))
    fireEvent.click(button('撤销'))
    await waitFor(() =>
      expect(deps.applyOutcomes).toHaveBeenLastCalledWith('restore', ['entry-history-1'], undoGuard('entry-history-1')),
    )
    await screen.findByText(/会话状态已变化/)
    expect(box('勾选整段「对话 A」')).toBeDisabled()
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
          sources: [
            ...report.sources,
            { id: 'old', label: 'Legacy', status: 'unsupported', installation: 'unknown', groups: [] },
          ],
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
