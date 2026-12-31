import { expect, it } from 'vitest'
import { archiveRow } from '../client/support/fixtures.js'
import { failed, trashRow } from '../client/support/outcomes.js'
import { createMemoryRemote, outcomeOf } from './memory-remote.js'

it('部分恢复只移除成功行，回执保留清册中实际的会话身份', async () => {
  const a = trashRow('a', 'first')
  const b = trashRow('b', 'second')
  const { remote } = createMemoryRemote({
    trash: [a, b],
    outcome: (action, id, state) => (id === 'b' ? failed(action, id, 'busy') : outcomeOf(action, id, state)),
  })
  const reply = await remote.applyOutcomes('restore', ['a', 'b'])
  expect(await remote.list()).toMatchObject({ ok: true, value: { rows: [b] } })
  expect(reply).toMatchObject({
    ok: true,
    value: [
      { id: 'a', ok: true, value: { sessionId: 'first' } },
      { id: 'b', ok: false, error: { message: 'busy' } },
    ],
  })
})

it('归档会话移入后按回执恢复，归档身份和标题保持一致', async () => {
  const row = archiveRow('session-a', { title: '归档标题' })
  const { remote } = createMemoryRemote({ archive: [row] })
  const result = await remote.applyOutcomes('delete', [row.sessionId])
  const receipt = result.ok && result.value[0]
  if (!receipt || !receipt.ok || receipt.action !== 'delete' || !receipt.value) throw new Error('缺少移入回执')
  const { id } = receipt.value
  expect(await remote.archiveList()).toMatchObject({ value: { rows: [] } })
  expect(await remote.list()).toMatchObject({
    value: { rows: [{ id, sessionId: row.sessionId, wasArchived: true, title: row.title }] },
  })
  await remote.applyOutcomes('restore', [id])
  expect(await remote.list()).toMatchObject({ value: { rows: [] } })
  expect(await remote.archiveList()).toMatchObject({ value: { rows: [row] } })
})
