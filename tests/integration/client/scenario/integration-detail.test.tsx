import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode } from 'react'
import { expect, it } from 'vitest'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import type { IntegrationDetailWire, IntegrationRowWire } from '../../../../src/shared/wire.js'
import { createFakeRemote, remoteFail, remoteOk } from '../../../client/support/fake-remote.js'
import { installWidthObserver } from '../../../client/support/observe-width.js'
import { pick } from '../../../support/fixture.js'

const live: IntegrationRowWire = {
  sessionId: 'now',
  title: '正在交谈',
  role: 'current',
  location: 'session',
  readKey: 'a'.repeat(64),
  archived: false,
  movable: false,
  reason: 'protected',
}
const file: IntegrationRowWire = {
  sessionId: 'outside',
  title: '离线记录',
  role: 'external',
  location: 'external',
  readKey: 'b'.repeat(64),
  archived: false,
  movable: false,
  reason: 'unavailable',
}
function body(sessionId: string, text: string, cursor: number | null = null): IntegrationDetailWire {
  const id = String(cursor ?? 0)
  return {
    sessionId,
    source: sessionId === live.sessionId ? 'session' : 'external',
    cwd: 'project',
    createdAt: 1,
    lastActivity: 5,
    logTitle: '',
    models: ['example-model'],
    turnCount: 1,
    userMessageCount: 1,
    assistantMessageCount: 0,
    toolCallCount: 0,
    injectedCount: 0,
    blocks: [{ kind: 'user', id, time: 3, text, truncated: false, attachments: [] }],
    prompts: [{ id, at: 3, preview: text }],
    olderCursor: cursor,
  }
}

function open(members: IntegrationRowWire[], wide = true, strict = false) {
  const observer = installWidthObserver()
  getDefaultClientScene().capabilities.applyProbe({ warm: true, integrations: true })
  const deps = createFakeRemote()
  deps.integrations.mockResolvedValue(
    remoteOk({
      revision: 'c'.repeat(64),
      sources: [
        {
          id: 'demo',
          label: 'Example',
          status: 'ok',
          installation: members.some((row) => row.movable) ? 'uninstalled' : 'installed',
          groups: [{ id: 'g', label: 'Test', members }],
        },
      ],
    }),
  )
  const panel = <TrashPanel deps={deps} />
  render(strict ? <StrictMode>{panel}</StrictMode> : panel)
  act(() => observer.pump(wide ? 1200 : 580))
  fireEvent.click(screen.getByRole('button', { name: '其他' }))
  return deps
}
const button = (name: string) => screen.getByRole('button', { name })

it('受保护的宿主会话和独立归档按点击读，切行取消旧请求，共用正文、会话信息与补页', async () => {
  const deps = open([live, file])
  let finish = () => {}
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  let request: AbortSignal | undefined
  deps.integrationDetail
    .mockImplementationOnce(async (id, _key, _before, signal) => {
      request = signal
      await pending
      return remoteOk(body(id, '迟到的旧正文'))
    })
    .mockImplementation(async (id, key, before) => {
      if (id === live.sessionId) return remoteOk(body(id, '当前宿主正文'))
      expect(key).toBe(file.readKey)
      return remoteOk(before === undefined ? body(id, '归档末页', 1) : body(id, '归档前页'))
    })
  const first = await screen.findByRole('row', { name: /正在交谈/ })
  expect(deps.integrationDetail).not.toHaveBeenCalled()
  fireEvent.click(first)
  expect(deps.integrationDetail).toHaveBeenCalledWith('now', live.readKey, undefined, expect.any(AbortSignal))
  fireEvent.click(screen.getByRole('row', { name: /离线记录/ }))
  expect(request?.aborted).toBe(true)
  await screen.findByText('归档末页')
  await act(async () => finish())
  expect(screen.queryByText('迟到的旧正文')).toBeNull()
  fireEvent.click(button('加载更早'))
  await screen.findByText('归档前页')
  expect(deps.integrationDetail).toHaveBeenLastCalledWith('outside', file.readKey, 1, expect.any(AbortSignal))
  expect(screen.getByText('归档末页')).toBeVisible()
  fireEvent.click(first)
  await screen.findByText('当前宿主正文')
  fireEvent.click(button('会话信息'))
  const info = within(screen.getByRole('dialog'))
  expect(info.getByText('now')).toBeVisible()
  expect(info.queryByText('随归档父会话查看')).toBeNull()
  expect(screen.queryByRole('button', { name: '移入回收站' })).toBeNull()
  expect(deps.archiveDetail).not.toHaveBeenCalled()
  expect(deps.applyOutcomes).not.toHaveBeenCalled()
})

it('同插件的同 ID 归档按副本分别查看，单份失败可重试，返回时仍落在原行', async () => {
  const deps = open(
    [
      { ...file, location: 'conflict', order: 1 },
      { ...file, location: 'conflict', readKey: 'd'.repeat(64), order: 2 },
    ],
    false,
  )
  deps.integrationDetail
    .mockResolvedValueOnce(remoteFail({ code: 'sessiondelete/io', message: '日志读失败' }))
    .mockImplementation(async (id, key) => remoteOk(body(id, key === file.readKey ? '第一份' : '第二份')))
  const copies = await screen.findAllByRole('row', { name: /离线记录/ })
  expect(copies).toHaveLength(2)
  fireEvent.click(pick(copies, 1))
  await screen.findByText('日志读失败')
  fireEvent.click(button('重试'))
  await screen.findByText('第二份')
  fireEvent.click(button('← 返回清单'))
  await waitFor(() => expect(pick(screen.getAllByRole('row', { name: /离线记录/ }), 1)).toHaveFocus())
  fireEvent.click(pick(screen.getAllByRole('row', { name: /离线记录/ }), 0))
  await screen.findByText('第一份')
  expect(screen.queryByText('第二份')).toBeNull()
  expect(deps.applyOutcomes).not.toHaveBeenCalled()
})

it('归档版本变化时禁用写操作，其他来源仍能单击和多选预览', async () => {
  const archived: IntegrationRowWire = {
    ...live,
    sessionId: 'archived',
    title: '已归档',
    role: 'history',
    readKey: 'd'.repeat(64),
    archived: true,
    movable: true,
    reason: undefined,
  }
  const deps = open([archived, file])
  deps.integrationDetail.mockImplementation(async (id) =>
    remoteOk(body(id, id === 'outside' ? '独立文本' : '受保护的历史')),
  )
  const standalone = await screen.findByRole('row', { name: /离线记录/ })
  act(() => getDefaultClientScene().archiveRevisions.invalidate())
  expect(button('迁移整段「Test」')).toBeDisabled()
  fireEvent.click(standalone)
  await screen.findByText('独立文本')
  fireEvent.click(button('刷新'))
  await waitFor(() => expect(button('多选')).toBeEnabled())
  fireEvent.click(button('多选'))
  act(() => getDefaultClientScene().trashRevisions.invalidate())
  expect(screen.getByRole('checkbox', { name: '勾选整段「Test」' })).toBeDisabled()
  fireEvent.click(button('预览「已归档」'))
  await screen.findByText('受保护的历史')
  expect(deps.applyOutcomes).not.toHaveBeenCalled()
})

it('宿主和插件各有同 ID 原文时，清单和预览明确注明所读来源', async () => {
  const deps = open([
    { ...live, title: '同名', location: 'conflict', readSource: 'session' },
    { ...file, title: '同名', sessionId: live.sessionId, location: 'conflict', readSource: 'external' },
  ])
  deps.integrationDetail.mockImplementation(async (id, key) =>
    remoteOk(key === live.readKey ? body(id, '宿主正文') : { ...body(id, '归档副本正文'), source: 'external' }),
  )
  fireEvent.click(await screen.findByRole('row', { name: /同名.*宿主会话/ }))
  await screen.findByText('宿主正文')
  fireEvent.click(screen.getByRole('row', { name: /同名.*外部目录/ }))
  await screen.findByText('归档副本正文')
  expect(screen.queryByText('宿主正文')).toBeNull()
  expect(screen.getByText('外部目录')).toBeVisible()
  expect(screen.getByText('位置冲突')).toBeVisible()
  expect(screen.queryByRole('button', { name: '移入回收站' })).toBeNull()
})

it('严格模式重挂详情后丢弃已取消的首读，正常显示新请求的结果', async () => {
  const deps = open([live], true, true)
  deps.integrationDetail.mockImplementation(async (id, _key, _before, signal) => {
    await Promise.resolve()
    return signal?.aborted
      ? remoteFail({ code: 'sessiondelete/io', message: '首读已取消' })
      : remoteOk(body(id, '重挂后可读'))
  })
  fireEvent.click(await screen.findByRole('row', { name: /正在交谈/ }))
  await screen.findByText('重挂后可读')
  expect(screen.queryByText('首读已取消')).toBeNull()
})

it('只在读到正文后为无标题的副本补名，可按标题搜索，刷新后不复用旧来源的标题', async () => {
  const deps = open([
    { ...file, title: '', location: 'conflict', order: 1 },
    { ...file, title: '', location: 'conflict', readKey: 'f'.repeat(64), order: 2 },
  ])
  deps.integrationDetail.mockResolvedValue(remoteOk({ ...body('outside', '正文已读'), logTitle: '异地归档复盘' }))
  const rows = await screen.findAllByRole('row', { name: /未命名/ })
  expect(rows).toHaveLength(2)
  fireEvent.click(pick(rows, 0))
  await screen.findByText('正文已读')
  expect(await screen.findByRole('row', { name: /异地归档复盘/ })).toBeVisible()
  expect(screen.getByRole('row', { name: /未命名/ })).toBeVisible()
  const query = screen.getByRole('searchbox')
  fireEvent.change(query, { target: { value: '归档复盘' } })
  expect(screen.getByRole('row', { name: /异地归档复盘/ })).toBeVisible()
  expect(screen.queryByRole('row', { name: /未命名/ })).toBeNull()
  expect(deps.integrationDetail).toHaveBeenCalledTimes(1)
  fireEvent.change(query, { target: { value: '' } })
  fireEvent.click(button('刷新'))
  await waitFor(() => expect(screen.getAllByRole('row', { name: /未命名/ })).toHaveLength(2))
  expect(deps.integrationDetail).toHaveBeenCalledTimes(1)
})
