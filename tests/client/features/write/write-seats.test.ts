import { undoGuard } from '../../support/fixtures.js'
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { getDefaultClientScene } from '../../../../src/client/scene.js'
import { zhTranslate } from '../../../../src/client/lib/copy.js'
import { useBusyGate, type BusyGate } from '../../../../src/client/features/write/busy-gate.js'
import {
  deleteSessionFromMenu,
  deleteSessionsFromBatch,
  moveSessionsFromMaintenance,
  purgeFromPanel,
  restoreFromPanel,
  restoreFromUndo,
  unarchiveFromArchiveTab,
} from '../../../../src/client/features/write/write-seats.js'
import type { ApplyOutcome } from '../../../../src/shared/wire.js'
import { must } from '../../../support/fixture.js'
import { applyDeps, createFakeRemote, remoteFail, remoteOk } from '../../support/fake-remote.js'
import { deleteOutcomes, outcomes, purgeOutcomes, restoreOutcomes, trashRow } from '../../support/outcomes.js'

const gate: BusyGate = { busy: false, around: async (task) => ({ kind: 'ran', value: await task() }) }
const reply = (items: ApplyOutcome[]) => applyDeps(async () => remoteOk(items))
const offline = remoteFail({ code: 'sessiondelete/io', message: '通道断了' })
const notice = () => must(getDefaultClientScene().undo.read(), '撤销横幅')

/** 宿主只提供当前选择和已就绪的会话摘要。主视图记忆、撤销与详情缓存都用同一份场景。 */
function openWorkspace(sessionId: string) {
  let selected: string | undefined = sessionId
  const workspace = {
    selection: { getSnapshot: () => ({ sessionId: selected }) },
    sessions: { list: { getSnapshot: () => ({ byId: { [sessionId]: {} } }) } },
    clearMain() {
      selected = undefined
    },
    openSession(id: string) {
      selected = id
    },
  }
  getDefaultClientScene().mainView.bind({
    slots: { inject: vi.fn(), register: vi.fn() },
    get: (name) => (name === 'uiWorkspace' ? workspace : undefined),
  })
  return () => selected
}

function cacheDetails(...ids: string[]) {
  const { snapshot } = getDefaultClientScene()
  for (const entryId of ids)
    snapshot.writeDetail(entryId, {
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
    })
}

function rowFailures(...ids: string[]) {
  let rows = new Map(ids.map((id) => [id, '旧失败']))
  return {
    read: () => rows,
    clear(targets: readonly string[]) {
      for (const id of targets) rows.delete(id)
    },
    set(next: ReadonlyMap<string, string>) {
      rows = new Map(next)
    },
  }
}

describe('移入回收站', () => {
  it.for(['普通', '归档'])('从菜单移入%s会话，撤销后重开主视图并清除缓存', async (kind) => {
    const { trashRevisions, undo, snapshot } = getDefaultClientScene()
    const wasArchived = kind === '归档'
    const selected = openWorkspace('s1')
    const row = { ...trashRow('e1', 's1'), wasArchived }
    const deps = reply(outcomes('delete', ['s1'], { s1: { value: row } }))
    const moving = deleteSessionFromMenu(deps, { sessionId: 's1', title: '标题' }, gate)
    expect(selected()).toBe('s1')
    expect(undo.read()).toBeNull()
    expect(await moving).toEqual({ kind: 'ran', value: null })
    expect(selected()).toBeUndefined()
    expect(trashRevisions.read()).toBe(1)
    expect(notice()).toMatchObject({ kind: 'one', entryId: 'e1', title: '标题', archived: wasArchived })

    cacheDetails('e1')
    const restore = vi.fn(async () => remoteOk(outcomes('restore', ['e1'], { e1: { value: row } })))
    await restoreFromUndo(applyDeps(restore), notice(), zhTranslate, getDefaultClientScene())
    expect(restore).toHaveBeenCalledWith('restore', ['e1'], { undoRevisions: [row.undoRevision] })
    expect(selected()).toBe('s1')
    expect(undo.read()).toBeNull()
    expect(snapshot.readDetail('e1')).toBeUndefined()
    expect(trashRevisions.read()).toBe(2)
  })

  it('单条移入缺少落地条目时保留主视图，也不显示可撤销的成功提示', async () => {
    const selected = openWorkspace('s1')
    const result = await deleteSessionFromMenu(
      reply(outcomes('delete', ['s1'])),
      { sessionId: 's1', title: '标题' },
      gate,
    )
    expect(result.kind).toBe('ran')
    if (result.kind === 'ran') expect(result.value).toContain('单条动作回了幂等空值')
    expect(selected()).toBe('s1')
    expect(getDefaultClientScene().undo.read()).toBeNull()
  })

  it('批量移入按首次出现的顺序请求，随组带走的子会话计入成功数，只有落地条目能撤销', async () => {
    const selected = openWorkspace('failed')
    const items = outcomes('delete', ['parent', 'child', 'failed'], {
      parent: { value: { ...trashRow('e1', 'parent'), wasArchived: true } },
      child: { value: null },
      failed: { message: '删不动' },
    })
    const apply = vi.fn(async () => remoteOk(items))
    const result = await deleteSessionsFromBatch(applyDeps(apply), ['parent', 'child', 'parent', 'failed'], gate)
    expect(apply).toHaveBeenCalledWith('delete', ['parent', 'child', 'failed'])
    expect(result).toEqual({ kind: 'ran', value: new Map([['failed', '删不动']]) })
    expect(selected()).toBe('failed')
    expect(notice()).toMatchObject({
      kind: 'batch',
      entryIds: ['e1'],
      n: 2,
      archived: true,
      partialFailure: { count: 1, reasons: '删不动' },
    })
  })

  it.for([
    { kind: '通道失败', response: offline, revision: 0 },
    { kind: '逐条全失败', response: remoteOk(deleteOutcomes(['s1'], ['s1'], '通道断了')), revision: 1 },
  ])('批量移入$kind，刷新时失败已可见，旧成功横幅不遮挡原因', async ({ response, revision }) => {
    const { undo, trashRevisions } = getDefaultClientScene()
    undo.publishOne({ ...undoGuard('old'), entryId: 'old', title: '上一次' })
    const previous = notice()
    const selected = openWorkspace('s1')
    const refresh = vi.fn(() => {
      expect(undo.read()).toBeNull()
      expect(renderHook(() => undo.useFailure()).result.current?.failure).toBe('通道断了')
    })
    const moving = deleteSessionsFromBatch(
      applyDeps(async () => response),
      ['s1'],
      gate,
      undefined,
      refresh,
    )
    expect(undo.read()).toBe(previous)
    expect(await moving).toEqual({ kind: 'ran', value: new Map([['s1', '通道断了']]) })
    expect(refresh).toHaveBeenCalled()
    expect(selected()).toBe('s1')
    expect(trashRevisions.read()).toBe(revision)
  })

  it.for(['立即', '分块结束后'])('维护移入选择%s更新清单，均关闭主视图且不发布撤销', async (timing) => {
    const { undo, trashRevisions } = getDefaultClientScene()
    const deferInvalidate = timing === '分块结束后'
    const selected = openWorkspace('s1')
    const refresh = vi.fn()
    const result = await moveSessionsFromMaintenance(reply(deleteOutcomes(['s1'])), ['s1'], refresh, {
      deferInvalidate,
    })
    expect(result).toMatchObject({ ok: true })
    expect(refresh).toHaveBeenCalledWith(result)
    expect(selected()).toBeUndefined()
    expect(undo.read()).toBeNull()
    expect(trashRevisions.read()).toBe(deferInvalidate ? 0 : 1)
  })
})

describe('撤销结果归属', () => {
  it('请求失败时在原横幅显示原因，详情仍可查看', async () => {
    const { undo, snapshot } = getDefaultClientScene()
    undo.publishOne({ ...undoGuard('e1'), entryId: 'e1', title: '标题' })
    cacheDetails('e1')
    await restoreFromUndo(
      applyDeps(async () => offline),
      notice(),
      zhTranslate,
      getDefaultClientScene(),
    )
    expect(notice()).toMatchObject({ kind: 'one', entryId: 'e1', failure: '通道断了' })
    expect(snapshot.readDetail('e1')).toBeDefined()
  })

  it('部分失败只清除已恢复条目的详情，唯一失败原因留在批量横幅', async () => {
    const { undo, snapshot } = getDefaultClientScene()
    const entryIds = ['e1', 'e2']
    undo.publishBatch({ ...undoGuard(...entryIds), entryIds, n: 2 })
    cacheDetails(...entryIds)
    await restoreFromUndo(
      reply(restoreOutcomes(entryIds, ['e2'], '正在运行')),
      notice(),
      zhTranslate,
      getDefaultClientScene(),
    )
    expect(snapshot.readDetail('e1')).toBeUndefined()
    expect(snapshot.readDetail('e2')).toBeDefined()
    expect(notice()).toMatchObject({ kind: 'batch', entryIds, failure: '正在运行' })
  })

  it('多条撤销失败时分别计数，相同原因只显示一次', async () => {
    const entryIds = ['e1', 'e2', 'e3']
    getDefaultClientScene().undo.publishBatch({ ...undoGuard(...entryIds), entryIds, n: entryIds.length })
    const items = outcomes('restore', entryIds, {
      e1: { message: '正在运行' },
      e2: { message: '项目目录不在' },
      e3: { message: '正在运行' },
    })
    await restoreFromUndo(reply(items), notice(), zhTranslate, getDefaultClientScene())
    expect(notice().failure).toBe(zhTranslate('undo.failedBatch', { n: 3, reasons: '正在运行 · 项目目录不在' }))
  })

  it.for(['成功', '失败'])('旧撤销请求迟到的%s回执不能清除或改写新横幅', async (status) => {
    const { undo } = getDefaultClientScene()
    const success = status === '成功'
    undo.publishOne({ ...undoGuard('e1'), entryId: 'e1', title: '旧标题' })
    const deps = success ? reply(restoreOutcomes(['e1'])) : applyDeps(async () => offline)
    const restoring = restoreFromUndo(deps, notice(), zhTranslate, getDefaultClientScene())
    undo.publishOne({ ...undoGuard('e2'), entryId: 'e2', title: '新标题' })
    const fresh = notice()
    await restoring
    expect(undo.read()).toBe(fresh)
    expect(renderHook(() => undo.useFailure()).result.current?.failure).toBe(success ? undefined : '通道断了')
  })
})

describe('面板写入', () => {
  it('恢复成功和同批带走的行均失效，面板恢复后不再自动抢回主视图', async () => {
    const { undo, snapshot, mainView } = getDefaultClientScene()
    const selected = openWorkspace('s2')
    mainView.afterDelete(['s2'])
    const ids = ['e1', 'e2', 'e3']
    const entries = [trashRow('e1', 's1'), trashRow('e2', 's2'), trashRow('e3', 's3')]
    cacheDetails(...ids)
    undo.publishOne({ ...undoGuard('e2'), entryId: 'e2', title: '随组恢复' })
    const items = outcomes('restore', ids, {
      e1: { value: trashRow('e1', 's1') },
      e2: { value: null },
      e3: { message: '目录不在' },
    })
    const refreshAfterWrite = vi.fn(async () => {
      expect(snapshot.readDetail('e1')).toBeUndefined()
      expect(snapshot.readDetail('e2')).toBeUndefined()
      expect(snapshot.readDetail('e3')).toBeDefined()
    })
    const result = await restoreFromPanel({
      deps: reply(items),
      ids,
      entries,
      gate,
      writeSucceeded: snapshot.writeSucceeded.bind(snapshot),
      refreshAfterWrite,
    })
    expect(refreshAfterWrite).toHaveBeenCalledWith(expect.objectContaining({ ok: true }))
    expect(result).toMatchObject({ kind: 'ran', value: { ok: true, failures: new Map([['e3', '目录不在']]) } })
    expect(undo.read()).toBeNull()
    expect(selected()).toBeUndefined()
    mainView.afterRestore(['s2'])
    expect(selected()).toBeUndefined()
  })

  it('恢复通道失败保留横幅和详情，重读结束后各行仍能看到失败原因', async () => {
    const { undo, snapshot } = getDefaultClientScene()
    const ids = ['e1', 'e2']
    undo.publishBatch({ ...undoGuard(...ids), entryIds: ids, n: 2 })
    const original = notice()
    cacheDetails(...ids)
    const failureSink = rowFailures(...ids)
    const deps = applyDeps(async () => {
      expect(failureSink.read().size).toBe(0)
      return offline
    })
    const refreshAfterWrite = vi.fn(async () => {
      expect(failureSink.read().size).toBe(0)
    })
    const result = await restoreFromPanel({
      deps,
      ids,
      gate,
      entries: null,
      refreshAfterWrite,
      writeSucceeded: snapshot.writeSucceeded.bind(snapshot),
      failureSink,
    })
    expect(result).toMatchObject({ kind: 'ran', value: { ok: false } })
    expect(refreshAfterWrite).toHaveBeenCalledWith(expect.objectContaining({ ok: false }))
    expect(failureSink.read()).toEqual(
      new Map([
        ['e1', '通道断了'],
        ['e2', '通道断了'],
      ]),
    )
    expect(undo.read()).toBe(original)
    for (const id of ids) expect(snapshot.readDetail(id)).toBeDefined()
  })

  it.for(['成功', '拒绝', '缺少回执'])('彻底删除%s，只有确认删除才清除详情和撤销', async (kind) => {
    const { undo, snapshot } = getDefaultClientScene()
    undo.publishOne({ ...undoGuard('e1'), entryId: 'e1', title: '标题' })
    cacheDetails('e1')
    const failures = rowFailures('e1')
    const items = kind === '缺少回执' ? [] : purgeOutcomes(['e1'], kind === '拒绝' ? ['e1'] : [], '目录不在')
    const result = await purgeFromPanel({
      deps: reply(items),
      entries: [trashRow('e1', 's1')],
      gate,
      writeSucceeded: snapshot.writeSucceeded.bind(snapshot),
      refreshAfterWrite: async () => {},
      failureSink: failures,
    })
    expect(result.kind).toBe('ran')
    if (kind === '成功') {
      expect(undo.read()).toBeNull()
      expect(snapshot.readDetail('e1')).toBeUndefined()
      expect(failures.read().size).toBe(0)
    } else {
      expect(notice()).toMatchObject({ entryId: 'e1' })
      expect(snapshot.readDetail('e1')).toBeDefined()
      expect(failures.read().get('e1')).toContain(kind === '拒绝' ? '目录不在' : 'purge e1')
    }
  })

  it('解除归档尚在刷新时，同一闸上的五种操作都不再提交，旧失败只清涉及的行', async () => {
    const { undo, snapshot, trashRevisions } = getDefaultClientScene()
    const deps = createFakeRemote()
    const { result } = renderHook(useBusyGate)
    const failureSink = rowFailures('s1', 's2')
    undo.publishOne({ ...undoGuard('e1'), entryId: 'e1', title: '标题' })
    const original = notice()
    cacheDetails('e1')
    const refresh = vi.fn(async () => {
      const busy = result.current
      const panel = {
        deps,
        gate: busy,
        ids: ['e1'],
        refreshAfterWrite: async () => {},
        writeSucceeded: snapshot.writeSucceeded.bind(snapshot),
      }
      const blocked = { kind: 'blocked' }
      expect(await deleteSessionsFromBatch(deps, ['s1', 's1'], busy, failureSink)).toEqual(blocked)
      expect(await deleteSessionFromMenu(deps, { sessionId: 's1', title: '标题' }, busy)).toEqual(blocked)
      expect(await purgeFromPanel({ ...panel, entries: [trashRow('e1', 's1')] })).toEqual(blocked)
      expect(await restoreFromPanel({ ...panel, entries: null })).toEqual(blocked)
      expect(await unarchiveFromArchiveTab({ deps, gate: busy, ids: ['s1'], refresh: () => {} })).toEqual(blocked)
    })
    await act(async () => {
      await unarchiveFromArchiveTab({ deps, gate: result.current, ids: ['s1'], refresh })
    })
    expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ ok: true, action: 'unarchive' }))
    expect(deps.applyOutcomes).toHaveBeenCalledExactlyOnceWith('unarchive', ['s1'])
    expect(failureSink.read()).toEqual(new Map([['s2', '旧失败']]))
    expect(undo.read()).toBe(original)
    expect(snapshot.readDetail('e1')).toBeDefined()
    expect(trashRevisions.read()).toBe(0)
    expect(result.current.busy).toBe(false)
  })
})
