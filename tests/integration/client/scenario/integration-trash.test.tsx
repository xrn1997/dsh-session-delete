/** 「其他」里的整段对话回到回收站：重读核对后，仅替换勾选。 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import type { IntegrationsWire } from '../../../../src/shared/wire.js'
import { listOk, createStatefulRemote, outcomeOf, remoteFail, remoteOk } from '../../../client/support/fake-remote.js'
import { installWidthObserver } from '../../../client/support/observe-width.js'
import { ok, trashRow } from '../../../client/support/outcomes.js'

const old = trashRow('旧条目', 'before')
const recent = trashRow('刚迁入的条目', 'after')
const other = trashRow('无关条目', 'other')
const segmentNotes = { groupId: 'alpha', label: '对话 A', revision: 'c'.repeat(64), count: 189, bytes: 2048 }
const report: IntegrationsWire = {
  revision: 'a'.repeat(64),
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
          trashEntryIds: [old.id, recent.id],
          members: [
            ...[old, recent].map((row) => ({
              sessionId: row.sessionId,
              entryId: row.id,
              title: row.title,
              location: 'trash' as const,
              role: 'history' as const,
              archived: true,
              movable: false,
            })),
            { sessionId: 'lost', location: 'missing', role: 'history', archived: false, movable: false },
          ],
        },
      ],
    },
  ],
}
const button = (name: string) => screen.getByRole('button', { name })

async function openConversations({ width = 1200, withNotes = false } = {}) {
  const scene = getDefaultClientScene()
  scene.capabilities.applyProbe({ warm: true, integrations: true })
  const { deps, state } = createStatefulRemote({
    trash: [other, old],
    integrations: report,
    outcome: (action, id, current) =>
      action === 'purge' && id === old.id && withNotes
        ? ok('purge', id, { removed: 1, freedBytes: 28, segmentNotes })
        : outcomeOf(action, id, current),
  })
  const observer = installWidthObserver()
  render(<TrashPanel deps={deps} />)
  act(() => observer.pump(width))
  await screen.findByRole('row', { name: /无关条目/ })
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '无关' } })
  // 在另一处刚完成迁移，当前回收站面板还保留旧清单。
  state.trash = [other, old, recent]
  fireEvent.click(button('其他'))
  await screen.findByRole('row', { name: /刚迁入的条目/ })
  return { deps, state }
}

describe('整段对话在回收站管理', () => {
  it('窄屏从其他对话跳回时收起旧详情，退出多选后仍选中已核对的首条', async () => {
    getDefaultClientScene().capabilities.applyProbe({ warm: true, integrations: true })
    const { deps, state } = createStatefulRemote({ trash: [other], integrations: report })
    const observer = installWidthObserver()
    render(<TrashPanel deps={deps} />)
    act(() => observer.pump(360))
    fireEvent.click(await screen.findByRole('row', { name: /无关条目/ }))
    await waitFor(() => expect(deps.detail).toHaveBeenCalled())
    state.trash = [other, recent, old]
    fireEvent.click(button('其他'))
    fireEvent.click(await screen.findByRole('button', { name: '在回收站管理' }))
    expect(await screen.findByRole('checkbox', { name: /旧条目/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /刚迁入的条目/ })).toBeChecked()
    fireEvent.click(button('退出多选'))
    expect(await screen.findByRole('row', { name: /旧条目/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('row', { name: /无关条目/ })).toHaveAttribute('aria-selected', 'false')
  })

  it('会话彻底删除后单独确认摘要，取消不写盘，仍可回「其他」按整组清理', async () => {
    const { deps } = await openConversations({ withNotes: true })
    fireEvent.click(button('在回收站管理'))
    fireEvent.click(await screen.findByRole('button', { name: '彻底删除 2 条' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '彻底删除' }))
    const dialog = await screen.findByRole('dialog', { name: /DS-Bot.*摘要/ })
    expect(dialog).toHaveTextContent('189')
    expect(dialog).toHaveTextContent('对话 A')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(deps.cleanSegmentNotes).not.toHaveBeenCalled()
    const source = {
      provider: 'ds-bot' as const,
      id: 'ds-bot',
      label: 'DS-Bot',
      status: 'ok' as const,
      installation: 'uninstalled' as const,
    }
    const notesReport = remoteOk<IntegrationsWire>({
      revision: report.revision,
      sources: [
        {
          ...source,
          groups: [
            {
              id: 'alpha',
              label: '对话 A',
              blocked: 'empty',
              segmentNotes,
              members: [
                {
                  sessionId: 'lost',
                  location: 'missing',
                  role: 'history',
                  archived: false,
                  movable: false,
                  hasSegmentNote: true,
                },
                { sessionId: 'now', location: 'missing', role: 'current', archived: false, movable: false },
              ],
            },
          ],
        },
      ],
    })
    deps.integrations.mockResolvedValue(notesReport)
    fireEvent.click(button('其他'))
    fireEvent.click(await screen.findByRole('button', { name: /清理摘要/ }))
    act(() => getDefaultClientScene().archiveRevisions.invalidate())
    const stale = within(screen.getByRole('dialog'))
    expect(stale.getByRole('button', { name: '永久删除摘要' })).toBeDisabled()
    fireEvent.click(stale.getByRole('button', { name: '取消' }))
    fireEvent.click(button('刷新'))
    await waitFor(() => expect(button('清理摘要')).toBeEnabled())
    fireEvent.click(button('清理摘要'))
    expect(deps.cleanSegmentNotes).not.toHaveBeenCalled()
    deps.cleanSegmentNotes.mockImplementation(async () => {
      deps.integrations.mockResolvedValue(remoteOk({ revision: report.revision, sources: [{ ...source, groups: [] }] }))
      return remoteOk({ removed: 189, freedBytes: 2048 })
    })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '永久删除摘要' }))
    await waitFor(() => expect(deps.cleanSegmentNotes).toHaveBeenCalledWith('alpha', segmentNotes.revision))
    await screen.findByText(/已清理.*189.*摘要/)
    await waitFor(() => expect(screen.queryByRole('button', { name: /清理摘要/ })).toBeNull())
    expect(deps.applyOutcomes).toHaveBeenCalledTimes(1)
  })
  it('彻底删除后重读清册期间离开回收站，不在新页签弹出迟到的摘要确认', async () => {
    const { deps, state } = await openConversations({ withNotes: true })
    fireEvent.click(button('在回收站管理'))
    fireEvent.click(await screen.findByRole('button', { name: '彻底删除 2 条' }))
    let finish = () => {}
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    deps.list.mockImplementationOnce(async () => {
      await pending
      return listOk(state.trash)
    })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '彻底删除' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(button('其他'))
    await screen.findByRole('row', { name: /刚迁入的条目/ })
    await act(async () => {
      finish()
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(deps.cleanSegmentNotes).not.toHaveBeenCalled()
  })
  it('旧清册为空时，管理入口只打开核实过的条目，忽略新版清册排第一的无关条目', async () => {
    const scene = getDefaultClientScene()
    scene.capabilities.applyProbe({ warm: true, integrations: true })
    const { deps, state } = createStatefulRemote({ integrations: report })
    const observer = installWidthObserver()
    render(<TrashPanel deps={deps} />)
    act(() => observer.pump(1200))
    await screen.findByText('回收站是空的')
    state.trash = [other, old, recent]
    fireEvent.click(button('其他'))
    fireEvent.click(await screen.findByRole('button', { name: '在回收站管理' }))
    await screen.findByRole('button', { name: '显示全部' })
    expect(screen.getByRole('row', { name: /旧条目/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByText('无关条目')).toBeNull()
  })
  it('先重读再清检索并勾选新旧条目，手动确认后才按普通批量操作提交', async () => {
    const { deps } = await openConversations()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '旧条目' } })
    fireEvent.click(button('在回收站管理'))
    await screen.findByRole('button', { name: '显示全部' })
    expect(deps.list).toHaveBeenCalledTimes(2)
    expect(button('回收站')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('searchbox')).toHaveValue('')
    expect(screen.getByRole('checkbox', { name: /旧条目/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /刚迁入的条目/ })).toBeChecked()
    expect(screen.queryByRole('checkbox', { name: /无关条目/ })).toBeNull()
    expect(button('恢复 2 条')).toBeEnabled()
    expect(deps.purgeSelection).not.toHaveBeenCalled()
    fireEvent.click(button('彻底删除 2 条'))
    const confirm = within(screen.getByRole('dialog'))
    expect(confirm.queryByText(other.title)).toBeNull()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
    fireEvent.click(confirm.getByRole('button', { name: '彻底删除' }))
    await waitFor(() =>
      expect(deps.applyOutcomes).toHaveBeenCalledWith('purge', [old.id, recent.id], {
        purgeRevisions: [old.purgeRevision, recent.purgeRevision],
      }),
    )
    expect(deps.emptyTrash).not.toHaveBeenCalled()
    expect(await screen.findByRole('row', { name: /无关条目/ })).toBeVisible()
    expect(screen.queryByRole('row', { name: /刚迁入的条目/ })).toBeNull()
    expect(screen.queryByRole('row', { name: /旧条目/ })).toBeNull()
  })

  it.each([
    ['缺了一项', [old, other]],
    ['条目指向其他会话', [old, { ...recent, sessionId: 'different' }]],
    ['变为子会话', [old, { ...recent, parentEntryId: old.id }]],
    ['多出子会话', [old, { ...recent, subagentCount: 1 }]],
    ['发现遗留子会话', [old, { ...recent, strandedSubagents: 1 }]],
  ] as const)('回收站%s时留在原档，不勾选部分名单', async (_reason, rows) => {
    const { deps, state } = await openConversations()
    state.trash = [...rows]
    fireEvent.click(button('在回收站管理'))
    expect(await screen.findByRole('alert')).toHaveTextContent(/未勾选/)
    expect(button('其他')).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(button('回收站'))
    expect(screen.queryByRole('button', { name: '显示全部' })).toBeNull()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('窄屏重读失败可重试，成功后先显示勾选清单', async () => {
    const { deps } = await openConversations({ width: 360 })
    deps.list.mockResolvedValueOnce(remoteFail({ code: 'sessiondelete/io', message: '暂时无法读取清册' }))
    fireEvent.click(button('在回收站管理'))
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法读取清册')
    fireEvent.click(button('在回收站管理'))
    await screen.findByRole('button', { name: '显示全部' })
    expect(screen.getByRole('checkbox', { name: /刚迁入的条目/ })).toBeChecked()
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })

  it('核对时切档，迟到的清单不会强制跳转', async () => {
    const { deps, state } = await openConversations()
    let finish = () => {}
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    deps.list.mockImplementationOnce(async () => {
      await pending
      return listOk(state.trash)
    })
    fireEvent.click(button('在回收站管理'))
    expect(button('在回收站管理')).toBeDisabled()
    fireEvent.click(button('归档'))
    await act(async () => {
      finish()
    })
    expect(button('归档')).toHaveAttribute('aria-pressed', 'true')
    expect(deps.applyOutcomes).not.toHaveBeenCalled()
  })
})
