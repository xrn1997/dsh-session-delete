import zlib from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { makeEntryId, parseEntryId, sessionDirOf } from '../../../../src/server/services/trash/entry.js'
import { createTrashLedger } from '../../../../src/server/services/trash/ledger.js'
import { createMemoryManifest } from '../../../support/memory-manifest.js'
import { createFakeFs } from '../../../support/fake-deps.js'
import { trashEntry } from '../../../support/world.js'

const HOME = '/h'
const id = makeEntryId(1, 'session-a')
const row = trashEntry(id, { sessionId: 'session-a', workspaceId: '', sizeBytes: 1 })

describe('TrashLedger', () => {
  it('待补记行不冒充已落盘，根暂时不可见时不丢失；实际对账只补仍在盘上的目录', async () => {
    const raw = createMemoryManifest()
    let visible = false
    const ledger = createTrashLedger(raw, createFakeFs({ exists: () => visible, dirs: [id] }), HOME)
    const held = { ...row, workspaceId: 'original', wasArchived: true }
    const gone = { ...row, id: makeEntryId(2, 'session-gone'), sessionId: 'session-gone' }
    vi.spyOn(raw, 'add').mockRejectedValue(new Error('暂不可写'))
    for (const entry of [held, gone]) await expect(ledger.add(entry)).rejects.toThrow('暂不可写')
    expect(await ledger.raw()).toEqual([])
    expect(await ledger.list()).toEqual([])
    visible = true
    expect(await ledger.list()).toEqual([held])
    expect(await ledger.raw()).toEqual([held])
    await raw.remove(id)
    expect(await ledger.list()).toEqual([]) // 补记只消费一次，目录没有可供重建的日志。
  })

  it('list 先对账：目录没了的行当场摘掉', async () => {
    const raw = createMemoryManifest([row])
    const ledger = createTrashLedger(raw, createFakeFs({ dirs: [] }), HOME)
    expect(await ledger.list()).toEqual([])
    expect(await raw.list()).toEqual([])
  })

  it('回收站目录没了但会话目录已经回来：先补完恢复再摘行，摘行后批量通告；补完失败则行保留且不通告', async () => {
    const backed = { ...row, workspaceId: 'ws-1' }
    const secondId = makeEntryId(Date.UTC(2026, 8, 30, 12, 0, 1), 'session-b')
    const second = { ...backed, id: secondId, sessionId: 'session-b' }
    const firstDir = sessionDirOf(backed.projectDir, parseEntryId(backed.id).sessionDirName, HOME)
    const secondDir = sessionDirOf(second.projectDir, parseEntryId(second.id).sessionDirName, HOME)
    const trace: string[] = []
    const raw = createMemoryManifest([backed, second])
    const removeMany = raw.removeMany.bind(raw)
    raw.removeMany = async (ids) => {
      trace.push(`remove:${ids.join(',')}`)
      await removeMany(ids)
    }
    const ledger = createTrashLedger(
      raw,
      createFakeFs({ dirs: [], exists: (p) => p === firstDir || p === secondDir || p === `${HOME}/session-trash` }),
      HOME,
      {
        recover: async (entry) => {
          trace.push(`recover:${entry.sessionId}`)
        },
        announce: async (sessionIds) => {
          trace.push(`announce:${sessionIds.join(',')}`)
        },
      },
    )
    expect(await ledger.list()).toEqual([])
    expect(trace).toEqual([
      'recover:session-a',
      'recover:session-b',
      `remove:${backed.id},${second.id}`,
      'announce:session-a,session-b',
    ])
    expect(await raw.list()).toEqual([])

    const failing = createMemoryManifest([backed, second])
    const announced = vi.fn(async () => {})
    const failingLedger = createTrashLedger(
      failing,
      createFakeFs({ dirs: [], exists: (p) => p === firstDir || p === secondDir || p === `${HOME}/session-trash` }),
      HOME,
      {
        recover: async (entry) => {
          if (entry.id === second.id) throw new Error('attach failed')
        },
        announce: announced,
      },
    )
    await expect(failingLedger.list()).rejects.toThrow('attach failed')
    expect(announced).not.toHaveBeenCalled()
    expect(await failing.list()).toEqual([backed, second])

    const announceError = createMemoryManifest([backed])
    const resilientLedger = createTrashLedger(
      announceError,
      createFakeFs({ dirs: [], exists: (p) => p === firstDir || p === `${HOME}/session-trash` }),
      HOME,
      {
        recover: async () => {},
        announce: async () => {
          throw new Error('announce failed')
        },
      },
    )
    expect(await resilientLedger.list()).toEqual([])
    expect(await announceError.list()).toEqual([])
  })

  it('对账先探测全部待补完目录：第二行读错时零补挂、零通告，重试成功后仅通告一次', async () => {
    const first = { ...row, workspaceId: 'ws-1' }
    const secondId = makeEntryId(Date.UTC(2026, 8, 30, 12, 0, 1), 'session-b')
    const second = { ...first, id: secondId, sessionId: 'session-b' }
    const firstDir = sessionDirOf(first.projectDir, parseEntryId(first.id).sessionDirName, HOME)
    const secondDir = sessionDirOf(second.projectDir, parseEntryId(second.id).sessionDirName, HOME)
    let failSecond = true
    const raw = createMemoryManifest([first, second])
    const recover = vi.fn(async () => {})
    const announce = vi.fn(async () => {})
    const fs = createFakeFs({ dirs: [] })
    fs.exists.mockImplementation(async (p) => {
      if (p === secondDir && failSecond) throw Object.assign(new Error('disk io'), { code: 'EIO' })
      return p === firstDir || p === secondDir || p === `${HOME}/session-trash`
    })
    const ledger = createTrashLedger(raw, fs, HOME, { recover, announce })

    await expect(ledger.list()).rejects.toThrow('disk io')
    expect(recover).not.toHaveBeenCalled()
    expect(announce).not.toHaveBeenCalled()
    expect(await raw.list()).toEqual([first, second])

    failSecond = false
    expect(await ledger.list()).toEqual([])
    expect(recover).toHaveBeenCalledTimes(2)
    expect(announce).toHaveBeenCalledTimes(1)
    expect(announce).toHaveBeenCalledWith(['session-a', 'session-b'])
  })

  it('没有恢复补完回调或会话目录不在：缺回收站目录的行照旧按幽灵行摘掉', async () => {
    const raw = createMemoryManifest([row])
    const recover = vi.fn(async () => {})
    const announce = vi.fn(async () => {})
    const ledger = createTrashLedger(
      raw,
      createFakeFs({ dirs: [], exists: (p) => p === `${HOME}/session-trash` }),
      HOME,
      { recover, announce },
    )
    expect(await ledger.list()).toEqual([])
    expect(recover).not.toHaveBeenCalled()
    expect(announce).not.toHaveBeenCalled()
    expect(await raw.list()).toEqual([])
  })

  it('目录在而清单没有 ⇒ 对账补出行', async () => {
    const raw = createMemoryManifest()
    // `readSessionHeader` 认的是真的多帧 zstd 格式，所以夹具走真压缩。
    const log = zlib.zstdCompressSync(
      Buffer.from(`${JSON.stringify({ type: 'session', version: 4, id: 'session-a', cwd: 'C:/p' })}\n`, 'utf8'),
    )
    const ledger = createTrashLedger(
      raw,
      createFakeFs({
        dirs: [id],
        files: ['session.v4.jsonl.zstd'],
        readFile: () => log,
        size: 7,
      }),
      HOME,
    )
    expect(await ledger.list()).toMatchObject([{ id, sessionId: 'session-a', sizeBytes: 7 }])
  })

  it('add / remove 落到 raw 清单', async () => {
    const raw = createMemoryManifest()
    const ledger = createTrashLedger(raw, createFakeFs({ dirs: [id] }), HOME)
    await ledger.add(row)
    expect(await raw.list()).toEqual([row])
    await ledger.remove(id)
    expect(await raw.list()).toEqual([])
  })

  // 纯读扫描（`/orphans`）只认 raw：它声明为 pure，扫一次不能顺手写清册行。真相读才由 `list()` 摘。
  it('raw 只回索引：目录没了的行照样在，不对账也不写行', async () => {
    const raw = createMemoryManifest([row])
    const ledger = createTrashLedger(raw, createFakeFs({ dirs: [] }), HOME)
    expect(await ledger.raw()).toEqual([row])
    expect(await raw.list()).toEqual([row])
    expect(await ledger.list()).toEqual([])
    // 对上账之后 raw 读到的就是修过的那份（它读索引本身，不是缓存）
    expect(await ledger.raw()).toEqual([])
  })
})
