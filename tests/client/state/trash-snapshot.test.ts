/** 检查跨挂载的清单和详情保留、按组失效与容量。首帧渲染在面板场景验证。 */
import { beforeEach, describe, expect, it } from 'vitest'
import { DETAIL_LEDGER_LIMIT } from '../../../src/client/state/detail-ledger.js'
import { createTrashSnapshotScene } from '../../../src/client/state/trash-snapshot.js'
import type { TrashDetailLike, TrashEntryLike } from '../../../src/client/api/remote.js'

import { trashRow } from '../support/fixtures.js'

const A: TrashEntryLike = trashRow()
const B: TrashEntryLike = { ...A, id: 'b', sessionId: 'session-b', title: 'B' }

function detailOf(entryId: string): TrashDetailLike {
  return {
    entryId,
    cwd: '',
    createdAt: 0,
    lastActivity: 0,
    logTitle: '',
    models: [],
    turnCount: 0,
    userMessageCount: 0,
    assistantMessageCount: 0,
    toolCallCount: 0,
    injectedCount: 0,
    blocks: [],
    olderCursor: null,
  }
}

describe('首帧快照', () => {
  let ledger: ReturnType<typeof createTrashSnapshotScene>
  beforeEach(() => {
    ledger = createTrashSnapshotScene()
  })

  it('没有写过 ⇒ null', () => {
    expect(ledger.read()).toBeNull()
  })

  it('写 rows / selection / detail 后能读回；rows 修剪已不在的选中与详情', () => {
    ledger.reloadSucceeded([A, B])
    ledger.noteSelection('b')
    ledger.writeDetail('b', detailOf('b'))

    const snapshot = ledger.read()
    expect(snapshot?.rows.map((row) => row.id)).toEqual(['a', 'b'])
    expect(snapshot?.selectedId).toBe('b')
    expect(snapshot?.details.get('b')?.entryId).toBe('b')

    // 别处恢复了 b：下一次成功读数只带回 a，快照不许继续留着 b 的选中与详情。
    ledger.reloadSucceeded([A])
    const pruned = ledger.read()
    expect(pruned?.rows.map((row) => row.id)).toEqual(['a'])
    expect(pruned?.selectedId).toBeNull()
    expect(pruned?.details.has('b')).toBe(false)
  })

  it('详情账本先于清单落账也能读到；下一份清单只修剪清单里消失的顶部条目', () => {
    ledger.writeDetail('a', detailOf('a'))
    ledger.writeDetail('kid', detailOf('kid'))
    expect(ledger.readDetail('a')?.entryId).toBe('a')

    ledger.reloadSucceeded([A])
    expect(ledger.readDetail('a')?.entryId).toBe('a')
    expect(ledger.readDetail('kid')?.entryId).toBe('kid')

    ledger.reloadSucceeded([B])
    expect(ledger.readDetail('a')).toBeUndefined()
    // 孩子从不在清单行里，重读清单不许把它误删。
    expect(ledger.readDetail('kid')?.entryId).toBe('kid')
  })

  it('恢复或删掉一组后，新入站的同名子会话不能读到旧正文，其他组不受影响', () => {
    const kid = trashRow({ id: 'kid', parentEntryId: A.id })
    ledger.reloadSucceeded([A, B])
    ledger.trackChild(A.id, kid.id)
    ledger.writeDetail(kid.id, detailOf(kid.id))
    ledger.writeDetail(B.id, detailOf(B.id))
    ledger.writeSucceeded([A.id])
    ledger.reloadSucceeded([{ ...A, purgeRevision: 'n'.repeat(43) }, B])
    expect(ledger.readDetail(kid.id)).toBeUndefined()
    expect(ledger.readDetail(B.id)).toMatchObject({ entryId: B.id })
  })

  it('rowGone 只丢一条；clear 之后回到 null', () => {
    ledger.reloadSucceeded([A])
    ledger.writeDetail('a', detailOf('a'))
    ledger.rowGone('a')
    expect(ledger.read()?.details.size).toBe(0)

    ledger.reloadFailed()
    expect(ledger.read()).toBeNull()
  })

  it('emptiedTrash 只丢详情账本：清空回收站成功后的空清单快照原样留着', () => {
    // `emptyTrash` 已经重读并写下过空清单；整份 clear 会把这份成功读数也丢掉，
    // 下次挂载又从「正在读回收站…」起画（首帧快照要消灭的正是这帧闪）。
    ledger.reloadSucceeded([])
    ledger.writeDetail('kid', detailOf('kid'))
    ledger.emptiedTrash()

    expect(ledger.read()?.rows).toEqual([])
    expect(ledger.readDetail('kid')).toBeUndefined()
    expect(ledger.read()?.details.size).toBe(0)
  })

  it('没有快照时选中写不进去：它只更新既有快照，不凭空造一份', () => {
    ledger.noteSelection('a')
    expect(ledger.read()).toBeNull()
  })

  it('写出去的是副本：调用方改自己的数组不会改快照', () => {
    const rows = [A]
    ledger.reloadSucceeded(rows)
    rows.push(B)
    expect(ledger.read()?.rows).toHaveLength(1)
  })

  it('写时复制：先前读到的 details 引用不会被后来的写入改动', () => {
    ledger.reloadSucceeded([A])
    ledger.writeDetail('a', detailOf('a'))
    const before = ledger.read()?.details
    ledger.writeDetail('b', detailOf('b'))
    ledger.rowGone('a')
    expect(before?.has('a')).toBe(true)
    expect(before?.has('b')).toBe(false)
    expect(ledger.read()?.details.has('b')).toBe(true)
  })

  it('缓存满后优先淘汰最久未写入的详情，刚更新的详情保留', () => {
    for (let i = 0; i < DETAIL_LEDGER_LIMIT; i += 1) ledger.writeDetail(`d${i}`, detailOf(`d${i}`))
    ledger.writeDetail('d0', detailOf('d0'))
    ledger.writeDetail('new', detailOf('new'))
    expect(ledger.readDetail('d0')).toBeDefined()
    expect(ledger.readDetail('d1')).toBeUndefined()
    expect(ledger.readDetail('new')?.entryId).toBe('new')
  })
})
