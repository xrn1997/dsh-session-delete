import { describe, expect, it } from 'vitest'
import zlib from 'node:zlib'
import { readTrashLog } from '../../../../src/server/services/trash/log-read.js'
import { createFakeDeps } from '../../../support/fake-deps.js'

const HOME = '/h'

describe('读一条回收站日志 · 三态', () => {
  it('畸形清册 id 不抛：回 unreadable（一条坏行不该把父详情带崩）', async () => {
    const { deps, fs } = createFakeDeps({ home: HOME })

    const read = await readTrashLog(deps, { id: '../escape' }, HOME)

    expect(read.ok).toBe(false)
    expect(read).toMatchObject({ ok: false, reason: 'unreadable' })
    // 路径闸在真读之前：畸形 id 连目录都不该碰。
    expect(fs.readFile).not.toHaveBeenCalled()
  })

  it('目录在但挑不出规范日志：回 unreadable，不折成「没有引用」', async () => {
    const { deps } = createFakeDeps({ home: HOME, fs: { exists: true, files: () => ['notes.txt'] } })

    const read = await readTrashLog(deps, { id: 'entry-a' }, HOME)

    expect(read).toMatchObject({ ok: false, reason: 'unreadable' })
  })

  it.each(['statFile', 'readFile'] as const)('%s 失败时保留原始读错原因', async (step) => {
    const { deps, fs } = createFakeDeps({ home: HOME, fs: { exists: true, files: () => ['session.v4.jsonl.zstd'] } })
    const cause = new Error('access denied')
    fs[step].mockRejectedValueOnce(cause)
    const read = await readTrashLog(deps, { id: 'entry-a' }, HOME)
    expect(read).toEqual({ ok: false, reason: 'unreadable', cause })
    if (step === 'statFile') expect(fs.readFile).not.toHaveBeenCalled()
  })

  it('maxBytes 是这一次读的上限：超过即 too-large，不为一份注定放弃的日志付解压', async () => {
    const { deps, fs } = createFakeDeps({
      home: HOME,
      fs: {
        exists: true,
        files: () => ['session.v4.jsonl.zstd'],
        statFile: () => ({ size: 10 }),
        readFile: () => zlib.zstdCompressSync(Buffer.from('unused')),
      },
    })

    const read = await readTrashLog(deps, { id: 'entry-a' }, HOME, 5)

    expect(read).toEqual({ ok: false, reason: 'too-large' })
    expect(fs.readFile).not.toHaveBeenCalled()
  })

  it('整本读得出来：ok + raw 原样交回', async () => {
    const raw = zlib.zstdCompressSync(Buffer.from('{"type":"session","version":4}\n'))
    const { deps } = createFakeDeps({
      home: HOME,
      fs: {
        exists: true,
        files: () => ['session.v4.jsonl.zstd'],
        statFile: () => ({ size: raw.length }),
        readFile: () => raw,
      },
    })

    const read = await readTrashLog(deps, { id: 'entry-a' }, HOME)

    expect(read.ok).toBe(true)
    if (read.ok) expect(read.raw.equals(raw)).toBe(true)
  })
})
