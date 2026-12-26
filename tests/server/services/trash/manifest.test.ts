import { beforeEach, describe, expect, it } from 'vitest'
import {
  createStorageManifest,
  isManifestChunk,
  MANIFEST_BATCH_FLUSH_SIZE,
  MANIFEST_CHUNK_KEY_PREFIX,
  type ManifestRecord,
  type StorageDomainLike,
} from '../../../../src/server/services/trash/manifest.js'
import type { TrashEntry } from '../../../../src/server/services/trash/entry.js'
import { trashEntry } from '../../../support/world.js'

/** 生产绑定只认 `StorageDomainLike`；用内存域钉住「单条=一条记录 / 批量=一条 chunk」的介质形状与写次数。 */
function memoryDomain(seed: ReadonlyArray<{ key: string; value: ManifestRecord }> = []) {
  const records = new Map<string, ManifestRecord>(seed.map((record) => [record.key, record.value]))
  const puts: string[] = []
  const deletes: string[][] = []
  let readAlls = 0
  const domain: StorageDomainLike = {
    async readAll() {
      readAlls += 1
      return [...records.entries()].map(([key, value]) => ({ key, value }))
    },
    async put(key, value) {
      puts.push(key)
      records.set(key, value)
    },
    async deleteMany(keys) {
      deletes.push([...keys])
      for (const key of keys) records.delete(key)
    },
  }
  const entries = (): TrashEntry[] =>
    [...records.values()].flatMap((value) => (isManifestChunk(value) ? value.entries : [value]))
  return { domain, records, puts, deletes, entries, readAlls: () => readAlls }
}

const entry = (id: string, over: Partial<TrashEntry> = {}): TrashEntry => trashEntry(id, over)

describe('清单 · 按批分记录', () => {
  let world: ReturnType<typeof memoryDomain>
  let m: ReturnType<typeof createStorageManifest>
  beforeEach(() => {
    world = memoryDomain()
    m = createStorageManifest(world.domain)
  })

  it('单条加入是一条以条目 id 为键的小记录（不重写整份清单）', async () => {
    await m.add(entry('a'))
    expect(world.puts).toEqual(['a'])
    expect(world.records.get('a')).toMatchObject({ id: 'a' })
  })

  it('批量加入只写一条 chunk 记录：100 条一次写，不是每条一次', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => entry(`s${i}`))
    await m.addMany(rows)
    expect(world.puts).toHaveLength(1)
    expect(world.puts[0]?.startsWith(MANIFEST_CHUNK_KEY_PREFIX)).toBe(true)
    expect(await m.list()).toHaveLength(100)
  })

  it('从 chunk 里摘一行只重写那一条 chunk；摘空就删掉 chunk 键', async () => {
    await m.addMany([entry('a'), entry('b')])
    const chunkKey = world.puts[0] as string
    const putsBefore = world.puts.length
    await m.remove('a')
    expect(world.puts.length).toBe(putsBefore + 1)
    expect(world.puts.at(-1)).toBe(chunkKey)
    expect((await m.list()).map((e) => e.id)).toEqual(['b'])
    await m.remove('b')
    expect(world.deletes.at(-1)).toEqual([chunkKey])
    expect(await m.list()).toEqual([])
  })

  it('removeMany 跨 chunk 与单条：chunk 各重写一次、单条键一次批删；不存在的 id 不抛', async () => {
    await m.addMany([entry('a'), entry('b')])
    await m.add(entry('c'))
    const putsBefore = world.puts.length
    await m.removeMany(['a', 'c', 'nope'])
    // a 所在 chunk 重写一次；c 是单条键 → 一次批删；总数只多一次 put
    expect(world.puts.length).toBe(putsBefore + 1)
    expect(world.deletes.at(-1)).toEqual(['c'])
    expect((await m.list()).map((e) => e.id)).toEqual(['b'])
  })

  it('旧装机的单条记录零迁移地折进来（不写、不删），再次写也不动旧行', async () => {
    const legacy = memoryDomain([
      { key: 'a', value: entry('a', { deletedAt: 100, title: '旧标题' }) },
      { key: 'b', value: entry('b', { deletedAt: 200 }) },
    ])
    const port = createStorageManifest(legacy.domain)
    expect((await port.list()).map((e) => e.id)).toEqual(['b', 'a'])
    expect(legacy.puts).toEqual([])
    expect(legacy.deletes).toEqual([])
    await port.remove('a')
    expect(legacy.deletes).toEqual([['a']])
    expect((await port.list()).map((e) => e.id)).toEqual(['b'])
  })

  it('清单为空时 list() 返回空数组而不是 undefined', async () => {
    expect(await m.list()).toEqual([])
  })
})

describe('清单 · 批内缓冲（beginBatch）', () => {
  it('不到水位不写；flush 写一条 chunk；重复 flush 是 no-op', async () => {
    const world = memoryDomain()
    const m = createStorageManifest(world.domain)
    const batch = m.beginBatch()
    await batch.add(entry('a'))
    await batch.add(entry('b'))
    expect(world.puts).toEqual([])
    await batch.flush()
    expect(world.puts).toHaveLength(1)
    await batch.flush()
    expect(world.puts).toHaveLength(1)
    expect((await m.list()).map((e) => e.id).sort()).toEqual(['a', 'b'])
  })

  it('攒到水位就写成一条 chunk（崩溃窗口有上界），不是每条一次写', async () => {
    const world = memoryDomain()
    const m = createStorageManifest(world.domain)
    const batch = m.beginBatch()
    for (let i = 0; i < MANIFEST_BATCH_FLUSH_SIZE * 2 + 5; i++) await batch.add(entry(`s${i}`))
    expect(world.puts).toHaveLength(2)
    await batch.flush()
    expect(world.puts).toHaveLength(3)
    expect(await m.list()).toHaveLength(MANIFEST_BATCH_FLUSH_SIZE * 2 + 5)
  })

  it('discard：缓冲里丢掉等于没写过；已落盘的才真实摘一次', async () => {
    const world = memoryDomain()
    const m = createStorageManifest(world.domain)
    const batch = m.beginBatch()
    await batch.add(entry('a'))
    await batch.discard('a')
    await batch.flush()
    expect(world.puts).toEqual([])
    expect(await m.list()).toEqual([])

    const second = m.beginBatch()
    for (let i = 0; i < MANIFEST_BATCH_FLUSH_SIZE; i++) await second.add(entry(`t${i}`))
    expect(world.puts).toHaveLength(1)
    await second.discard('t0')
    expect((await m.list()).map((e) => e.id)).not.toContain('t0')
    await second.flush()
    expect((await m.list()).map((e) => e.id)).not.toContain('t0')
  })

  it('discardMany：缓冲和落盘失败的行在内存丢弃，已落盘的一整块只发一次批删', async () => {
    const world = memoryDomain()
    const m = createStorageManifest(world.domain)
    const batch = m.beginBatch()
    const total = MANIFEST_BATCH_FLUSH_SIZE + 4
    const ids: string[] = []
    for (let i = 0; i < total; i++) {
      const id = `m${i}`
      ids.push(id)
      await batch.add(entry(id))
    }
    expect(world.puts).toHaveLength(1)
    const readsBefore = world.readAlls()
    const deletesBefore = world.deletes.length
    await batch.discardMany(ids)
    expect(world.readAlls() - readsBefore).toBe(1)
    expect(world.deletes.length - deletesBefore).toBe(1)
    await batch.flush()
    expect(await m.list()).toEqual([])

    const failing = createStorageManifest({
      ...world.domain,
      put: async () => {
        throw new Error('disk full')
      },
    })
    const batch2 = failing.beginBatch()
    let threw = false
    const failedIds: string[] = []
    for (let i = 0; i < MANIFEST_BATCH_FLUSH_SIZE; i++) {
      const id = `f${i}`
      failedIds.push(id)
      try {
        await batch2.add(entry(id))
      } catch {
        threw = true
      }
    }
    expect(threw).toBe(true)
    const readsAfterFail = world.readAlls()
    await batch2.discardMany(failedIds)
    expect(world.readAlls()).toBe(readsAfterFail)
  })

  it('批内摘除：N 行只读一次域、命中的 chunk 只重写一次', async () => {
    const seed = Array.from({ length: MANIFEST_BATCH_FLUSH_SIZE }, (_, i) => entry(`k${i}`))
    const world = memoryDomain([{ key: 'chunk-seed', value: { entries: seed } }])
    const m = createStorageManifest(world.domain)
    const before = { puts: world.puts.length, deletes: world.deletes.length, reads: world.readAlls() }
    const batch = m.beginBatch()
    for (const row of seed) await batch.remove(row.id)
    // 缓冲到水位只会落一次盘：一次读 + 那条 chunk 的一次重写（空 chunk 走 deleteMany）。
    expect(world.readAlls() - before.reads).toBe(1)
    await batch.flush()
    expect(world.puts.length - before.puts).toBe(0)
    expect(world.deletes.length - before.deletes).toBe(1)
    expect(await m.list()).toEqual([])
  })

  it('已落盘的批删 id 交回给调用方（取走即清）：水位先成功、之后失败的那一段也拿得到回执', async () => {
    const world = memoryDomain()
    const m = createStorageManifest(world.domain)
    const batch = m.beginBatch()
    await batch.add(entry('a'))
    await batch.flush()
    // 加不产生「批删」回执。
    expect(batch.takeCommittedRemoves()).toEqual([])

    await batch.remove('a')
    await batch.flush()
    expect(batch.takeCommittedRemoves()).toEqual(['a'])
    // 取走即清：再取是空数组，不会把同一次提交补两遍。
    expect(batch.takeCommittedRemoves()).toEqual([])
  })

  it('批内先加后删：加了还没落盘的那条直接抵掉，域一次都不读', async () => {
    const world = memoryDomain()
    const m = createStorageManifest(world.domain)
    const batch = m.beginBatch()
    await batch.add(entry('a'))
    await batch.remove('a')
    const reads = world.readAlls()
    await batch.flush()
    expect(world.readAlls()).toBe(reads)
    expect(world.puts).toEqual([])
    expect(await m.list()).toEqual([])
  })

  it('批内先删后加：最后意图是「在」，行留在域里', async () => {
    const world = memoryDomain([{ key: 'a', value: entry('a') }])
    const m = createStorageManifest(world.domain)
    const batch = m.beginBatch()
    await batch.remove('a')
    await batch.add(entry('a', { title: '改过的标题' }))
    await batch.flush()
    expect((await m.list())[0]).toMatchObject({ id: 'a', title: '改过的标题' })
  })

  it('水位落盘失败：其余缓冲摘除放回待重试，触发失败的那条不进缓冲', async () => {
    const seed = Array.from({ length: MANIFEST_BATCH_FLUSH_SIZE }, (_, i) => entry(`r${i}`))
    const world = memoryDomain([{ key: 'chunk-seed', value: { entries: seed } }])
    const original = world.domain.deleteMany.bind(world.domain)
    let attempts = 0
    world.domain.deleteMany = async (keys) => {
      attempts += 1
      if (attempts === 1) throw new Error('boom')
      await original(keys)
    }
    const m = createStorageManifest(world.domain)
    const batch = m.beginBatch()
    for (let i = 0; i < MANIFEST_BATCH_FLUSH_SIZE; i++) {
      if (i === MANIFEST_BATCH_FLUSH_SIZE - 1) await expect(batch.remove(`r${i}`)).rejects.toThrow('boom')
      else await batch.remove(`r${i}`)
    }
    const failedId = `r${MANIFEST_BATCH_FLUSH_SIZE - 1}`
    // 触发失败的那条按未摘除交回调用方（不可再被批尾误摘）；同段其余摘除仍在缓冲里，可取消、可重试。
    expect(batch.cancelRemove(failedId)).toBe(false)
    expect(batch.cancelRemove('r0')).toBe(true)
    await batch.flush()
    // 重试落盘后只剩被取消的那条与触发失败的那条：其余缓冲摘除都确实摘掉了。
    expect((await m.list()).map((e) => e.id).sort()).toEqual(['r0', failedId].sort())
  })

  it('discard 撤销批内摘除：行本来就没动过，一次都不写', async () => {
    const world = memoryDomain([{ key: 'a', value: entry('a') }])
    const m = createStorageManifest(world.domain)
    const batch = m.beginBatch()
    await batch.remove('a')
    await batch.discard('a')
    await batch.flush()
    expect(world.puts).toEqual([])
    expect(world.deletes).toEqual([])
    expect((await m.list()).map((e) => e.id)).toEqual(['a'])
  })

  it('反例 C5：同一 id 跨单条记录与 chunk 重复出现时，remove 一次性删干净全部副本不僵尸复活', async () => {
    const row = entry('dup')
    const world = memoryDomain([
      { key: 'dup', value: row },
      { key: `${MANIFEST_CHUNK_KEY_PREFIX}old`, value: { entries: [row, entry('keep')] } },
    ])
    const m = createStorageManifest(world.domain)
    await m.remove('dup')
    expect((await m.list()).map((e) => e.id)).toEqual(['keep'])
  })

  it('并发 removeMany 落盘失败时，期间已 cancelRemove 的 id 不得被复活回待删队列', async () => {
    const seed = Array.from({ length: MANIFEST_BATCH_FLUSH_SIZE }, (_, i) => entry(`c${i}`))
    const world = memoryDomain([{ key: 'chunk-seed', value: { entries: seed } }])
    const original = world.domain.deleteMany.bind(world.domain)
    let rejectFlush!: (error: Error) => void
    let entered!: () => void
    const inFlight = new Promise<void>((resolve) => {
      entered = resolve
    })
    let calls = 0
    world.domain.deleteMany = async (keys) => {
      calls += 1
      if (calls === 1) {
        entered()
        await new Promise<void>((_resolve, reject) => {
          rejectFlush = reject
        })
      }
      await original(keys)
    }
    const m = createStorageManifest(world.domain)
    const batch = m.beginBatch()
    for (let i = 0; i < MANIFEST_BATCH_FLUSH_SIZE - 1; i++) await batch.remove(`c${i}`)
    const triggering = batch.remove(`c${MANIFEST_BATCH_FLUSH_SIZE - 1}`)
    await inFlight
    // 在飞期间并发回滚取消 c0：此时 pendingRemoves 已被清空，返回 false，但内部须记入取消集。
    expect(batch.cancelRemove('c0')).toBe(false)
    rejectFlush(new Error('disk blip'))
    await expect(triggering).rejects.toThrow('disk blip')
    await batch.flush()
    const remaining = (await m.list()).map((row) => row.id)
    expect(remaining).toContain('c0')
    expect(remaining).toContain(`c${MANIFEST_BATCH_FLUSH_SIZE - 1}`)
    expect(remaining).toHaveLength(2)
  })

  it('并发 removeMany 落盘成功时，期间已 cancelRemove 的 id 不进入已提交摘除列表也不触发离场通知', async () => {
    const seed = Array.from({ length: MANIFEST_BATCH_FLUSH_SIZE }, (_, i) => entry(`k${i}`))
    const world = memoryDomain([{ key: 'chunk-seed', value: { entries: seed } }])
    const original = world.domain.deleteMany.bind(world.domain)
    let releaseFlush!: () => void
    let entered!: () => void
    const inFlight = new Promise<void>((resolve) => {
      entered = resolve
    })
    world.domain.deleteMany = async (keys) => {
      entered()
      await new Promise<void>((resolve) => {
        releaseFlush = resolve
      })
      await original(keys)
    }
    const notified: string[] = []
    const m = createStorageManifest(world.domain)
    const batch = m.beginBatch({
      onCommittedRemoves(ids) {
        notified.push(...ids)
      },
    })
    for (let i = 0; i < MANIFEST_BATCH_FLUSH_SIZE - 1; i++) await batch.remove(`k${i}`)
    const triggering = batch.remove(`k${MANIFEST_BATCH_FLUSH_SIZE - 1}`)
    await inFlight
    expect(batch.cancelRemove('k0')).toBe(false)
    releaseFlush()
    await triggering
    expect(notified).not.toContain('k0')
    expect(notified).toHaveLength(MANIFEST_BATCH_FLUSH_SIZE - 1)
    const committed = batch.takeCommittedRemoves()
    expect(committed).not.toContain('k0')
    expect(committed).toHaveLength(MANIFEST_BATCH_FLUSH_SIZE - 1)
  })
})
