/**
 * ADR-0039 回归。事故 2026-11-05（v0.6.1）：读错误被折成缺席——彻底删除回假回执、删父时孩子永久隐身、
 * 共享图片被误判孤儿删掉。判据：只有 ENOENT / ENOTDIR 算路径不存在，其余读错误必须响亮失败或零删。
 */
import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { isAbsentPath } from '../../../../src/server/adapters/ports/fs-port.js'
import { confirmedRevisions } from '../../../support/purge.js'
import { applyActions } from '../../../../src/server/services/verbs/batch.js'
import { applyDelete } from '../../../../src/server/services/verbs/delete-session.js'
import { attachmentPathOf, scanOrphanAttachments } from '../../../../src/server/services/trash/attachments.js'
import { trashDirOf } from '../../../../src/server/services/trash/entry.js'
import { createFakeDeps } from '../../../support/fake-deps.js'
import { createLogWorld, trashEntry } from '../../../support/world.js'

const HOME = '/h'
const eacces = (what: string): Error => Object.assign(new Error(`EACCES: ${what}`), { code: 'EACCES' })

describe('ADR-0039 · 读错误不是缺席', () => {
  // 2026-11-05 · 权限 / IO 读错误被折成「没有」→ 假删除回执与误删；判据：只有 ENOENT / ENOTDIR 算缺席。
  it('缺席只认 ENOENT / ENOTDIR：EACCES / EIO / EPERM / ELOOP 都不算「没有」', () => {
    for (const code of ['ENOENT', 'ENOTDIR']) expect(isAbsentPath({ code })).toBe(true)
    for (const code of ['EACCES', 'EIO', 'EPERM', 'ELOOP', undefined]) expect(isAbsentPath({ code })).toBe(false)
  })

  // 2026-11-05 · 彻底删除对读不出的目录回「已释放」假回执（分支 1）；判据：io 失败、清册行保留、零删除。
  it('彻底删除：回收站目录读不出 ⇒ io 信封、清册行保留、零删除', async () => {
    const row = trashEntry('20260101T000000Z-session-a', { sessionId: 'session-a' })
    const { deps, fs, manifest } = createFakeDeps({ seed: [row], fs: { size: 0 } })
    const purgeRevisions = await confirmedRevisions(deps, [row.id])
    fs.exists.mockImplementation(async (p: string) => {
      if (p === trashDirOf(row.id, HOME)) throw eacces('permission denied')
      return true
    })

    const outcomes = await applyActions(deps, 'purge', [row.id], { purgeRevisions })
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]).toMatchObject({ id: row.id, action: 'purge', ok: false, error: { code: 'sessiondelete/io' } })
    expect(await manifest.list()).toEqual([row])
    expect(fs.removeDir).not.toHaveBeenCalled()
  })

  // 2026-11-05 · 删父时读不出的孩子被当盘上缺席跳过 → 永久隐身（分支 2）；判据：整次失败、零写入。
  it('删父时孩子目录读不出 ⇒ 整次删除失败、零写入，不按「目录缺席」跳过', async () => {
    const kidA = { sessionId: 'session-kidA', projectDir: '--p--' }
    const kidB = { sessionId: 'session-kidB', projectDir: '--p--' }
    const made = createLogWorld({
      now: Date.UTC(2026, 8, 30, 13, 5, 0),
      projectDirOf: '--p--',
      members: { 'session-parent': [kidA, kidB] },
      logMethods: [],
    })
    made.fs.exists.mockImplementation(async (p: string) => {
      if (p.includes('session-kidB')) throw eacces('permission denied')
      return true
    })

    expect(await applyDelete(made.deps, ['session-parent'])).toMatchObject([
      {
        id: 'session-parent',
        action: 'delete',
        ok: false,
        error: { code: 'sessiondelete/io', message: 'EACCES: permission denied' },
      },
    ])
    expect(made.fs.rename).not.toHaveBeenCalled()
    expect(made.host.detach).not.toHaveBeenCalled()
    expect(await made.manifest.list()).toEqual([])
  })

  // 分支 3：剩余引用源读不出必须整份跳过；折成「没有引用」就会把仍被共享引用的附件副本删掉。
  describe('附件孤儿扫描：剩余引用源读不出 ⇒ fail closed，不删图', () => {
    const HEX = 'a'.repeat(64)
    const ID = `sha256:${HEX}`
    const OBJECTS_ROOT = `${HOME}/attachments/v1/objects`
    const PREFIX = HEX.slice(0, 2)
    const SESSION_DIR = `${HOME}/sessions/--p--/session-a`
    const LOG_NAME = 'session.v4.jsonl.zstd'
    const LOG_LINES = [
      JSON.stringify({ type: 'session', version: 4, id: 'session-a', createdAt: 1, cwd: '/w' }),
      JSON.stringify({
        type: 'user/message',
        time: 2,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '正文里没有图片引用' }] },
      }),
    ]

    /** 活动现场：sessions/ 下有一条剩余引用源，attachments 对象库里有同一张图（否则它就是孤儿）。 */
    function world(readLog: (path: string) => Buffer) {
      return createFakeDeps({
        fs: {
          dirs: (p: string) =>
            p === `${HOME}/sessions`
              ? ['--p--']
              : p === `${HOME}/sessions/--p--`
                ? ['session-a']
                : p === OBJECTS_ROOT
                  ? [PREFIX]
                  : [],
          files: (p: string) => (p === SESSION_DIR ? [LOG_NAME] : p === `${OBJECTS_ROOT}/${PREFIX}` ? [HEX] : []),
          readFile: async (p: string) => (p === `${SESSION_DIR}/${LOG_NAME}` ? readLog(p) : Buffer.alloc(0)),
          statFile: async (p: string) => ({ size: p === attachmentPathOf(HOME, 'image', ID) ? 10 : 1 }),
        },
      })
    }

    // 2026-11-05 · 对照：读不出被当「没有引用」才会误删共享图；判据：读得出且无引用才进候选。
    it('对照：日志读得出且无引用 ⇒ 这张图进孤儿候选', async () => {
      const made = world(() => zlib.zstdCompressSync(Buffer.from(`${LOG_LINES.join('\n')}\n`, 'utf8')))
      const plan = await scanOrphanAttachments(made.deps)
      expect(plan.skipped).toBeUndefined()
      expect(plan.entries.map((entry) => entry.id)).toEqual([ID])
      expect(plan.bytes).toBe(10)
    })

    // 2026-11-05 · 引用源 EACCES 被当「没有引用」→ 误删共享副本（分支 3）；判据：整份 skipped、零候选。
    it('日志读不出（EACCES）⇒ 整份报告 skipped、零候选', async () => {
      const made = world(() => {
        throw eacces('permission denied')
      })
      const plan = await scanOrphanAttachments(made.deps)
      expect(plan.entries).toEqual([])
      expect(plan.bytes).toBe(0)
      expect(plan.skipped).toMatch(/读不到引用源/)
    })
  })
})
