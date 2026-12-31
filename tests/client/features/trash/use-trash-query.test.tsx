/**
 * 清册读数的**编排**（`use-trash-query.ts`）。
 *
 * 这一份直接测 hook，而不是绕过它去测面板：最新票、读不到不折成空态、附件回执的拼句与清空的那枚闸，
 * 此前只能"整块渲染面板 + 造一个远程假件"才够得着，现在它们是这个 module 的 interface。
 *
 * 无主子会话的检查/清理**不在这一面**：那是回收站面板「孤儿会话」档的手动动作（`use-maintenance.ts`）。
 * 这里只钉"面板这一侧一次都不自动扫"——挂载读、写后重读与清空都不碰 `/orphans`。
 */
import { undoGuard } from '../../support/fixtures.js'
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { rowsOf, useTrashQuery } from '../../../../src/client/features/trash/use-trash-query.js'
import type { BusyGate } from '../../../../src/client/features/write/busy-gate.js'
import { zhTranslate } from '../../../../src/client/lib/copy.js'
import type { TrashEntryLike } from '../../../../src/client/api/remote.js'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import { publishUndoNotice, useUndoNotice } from '../../../../src/client/state/undo-notices.js'
import { listOk, createFakeRemote, remoteFail, remoteOk, type FakeRemote } from '../../support/fake-remote.js'
import { pick } from '../../../support/fixture.js'

import { trashRow } from '../../support/fixtures.js'

const rows: TrashEntryLike[] = [trashRow()]

function deps(over: Partial<FakeRemote> = {}): FakeRemote {
  return createFakeRemote({
    list: vi.fn(async () => listOk(rows)),
    emptyTrash: vi.fn(async () => remoteOk({ removed: 1, freedBytes: 1 })),
    ...over,
  })
}

/** 闸的本体与形状住 `src/client/features/write/busy-gate.ts`；这里只借它的 `around` 签名搭替身。 */
type Around = BusyGate['around']

/** 这类编排测试不关心渲染期的禁用：替身直接放行。 */
const passThrough: Around = async <T,>(task: () => Promise<T>) => ({ kind: 'ran', value: await task() })

function mount(over: Partial<FakeRemote> = {}, around: Around = passThrough) {
  const d = deps(over)
  const view = renderHook(() => useTrashQuery({ deps: d, t: zhTranslate, gate: { busy: false, around } }))
  return { d, ...view }
}

describe('取数编排 · 清单状态窄读', () => {
  it('只有 ready 交出行集；loading / unknown 交 null（未知不是空，空态是 ready([])）', () => {
    expect(rowsOf({ status: 'loading' })).toBeNull()
    expect(rowsOf({ status: 'unknown', failure: '清单坏了' })).toBeNull()
    expect(rowsOf({ status: 'ready', revision: null, rows: [] })).toEqual([])
    expect(rowsOf({ status: 'ready', revision: null, rows })).toEqual(rows)
  })
})

describe('取数编排 · 首帧快照', () => {
  it('挂载时有快照 ⇒ 首帧就是 ready 的旧行，并标 refreshing', () => {
    getDefaultClientScene().snapshot.reloadSucceeded(rows)
    const { result } = mount()
    expect(result.current.list).toMatchObject({ status: 'ready', rows })
    expect(result.current.refreshing).toBe(true)
  })

  it('重读失败丢掉快照并落 unknown', async () => {
    getDefaultClientScene().snapshot.reloadSucceeded(rows)
    const { result } = mount({
      list: vi.fn(async () => remoteFail({ code: 'sessiondelete/io', message: '清单坏了' })),
    })
    await act(async () => {
      await result.current.reload()
    })
    expect(result.current.list).toEqual({ status: 'unknown', failure: '清单坏了' })
    expect(getDefaultClientScene().snapshot.read()).toBeNull()
  })
})

describe('取数编排 · 最新票', () => {
  it('后发的读数先落地、先发的后落地 ⇒ 先发的那份不盖掉新的', async () => {
    const resolvers: Array<(value: ReturnType<typeof listOk>) => void> = []
    const list = vi.fn(
      () =>
        new Promise<ReturnType<typeof listOk>>((resolve) => {
          resolvers.push((value) => resolve(value))
        }),
    )
    const { result } = mount({ list: list })
    let first: Promise<unknown> | undefined
    let second: Promise<unknown> | undefined
    act(() => {
      first = result.current.reload()
      second = result.current.reload()
    })
    const fresh = [{ ...pick(rows, 0), id: 'fresh' }]
    await act(async () => {
      pick(resolvers, 1)(listOk(fresh))
      await second
    })
    await act(async () => {
      pick(resolvers, 0)(listOk(rows))
      await first
    })
    expect(result.current.list).toMatchObject({ status: 'ready', rows: fresh })
  })

  it('读不到 ⇒ 清单进 unknown、原文进 failure（"读不到"与"空的"是两件事）', async () => {
    const { result } = mount({
      list: vi.fn(async () => remoteFail({ code: 'sessiondelete/io', message: '清单损坏' })),
    })
    await act(async () => {
      await result.current.reload()
    })
    expect(result.current.list).toEqual({ status: 'unknown', failure: '清单损坏' })
  })
})

// issue #8 第 3 条：刷新链曾经押在「deps 对象引用稳定」的隐式契约上——调用方逐渲染传新
// deps 字面量就会形成「refresh → setList → 重渲 → reload 身份变 → effect 再 refresh」的环。
// 契约根治：hook 内部 ref 归一，返回的回调身份恒稳、调用时读最新 deps。

// 孤儿会话的检查/清理已迁进回收站面板的「孤儿会话」档（手动触发）：主清单不再自动扫，
// 也不再有自己的孤儿读面。这一条钉的是"面板这一侧真的不再开口"——任何一次挂载读、写后读或清空
// 都不许顺手打 `/orphans`（否则又回到"用户没点却在扫"的老状态）。

describe('取数编排 · 附件清理读数上屏', () => {
  // 附件清理是**上一趟写的后果**，不是清单状态：清单重读读不出它，只能从聚合回执里取。
  // 跳过（skipped）说的是"这一轮部分或整体没敢清"，与 failed（逐文件真出错）分开说。
  it('清空的聚合回执带 skipped ⇒ 原句上屏（removed=0 说整轮没清）', async () => {
    const { result } = mount({
      emptyTrash: vi.fn(async () =>
        remoteOk({
          removed: 1,
          freedBytes: 1,
          attachments: { removed: 0, freedBytes: 0, failed: 0, skipped: '候选日志读不出' },
        }),
      ),
    })
    await act(async () => {
      await result.current.emptyTrash(rows, 'l'.repeat(43))
    })
    expect(result.current.writeNotice).toBe('附件未清理：候选日志读不出')
  })

  it('这一趟附件全清干净（或没有读数）⇒ 旧提示一起收掉', async () => {
    let stats: {
      removed: number
      freedBytes: number
      attachments?: { removed: number; freedBytes: number; failed: number; skipped?: string }
    } = {
      removed: 1,
      freedBytes: 1,
      attachments: { removed: 0, freedBytes: 0, failed: 3 },
    }
    const { result } = mount({ emptyTrash: vi.fn(async () => remoteOk(stats)) })
    await act(async () => {
      await result.current.emptyTrash(rows, 'l'.repeat(43))
    })
    expect(result.current.writeNotice).toBe('已删除会话，但 3 个附件未能清理')

    stats = { removed: 1, freedBytes: 1 }
    await act(async () => {
      await result.current.emptyTrash(rows, 'l'.repeat(43))
    })
    expect(result.current.writeNotice).toBeNull()
  })

  // 写失败 = 这一趟没拿到回执：不能断言附件清没清，上一条的读数也不许继续顶着"最近一次写"的位置。
})

describe('取数编排 · 清空走注入的闸', () => {
  it('emptyTrash 的请求与清单重读都在闸里跑：先开闸、再发请求、最后关闸', async () => {
    const order: string[] = []
    const wrap: Around = async <T,>(task: () => Promise<T>) => {
      order.push('gate:enter')
      const value = await task().finally(() => {
        order.push('gate:leave')
      })
      return { kind: 'ran', value }
    }
    const { result } = mount(
      {
        list: vi.fn(async () => {
          order.push('list')
          return listOk(rows)
        }),
        emptyTrash: vi.fn(async () => {
          order.push('empty')
          return remoteOk({ removed: 1, freedBytes: 1 })
        }),
      },
      wrap,
    )

    await act(async () => {
      await result.current.emptyTrash(rows, 'l'.repeat(43))
    })
    // 若请求在 around 之外发、或重读没被包进去，这个序都会对不上。
    expect(order).toEqual(['gate:enter', 'empty', 'list', 'gate:leave'])
    expect(result.current.list).toMatchObject({ status: 'ready', rows })
  })

  it('忙时拦截清空，保留清单与附件提示', async () => {
    // `false` 说的是「跑过、没清成」；挡回来的那趟什么都没跑，调用方要能把两者分开（否则会收框、丢账本）。
    const blocked: Around = async () => ({ kind: 'blocked' })
    const { d, result } = mount({}, blocked)
    await act(async () => {
      await result.current.reload()
    })
    const beforeList = result.current.list
    const beforeNotice = result.current.writeNotice
    await act(async () => {
      expect(await result.current.emptyTrash(rows, 'l'.repeat(43))).toEqual({ kind: 'blocked' })
    })
    expect(d.emptyTrash).not.toHaveBeenCalled()
    expect(result.current.list).toBe(beforeList)
    expect(result.current.writeNotice).toBe(beforeNotice)
  })
})

describe('取数编排 · 清空与撤销横幅', () => {
  // 横幅的现场在场景里：setup 每例换新场景，别让上一个用例的发布混进来。

  it('清空成功：指向发起时在场条目的横幅收掉——落点全没了，留着就是一条注定失败的「撤销」', async () => {
    publishUndoNotice({ ...undoGuard('a'), entryId: 'a', title: 'A' })
    const notice = renderHook(() => useUndoNotice())
    // 先确认现场真的挂着：否则「收掉了」可能只是从没挂上过。
    expect(notice.result.current?.kind).toBe('one')
    const { result } = mount()
    // 真实入口只在清单已读到时才给「清空」；先读一次，发起时名单才是 [a]。
    await act(async () => {
      await result.current.reload()
    })

    await act(async () => {
      expect(await result.current.emptyTrash(rows, 'l'.repeat(43))).toEqual({ kind: 'ran', value: true })
    })
    expect(notice.result.current).toBeNull()
  })
})
