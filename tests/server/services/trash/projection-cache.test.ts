/**
 * 孤儿投影缓存（`src/server/services/trash/projection-cache.ts`）。
 *
 * 钉住四条判据：
 * - 保护面是「语料/持久化 ∪ 清册行 ∪ 回收站目录」，id 按 bare 归一（`session-x` 与 `x` 同一个会话）；
 * - 语料缺席或读不出、持久化服务在场但列表读不出、或缓存读面不可用 ⇒ 抛 io，不折成 0 条；
 * - 清理用同一条判据现扫（raw 行 + 目录名，不对账、不改写清册），只删扫描那一刻仍无会话痕迹的记录；
 *   删除失败回 `{removed:0, failed:N}`；
 * - 永久删除的逐会话收尾只删这一条，失败只 warning，不翻删除。
 */
import { describe, expect, it, vi } from 'vitest'
import { makeEntryId } from '../../../../src/server/services/trash/entry.js'
import type { TrashEntry } from '../../../../src/server/services/trash/entry.js'
import { TRASH_DIR_NAME } from '../../../../src/shared/wire.js'
import {
  cleanProjectionCacheOrphans,
  dropDeletedSessionCache,
  reportProjectionCacheOrphans,
} from '../../../../src/server/services/trash/projection-cache.js'
import { createLogWorld, failureOf, trashEntry } from '../../../support/world.js'

/** 这一份用例不关心调用顺序：只要世界，不要调用日志。 */
function makeWorld(over: Omit<Parameters<typeof createLogWorld>[0], 'logMethods'>) {
  return createLogWorld({ ...over, logMethods: [] })
}

const HOME = '/h'
const TRASH_ROOT = `${HOME}/${TRASH_DIR_NAME}`

const entry = (sessionId: string): TrashEntry => trashEntry(makeEntryId(1, sessionId), { sessionId })

/** 一条会话身份（语料保护面）。 */
const identity = (sessionId: string) => ({
  sessionId,
  projectDir: '--p--',
  subagent: false,
  createdAt: 1,
})

describe('孤儿投影缓存 · 报告', () => {
  it('保护面 = 语料 ∪ 清册行 ∪ 回收站目录；缓存是 `session-` 写法、保护面是 bare 写法时归一后仍算在册', async () => {
    const rows = [entry('in-trash-bare')]
    const unindexed = makeEntryId(2, 'unindexed-bare')
    const { deps } = makeWorld({
      seed: rows,
      corpus: [identity('live-bare')],
      // 语料看不见的持久化会话（例如冷无 cwd）也要保护：持久化列表是第二条保护面。
      sizes: { 'persisted-bare': 1 },
      // 缓存一律 `session-` 前缀；语料 / 清册行 / 持久化 / 目录名全用 bare 写法：
      // 去掉 `bareSessionId` 归一（任一侧）这五条都会变成孤儿。
      projectionCache: [
        'session-live-bare',
        'session-persisted-bare',
        'session-in-trash-bare',
        'session-unindexed-bare',
        'session-orphan',
      ],
      fs: { dirs: (p: string) => (p === TRASH_ROOT ? [unindexed] : []) },
    })

    await expect(reportProjectionCacheOrphans(deps, rows)).resolves.toEqual({ count: 1 })
  })

  it('手工目录的段是宿主编码段：保护前反解回原始 id，不把 `~XXXX` 当身份', async () => {
    // 清册里没有行、语料也看不见：只剩目录名这条保护面。宿主把原始 id `a~b` 落成 `a~007Eb`，
    // 缓存键是原始 `a~b`——不反解就会把这条缓存误报成孤儿。
    const unindexed = makeEntryId(4, 'a~007Eb')
    const { deps } = makeWorld({
      seed: [],
      corpus: [],
      projectionCache: ['a~b', 'orphan'],
      fs: { dirs: (p: string) => (p === TRASH_ROOT ? [unindexed] : []) },
    })

    await expect(reportProjectionCacheOrphans(deps, [])).resolves.toEqual({ count: 1 })
  })

  it('历史原始目录名含字面转义串 ⇒ 原始 id 与解码 id 的缓存都受保护，真正孤儿照报', async () => {
    // 存量条目目录段原样是原始 id `session-a~0041`；按新规则解码会得到 `session-aA`。
    // 无法判断是哪一代 ⇒ 两个候选都保护；不相关的缓存仍按孤儿报。
    const legacy = makeEntryId(5, 'session-a~0041')
    const { deps } = makeWorld({
      seed: [],
      corpus: [],
      projectionCache: ['session-a~0041', 'session-aA', 'session-orphan'],
      fs: { dirs: (p: string) => (p === TRASH_ROOT ? [legacy] : []) },
    })

    await expect(reportProjectionCacheOrphans(deps, [])).resolves.toEqual({ count: 1 })
  })

  it('歧义历史目录名对应缓存不会被清理调用带走，真正孤儿正常清掉', async () => {
    const legacy = makeEntryId(5, 'session-a~0041')
    const { deps } = makeWorld({
      seed: [],
      corpus: [],
      projectionCache: ['session-a~0041', 'session-aA', 'session-orphan'],
      dropProjectionCache: (ids) => ids.length,
      fs: { dirs: (p: string) => (p === TRASH_ROOT ? [legacy] : []) },
    })

    await expect(cleanProjectionCacheOrphans(deps, [])).resolves.toEqual({ removed: 1, failed: 0 })
    expect(deps.host.dropProjectionCache).toHaveBeenCalledWith(['session-orphan'])
  })

  it('语料缺席 ⇒ io：活体只有语料看得见，持久化列表不是全集，不拿它当唯一真相', async () => {
    // 就算持久化列表能读，它也只覆盖磁盘持久化：没落盘的活体会话的缓存会被误报成孤儿删掉。
    const { deps } = makeWorld({
      seed: [],
      sizes: { 'session-persisted': 1 },
      projectionCache: ['session-persisted', 'session-orphan'],
    })
    const error = await failureOf(reportProjectionCacheOrphans(deps, []))
    expect(error).toMatchObject({ code: 'sessiondelete/io' })
    expect(error.message).toMatch(/语料/)
  })

  it('语料与持久化都读不出 ⇒ io，不拿 0 条冒充"没有孤儿"', async () => {
    const missing = makeWorld({
      seed: [],
      persistedSizesAvailable: false,
      projectionCache: ['a'],
    })
    const error = await failureOf(reportProjectionCacheOrphans(missing.deps, []))
    expect(error).toMatchObject({ code: 'sessiondelete/io' })
    expect(error.message).toMatch(/语料/)
  })

  it('持久化服务在场但列表读不出 ⇒ io（可能有语料看不见的 persisted-only 会话）', async () => {
    const { deps } = makeWorld({
      seed: [],
      corpus: [identity('session-live')],
      persistedSizesAvailable: false,
      persistenceMounted: true,
      projectionCache: ['session-live', 'session-orphan'],
    })
    const error = await failureOf(reportProjectionCacheOrphans(deps, []))
    expect(error).toMatchObject({ code: 'sessiondelete/io' })
    expect(error.message).toMatch(/持久化/)
  })

  it('持久化服务确实缺席 ⇒ 没有 persisted-only 会话，语料仍是完整保护面', async () => {
    const { deps } = makeWorld({
      seed: [],
      corpus: [identity('session-live')],
      persistedSizesAvailable: false,
      persistenceMounted: false,
      projectionCache: ['session-live', 'session-orphan'],
    })
    await expect(reportProjectionCacheOrphans(deps, [])).resolves.toEqual({ count: 1 })
  })

  it('投影缓存域不可用 ⇒ io（服务缺席也不算空报告）', async () => {
    const { deps } = makeWorld({
      seed: [],
      corpus: [],
      projectionCacheAvailable: false,
    })
    const error = await failureOf(reportProjectionCacheOrphans(deps, []))
    expect(error).toMatchObject({ code: 'sessiondelete/io' })
    expect(error.message).toMatch(/投影缓存/)
  })

  it('回收站目录读不出 ⇒ 报告与清理都回 io，不误删缓存', async () => {
    const { deps } = makeWorld({
      seed: [],
      corpus: [],
      projectionCache: ['session-orphan'],
      fs: {
        dirs: (p: string) => {
          if (p === TRASH_ROOT) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
          return []
        },
      },
    })

    const reportError = await failureOf(reportProjectionCacheOrphans(deps, []))
    expect(reportError).toMatchObject({ code: 'sessiondelete/io' })
    expect(reportError.message).toMatch(/回收站目录/)

    const cleanError = await failureOf(cleanProjectionCacheOrphans(deps, []))
    expect(cleanError).toMatchObject({ code: 'sessiondelete/io' })
    expect(deps.host.dropProjectionCache).not.toHaveBeenCalled()
  })
})

describe('孤儿投影缓存 · 清理', () => {
  it('不改写清册：用调用方交来的 raw 行 + 目录名保护幽灵行', async () => {
    const rows = [entry('session-kept')]
    const { deps } = makeWorld({
      seed: rows,
      corpus: [identity('session-live')],
      projectionCache: ['session-live', 'session-orphan-a', 'session-orphan-b'],
      dropProjectionCache: (ids) => ids.length,
    })

    const receipt = await cleanProjectionCacheOrphans(deps, rows)

    expect(receipt).toEqual({ removed: 2, failed: 0 })
    expect(deps.host.dropProjectionCache).toHaveBeenCalledWith(['session-orphan-a', 'session-orphan-b'])
  })

  it('行在、目录不在的幽灵行是保护面：报告与清理都不删它的缓存，也不摘行', async () => {
    const ghost = entry('session-ghost')
    const { deps, manifest } = makeWorld({
      seed: [ghost],
      corpus: [],
      projectionCache: ['session-ghost'],
      fs: { dirs: () => [] },
    })
    const remove = vi.spyOn(manifest, 'remove')

    await expect(reportProjectionCacheOrphans(deps, [ghost])).resolves.toEqual({ count: 0 })
    await expect(cleanProjectionCacheOrphans(deps, [ghost])).resolves.toEqual({ removed: 0, failed: 0 })
    expect(deps.host.dropProjectionCache).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    remove.mockRestore()
  })

  it('一条孤儿都没有 ⇒ 不发删除调用，回零', async () => {
    const { deps } = makeWorld({
      seed: [],
      corpus: [identity('session-live')],
      projectionCache: ['session-live'],
    })
    await expect(cleanProjectionCacheOrphans(deps, [])).resolves.toEqual({ removed: 0, failed: 0 })
    expect(deps.host.dropProjectionCache).not.toHaveBeenCalled()
  })

  it('删除整批失败 ⇒ {removed:0, failed:N}，不抛成顶层失败（清完重查以真实剩余量为准）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { deps } = makeWorld({
      seed: [],
      corpus: [],
      projectionCache: ['a', 'b'],
      dropProjectionCache: () => {
        throw new Error('domain boom')
      },
    })

    await expect(cleanProjectionCacheOrphans(deps, [])).resolves.toEqual({ removed: 0, failed: 2 })
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('永久删除的逐会话收尾', () => {
  it('只删这一条会话的缓存；失败只 warning，不把已完成的删除翻成失败', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ok = makeWorld({
      seed: [],
      corpus: [],
      projectionCache: ['session-a'],
      dropProjectionCache: (ids) => ids.length,
    })
    await dropDeletedSessionCache(ok.deps, 'session-a')
    expect(ok.host.dropProjectionCache).toHaveBeenCalledWith(['session-a', 'a'])

    const failing = makeWorld({
      seed: [],
      corpus: [],
      projectionCache: ['session-a'],
      dropProjectionCache: () => {
        throw new Error('boom')
      },
    })
    await expect(dropDeletedSessionCache(failing.deps, 'session-a')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
