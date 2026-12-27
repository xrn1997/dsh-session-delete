/**
 * Node 半行为级集成：附件红线在真盘上的完整闭环。
 *
 * 只走路由入口：移入回收站（`apply delete`）→ 彻底删除（`apply purge`）/ 清空（`empty`），
 * 断言落在**真文件系统**上：`.dsh` 内独占的图片与普通文件副本（含文件名别名）随永久删除消失，
 * 请求图片缓存整体失效，共享引用 / 源文件一个字节都不动；剩余引用源读不出时整趟跳过（fail closed）。
 *
 * 附件库布局、引用扫描与删除判据都是生产实现（`src/server/services/trash/attachments.ts`）；
 * 替身只有宿主身份端口与内存 storage 域（见 `support/api.ts`）。
 */
import { chmod, link, mkdir, readFile, rm, symlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFsPort } from '../../../src/server/adapters/ports/fs-port.js'
import { attachmentPathOf, fileAliasDirOf } from '../../../src/server/services/trash/attachments.js'
import { readAttachmentResponse } from '../../../src/server/routes/attachment.js'
import {
  AttachmentsUnavailableError,
  type AttachmentsPort,
} from '../../../src/server/adapters/ports/attachments-port.js'
import { ATTACHMENT_SCOPE_HEADER, PARAMS, ROUTES } from '../../../src/shared/routes.js'
import type { AttachmentOrphanReportWire } from '../../../src/shared/wire.js'
import type { FakeHostOptions } from '../../support/fake-deps.js'
import { pick } from '../../support/fixture.js'
import {
  createWorld,
  entryOutcomeOf,
  okValue,
  purgeBody,
  purgeOutcomeOf,
  type IntegrationWorld,
} from './support/api.js'
import {
  CWD,
  PROJECT_DIR,
  WORKSPACE_ID,
  imageIdOf,
  pathExists,
  seedFile,
  seedImage,
  seedSession,
  sessionDirOf,
  zstdFrame,
  type SessionSpec,
} from './support/world.js'

const worlds: IntegrationWorld[] = []
afterEach(async () => {
  for (const world of worlds.splice(0).reverse()) await world.cleanup()
})

async function world(over: Parameters<typeof createWorld>[0] = {}): Promise<IntegrationWorld> {
  const made = await createWorld(over)
  const rows = over.host?.corpus
  if (rows) {
    // 这些会话只在盘上，移入回收站后从宿主清单消失。
    made.host.listSessions.mockImplementation(async () => {
      const present = await Promise.all(rows.map((row) => pathExists(sessionDirOf(made.home, row))))
      return { available: true, value: rows.filter((_, index) => present[index]) }
    })
  }
  worlds.push(made)
  return made
}

function sessionA(over: Partial<SessionSpec> = {}): SessionSpec {
  return { sessionId: 'session-a', projectDir: PROJECT_DIR, workspaceId: WORKSPACE_ID, ...over }
}

function hostOptions(specs: readonly SessionSpec[]): FakeHostOptions {
  const byId = new Map(specs.map((spec) => [spec.sessionId, spec]))
  return {
    projectDirOf: (sessionId) => byId.get(sessionId)?.projectDir ?? PROJECT_DIR,
    workspaceOf: () => WORKSPACE_ID,
    live: () => false,
    title: '会话标题',
    corpus: specs.map((spec) => ({
      sessionId: spec.sessionId,
      projectDir: spec.projectDir ?? PROJECT_DIR,
      subagent: false,
    })),
  }
}

/** 种一条会话并把它移入回收站，交回清册行。 */
async function trashSession(w: IntegrationWorld, spec: SessionSpec): Promise<{ id: string }> {
  await seedSession(w.home, spec)
  return entryOutcomeOf(pick(await w.apply('delete', [spec.sessionId]), 0))
}

/** 彻底删除单条并交回读数字段（用例只关心附件那一格时也走这里）。 */
async function purge(w: IntegrationWorld, entryId: string) {
  return purgeOutcomeOf(pick(await w.apply('purge', [entryId]), 0))
}

const imageBlock = (id: string) => ({
  type: 'image',
  attachment: { attachmentId: id, mediaType: 'image/png', bytes: 3 },
})

/** 只把图片放进队列消息（`agent/inbox/spliced`）的 v4 日志：没有 user/message，引用只在队列事件里。 */
function inboxImageLogLines(sessionId: string, image: string): string[] {
  return [
    JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1, cwd: CWD }),
    JSON.stringify({
      type: 'agent/inbox/spliced',
      time: 2,
      data: {
        target: 'next-turn',
        start: 0,
        inserted: [{ id: 'queued-1', role: 'user', source: { kind: 'user' }, content: [imageBlock(image)] }],
      },
    }),
  ]
}

/** v3 旧格式：工具结果装在嵌套 `tool-result` 块里（`content` 内层才是消息内容块）。 */
function v3ToolResultLogLines(sessionId: string, images: readonly string[]): string[] {
  return [
    JSON.stringify({ type: 'session', version: 3, id: sessionId, createdAt: 1, cwd: CWD }),
    JSON.stringify({
      type: 'tool/result',
      time: 2,
      data: {
        message: {
          id: 'm-tool',
          role: 'user',
          source: { kind: 'tool', callId: 'c1' },
          content: [{ type: 'tool-result', toolCallId: 'c1', content: images.map(imageBlock) }],
        },
      },
    }),
  ]
}

async function writeSessionLog(
  w: IntegrationWorld,
  spec: SessionSpec,
  fileName: string,
  lines: readonly string[],
): Promise<void> {
  await seedFile(join(sessionDirOf(w.home, spec), fileName), zstdFrame(lines))
}

const EXCLUSIVE = imageIdOf('exclusive')
const SHARED = imageIdOf('shared')
const SECOND = imageIdOf('second')

async function seedAlias(home: string, id: string, name: string): Promise<string> {
  const alias = join(fileAliasDirOf(home, id), name)
  await mkdir(dirname(alias), { recursive: true })
  await link(attachmentPathOf(home, 'file', id), alias)
  await chmod(alias, 0o400)
  return alias
}

describe('集成 · 附件只随永久删除清独占副本（真盘）', () => {
  it('独占图片随彻底删除从 objects 里消失，回执带逐组附件读数', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const imagePath = await seedImage(w.home, EXCLUSIVE)
    const entry = await trashSession(w, sessionA({ images: [EXCLUSIVE] }))

    const value = await purge(w, entry.id)
    expect(value.removed).toBe(1)
    expect(value.attachments).toMatchObject({ removed: 1, freedBytes: 3, failed: 0 })
    expect(await pathExists(imagePath)).toBe(false)
  })

  it('彻底删除独占图片后，请求图片缓存最终文件整体失效，不碰 .tmp 与其他缓存', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const imagePath = await seedImage(w.home, EXCLUSIVE)
    const cacheRoot = join(w.home, 'cache', 'attachments', 'request-images')
    const cacheHash = 'f'.repeat(64)
    const cacheFinal = await seedFile(join(cacheRoot, 'ff', cacheHash), 'cache')
    const misplaced = await seedFile(join(cacheRoot, 'ff', 'a'.repeat(64)), 'keep')
    const cacheTmp = await seedFile(join(cacheRoot, 'ff', `${cacheHash}.uuid.tmp`), 'tmp')
    const otherCache = await seedFile(join(w.home, 'cache', 'v1', 'keep'), 'keep')
    const entry = await trashSession(w, sessionA({ images: [EXCLUSIVE] }))

    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 1 })
    expect(await pathExists(imagePath)).toBe(false)
    expect(await pathExists(cacheFinal)).toBe(false)
    expect(await pathExists(misplaced)).toBe(true)
    expect(await pathExists(cacheTmp)).toBe(true)
    expect(await pathExists(otherCache)).toBe(true)
  })

  it.each(['purge', 'empty'])('%s 已删图片但缓存读不出，回执报告缓存残留', async (action) => {
    const fs = createFsPort()
    const w = await world({
      host: hostOptions([sessionA()]),
      fs: {
        ...fs,
        listDirs: async (dir) => {
          if (dir.endsWith('/request-images')) throw new Error('EACCES')
          return fs.listDirs(dir)
        },
      },
    })
    const image = await seedImage(w.home, EXCLUSIVE)
    const cache = await seedFile(join(w.home, 'cache', 'attachments', 'request-images', 'aa', 'a'.repeat(64)), 'cache')
    const entry = await trashSession(w, sessionA({ images: [EXCLUSIVE] }))
    const value = action === 'purge' ? await purge(w, entry.id) : await w.empty()
    expect(await pathExists(image)).toBe(false)
    expect(await pathExists(cache)).toBe(true)
    expect(value.attachments?.skipped).toContain('请求图片缓存')
    expect(value.attachments).toMatchObject({
      removed: 1,
      failed: 0,
      skipReasons: [{ text: { code: 'orphan-cache' } }],
    })
  })

  it('共享图片保留时不误清请求图片缓存', async () => {
    const live = sessionA({ sessionId: 'session-live', images: [SHARED] })
    const w = await world({ host: hostOptions([sessionA(), live]) })
    await seedSession(w.home, live)
    await seedImage(w.home, SHARED)
    const cacheRoot = join(w.home, 'cache', 'attachments', 'request-images')
    const cacheHash = 'e'.repeat(64)
    const cacheFinal = await seedFile(join(cacheRoot, 'ee', cacheHash), 'cache')
    const entry = await trashSession(w, sessionA({ images: [SHARED] }))

    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 0 })
    expect(await pathExists(cacheFinal)).toBe(true)
  })

  it('活动会话还在引用同一张图 ⇒ 共享引用保留（图片一个字节不动）', async () => {
    const live = sessionA({ sessionId: 'session-live', images: [SHARED] })
    const w = await world({ host: hostOptions([sessionA(), live]) })
    await seedSession(w.home, live)
    const imagePath = await seedImage(w.home, SHARED)
    const entry = await trashSession(w, sessionA({ images: [SHARED] }))

    const value = await purge(w, entry.id)
    expect(value.attachments).toMatchObject({ removed: 0, freedBytes: 0 })
    expect(value.attachments?.skipped).toBeUndefined()
    expect(await pathExists(imagePath)).toBe(true)
  })

  it('另一条回收站条目还引用同一张图 ⇒ 保留；等它也彻底删除才清', async () => {
    const w = await world({
      host: hostOptions([sessionA({ images: [SHARED] }), sessionA({ sessionId: 'session-c', images: [SHARED] })]),
    })
    const imagePath = await seedImage(w.home, SHARED)
    const first = await trashSession(w, sessionA({ images: [SHARED] }))
    const second = await trashSession(w, sessionA({ sessionId: 'session-c', images: [SHARED] }))

    expect((await purge(w, first.id)).attachments).toMatchObject({ removed: 0 })
    expect(await pathExists(imagePath)).toBe(true)

    expect((await purge(w, second.id)).attachments).toMatchObject({ removed: 1 })
    expect(await pathExists(imagePath)).toBe(false)
  })

  it('会话语料可用时，storages JSON 里的同 id 引用不再阻断独占图片删除', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const imagePath = await seedImage(w.home, SHARED)
    await seedFile(join(w.home, 'storages', 'index.json'), JSON.stringify({ refs: [SHARED] }))
    const entry = await trashSession(w, sessionA({ images: [SHARED] }))

    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 1 })
    expect(await pathExists(imagePath)).toBe(false)
  })

  it('会话语料可用时，cache JSON 里的同 id 引用不再阻断独占图片删除', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const imagePath = await seedImage(w.home, SHARED)
    await seedFile(join(w.home, 'cache', 'derived', 'projection.json'), `{"attachment":"${SHARED}"}`)
    const entry = await trashSession(w, sessionA({ images: [SHARED] }))

    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 1 })
    expect(await pathExists(imagePath)).toBe(false)
  })

  it('会话语料读面缺席时退回旧的保守 JSON 扫描：json 引用仍然保住图片', async () => {
    const w = await world({ host: { ...hostOptions([sessionA()]), corpus: undefined } })
    const imagePath = await seedImage(w.home, SHARED)
    await seedFile(join(w.home, 'storages', 'index.json'), JSON.stringify({ refs: [SHARED] }))
    const entry = await trashSession(w, sessionA({ images: [SHARED] }))

    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 0 })
    expect(await pathExists(imagePath)).toBe(true)
  })

  it('同一文件的两个名字：移入、恢复和仍有引用时全部保留，删掉最后一条会话才一起释放', async () => {
    const first = sessionA({ files: [{ id: SHARED, name: 'a.txt' }] })
    const second = sessionA({ sessionId: 'session-b', files: [{ id: SHARED, name: 'b.txt' }] })
    const w = await world({ host: hostOptions([first, second]) })
    const object = await seedFile(attachmentPathOf(w.home, 'file', SHARED), 'shared')
    const a = await seedAlias(w.home, SHARED, 'a.txt')
    const b = await seedAlias(w.home, SHARED, 'b.txt')
    await seedSession(w.home, second)
    const entry = await trashSession(w, first)
    expect(await readFile(a, 'utf8')).toBe('shared')
    entryOutcomeOf(pick(await w.apply('restore', [entry.id]), 0))
    expect(await readFile(a, 'utf8')).toBe('shared')
    w.clock.advance(60_000)
    const again = entryOutcomeOf(pick(await w.apply('delete', [first.sessionId]), 0))
    expect((await purge(w, again.id)).attachments).toMatchObject({ removed: 0 })
    expect(okValue(await w.request(ROUTES.attachmentOrphans.path))).toMatchObject({ count: 0 })
    for (const path of [object, a, b]) expect(await readFile(path, 'utf8')).toBe('shared')
    const last = entryOutcomeOf(pick(await w.apply('delete', [second.sessionId]), 0))
    expect((await purge(w, last.id)).attachments).toMatchObject({ removed: 1, freedBytes: 6, failed: 0 })
    for (const path of [object, a, b]) expect(await pathExists(path)).toBe(false)
  })

  it('DS-Bot 长消息账本仍能回读的文件须保留，同摘要图片及派生缓存不扩大保护范围', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const image = await seedImage(w.home, EXCLUSIVE)
    const file = await seedFile(attachmentPathOf(w.home, 'file', EXCLUSIVE), 'exclusive')
    const ledger = await seedFile(
      join(w.home, 'bot', 'ledger', 'pair-alpha-beta.jsonl'),
      JSON.stringify({
        id: 'msg',
        from: 'alpha',
        to: 'beta',
        time: 1,
        role: 'assistant',
        length: 9,
        text: '…',
        files: [{ id: EXCLUSIVE, name: 'long.txt', bytes: 9 }],
      }) + '\n',
    )
    const entry = await trashSession(w, sessionA({ images: [EXCLUSIVE], files: [{ id: EXCLUSIVE, name: 'long.txt' }] }))
    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 1 })
    expect(await pathExists(image)).toBe(false)
    expect(await pathExists(file)).toBe(true)
    expect(await pathExists(ledger)).toBe(true)
    const report = okValue(await w.request(ROUTES.attachmentOrphans.path)) as AttachmentOrphanReportWire
    expect(report).toMatchObject({ count: 0 })
  })

  it('普通文件附件随独占删除清掉对象与 files 别名；v2 / tmp 不碰', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const imagePath = await seedImage(w.home, EXCLUSIVE)
    const fileObject = await seedFile(attachmentPathOf(w.home, 'file', EXCLUSIVE), 'exclusive')
    const alias = await seedAlias(w.home, EXCLUSIVE, 'a.pdf')
    const secondAlias = await seedAlias(w.home, EXCLUSIVE, 'b.pdf')
    const v2Object = await seedFile(join(w.home, 'attachments', 'v2', 'objects', 'aa', 'xx'), 'v2')
    const tmpObject = await seedFile(join(w.home, 'attachments', 'tmp', 'tmp-file'), 'tmp')
    const entry = await trashSession(w, sessionA({ images: [EXCLUSIVE], files: [{ id: EXCLUSIVE, name: 'a.pdf' }] }))

    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 2, freedBytes: 12, failed: 0 })
    expect(await pathExists(imagePath)).toBe(false)
    expect(await pathExists(fileObject)).toBe(false)
    expect(await pathExists(alias)).toBe(false)
    expect(await pathExists(secondAlias)).toBe(false)
    expect(await pathExists(v2Object)).toBe(true)
    expect(await pathExists(tmpObject)).toBe(true)
  })

  it('只删普通文件附件时不误清请求图片缓存', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const fileObject = await seedFile(attachmentPathOf(w.home, 'file', EXCLUSIVE), 'exclusive')
    const alias = await seedAlias(w.home, EXCLUSIVE, 'a.pdf')
    const cacheFinal = await seedFile(
      join(w.home, 'cache', 'attachments', 'request-images', 'aa', 'a'.repeat(64)),
      'cache',
    )
    const entry = await trashSession(w, sessionA({ files: [{ id: EXCLUSIVE, name: 'a.pdf' }] }))

    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 1, freedBytes: 9, failed: 0 })
    expect(await pathExists(fileObject)).toBe(false)
    expect(await pathExists(alias)).toBe(false)
    expect(await pathExists(cacheFinal)).toBe(true)
  })

  it('别名目录被联接到其他位置时，永久删除和维护清理都保留源文件', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const outside = await world()
    const source = await seedFile(join(outside.home, 'work', 'notes.txt'), 'exclusive')
    const dir = fileAliasDirOf(w.home, EXCLUSIVE)
    await mkdir(dirname(dir), { recursive: true })
    await symlink(dirname(source), dir, 'junction')
    const entry = await trashSession(w, sessionA({ files: [{ id: EXCLUSIVE, name: 'notes.txt' }] }))
    const result = await purge(w, entry.id)
    await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} })
    expect(await pathExists(source)).toBe(true)
    expect(result.attachments?.skipped).toBeDefined()
  })

  it('别名桶中出现与对象无关的普通文件时，保留整组文件并报告跳过', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const object = await seedFile(attachmentPathOf(w.home, 'file', EXCLUSIVE), 'exclusive')
    const alias = await seedAlias(w.home, EXCLUSIVE, 'a.pdf')
    const other = await seedFile(join(dirname(alias), 'other.txt'), 'unrelated')
    const entry = await trashSession(w, sessionA({ files: [{ id: EXCLUSIVE, name: 'a.pdf' }] }))
    const result = await purge(w, entry.id)
    expect(await pathExists(other)).toBe(true)
    expect(await pathExists(object)).toBe(true)
    expect(await pathExists(alias)).toBe(true)
    expect(result.attachments?.skipped).toBeDefined()
  })

  it('请求图片缓存的前缀目录是联接时，不跟随到库外清理', async () => {
    const w = await world({ host: hostOptions([]) })
    const outside = await world()
    const source = await seedFile(join(outside.home, 'work', 'a'.repeat(64)), 'keep')
    const root = join(w.home, 'cache', 'attachments', 'request-images')
    await mkdir(root, { recursive: true })
    await symlink(dirname(source), join(root, 'aa'), 'junction')
    const result = okValue(await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} }))
    expect(await pathExists(source)).toBe(true)
    expect(result).toMatchObject({ removed: 0 })
  })

  it('$DSH_HOME 之外的源文件不碰（附件清理只有推导路径这一条删除入口）', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const source = `${w.home}-source.png`
    await seedFile(source, 'the original file')
    const imagePath = await seedImage(w.home, EXCLUSIVE)
    const entry = await trashSession(w, sessionA({ images: [EXCLUSIVE] }))
    try {
      expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 1 })
      expect(await pathExists(imagePath)).toBe(false)
      expect(await pathExists(source)).toBe(true)
    } finally {
      await rm(source, { force: true })
    }
  })

  it('剩余引用源读不出 ⇒ 整趟跳过（fail closed）：图片保留，回执带跳过原因', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    // 一条活动会话目录里只有明文日志（没有规范 zstd 日志）：引用扫描读它不出 ⇒ 不许证明独占。
    const plainDir = sessionDirOf(w.home, { sessionId: 'session-plain', projectDir: PROJECT_DIR })
    await seedFile(join(plainDir, 'session.jsonl'), '{"type":"session","version":4,"id":"session-plain"}\n')
    const imagePath = await seedImage(w.home, EXCLUSIVE)
    const entry = await trashSession(w, sessionA({ images: [EXCLUSIVE] }))

    const value = await purge(w, entry.id)
    expect(value.attachments).toMatchObject({ removed: 0, freedBytes: 0 })
    expect(value.attachments?.skipped).toContain('读不到剩余引用源')
    expect(await pathExists(imagePath)).toBe(true)
  })

  it('真机形态的 0 字节 session.lock 不算「读不懂」：独占图片照清', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const imagePath = await seedImage(w.home, EXCLUSIVE)
    const sessionDir = await seedSession(w.home, sessionA({ images: [EXCLUSIVE] }))
    await seedFile(join(sessionDir, 'session.lock'), '')
    const entry = entryOutcomeOf(pick(await w.apply('delete', ['session-a']), 0))

    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 1 })
    expect(await pathExists(imagePath)).toBe(false)
  })

  it('宿主 0.4.0-rc.1 原生删除残留（~deleting-）不算剩余引用源：半删残留不阻断独占清理', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const imagePath = await seedImage(w.home, EXCLUSIVE)
    await seedSession(w.home, sessionA({ images: [EXCLUSIVE] }))
    const residueDir = join(w.home, 'sessions', PROJECT_DIR, 'session-gone~deleting-a1b2c3d4e5f6')
    await seedFile(join(residueDir, 'partial.tmp'), 'half-deleted')
    const entry = entryOutcomeOf(pick(await w.apply('delete', ['session-a']), 0))

    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 1 })
    expect(await pathExists(imagePath)).toBe(false)
  })

  it('empty 的聚合回执带批尾附件合计：两条独占图都清掉', async () => {
    const specs = [sessionA({ images: [EXCLUSIVE] }), sessionA({ sessionId: 'session-b', images: [SECOND] })]
    const w = await world({ host: hostOptions(specs) })
    const firstPath = await seedImage(w.home, EXCLUSIVE)
    const secondPath = await seedImage(w.home, SECOND)
    const cacheFinal = await seedFile(
      join(w.home, 'cache', 'attachments', 'request-images', 'aa', 'a'.repeat(64)),
      'cache',
    )
    for (const spec of specs) await seedSession(w.home, spec)
    await w.apply('delete', ['session-a', 'session-b'])

    const cleared = await w.empty()
    expect(cleared.attachments).toMatchObject({ removed: 2, freedBytes: 6, failed: 0 })
    expect(await pathExists(firstPath)).toBe(false)
    expect(await pathExists(secondPath)).toBe(false)
    expect(await pathExists(cacheFinal)).toBe(false)
  })

  it('孤儿附件：报告只数无人引用的图片，清理只删它，共享引用保留', async () => {
    const live = sessionA({ sessionId: 'session-live', images: [SHARED] })
    const w = await world({ host: hostOptions([live]) })
    const orphanPath = await seedImage(w.home, EXCLUSIVE)
    const sharedPath = await seedImage(w.home, SHARED)
    await seedSession(w.home, live)

    const report = okValue(await w.request(ROUTES.attachmentOrphans.path)) as AttachmentOrphanReportWire
    expect(report.count).toBe(1)
    expect(report.items.map((item) => item.attachmentId)).toEqual([EXCLUSIVE])
    expect(report.totalBytes).toBe(3)

    const cleaned = okValue(await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} })) as {
      removed: number
      freedBytes: number
      failed: number
    }
    expect(cleaned).toMatchObject({ removed: 1, freedBytes: 3, failed: 0 })
    expect(await pathExists(orphanPath)).toBe(false)
    expect(await pathExists(sharedPath)).toBe(true)
  })

  it('维护档检查与清理也覆盖请求图片缓存（没有孤儿附件时也能清）', async () => {
    const w = await world({ host: hostOptions([]) })
    const cacheRoot = join(w.home, 'cache', 'attachments', 'request-images')
    const cacheHash = 'a'.repeat(64)
    const cacheFinal = await seedFile(join(cacheRoot, 'aa', cacheHash), 'cache')

    const report = okValue(await w.request(ROUTES.attachmentOrphans.path)) as AttachmentOrphanReportWire
    expect(report).toMatchObject({ count: 0, totalBytes: 0, items: [], cache: { files: 1, bytes: 5 } })

    const cleaned = okValue(await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} })) as {
      removed: number
      freedBytes: number
      failed: number
    }
    expect(cleaned).toMatchObject({ removed: 1, freedBytes: 5, failed: 0 })
    expect(await pathExists(cacheFinal)).toBe(false)
  })

  it('未声明附件范围时只预览和清理图片，彻底删除也不越界', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const image = await seedImage(w.home, EXCLUSIVE)
    const file = await seedFile(attachmentPathOf(w.home, 'file', EXCLUSIVE), 'exclusive')
    const alias = await seedAlias(w.home, EXCLUSIVE, 'a.pdf')
    const cache = await seedFile(join(w.home, 'cache', 'attachments', 'request-images', 'aa', 'a'.repeat(64)), 'cache')
    const entry = await trashSession(w, sessionA({ images: [EXCLUSIVE], files: [{ id: EXCLUSIVE, name: 'a.pdf' }] }))
    const headers = { 'content-type': 'application/json' }
    okValue(
      await w.request(ROUTES.apply.path, { method: 'POST', body: purgeBody(await w.list(), [entry.id]), headers }),
    )
    expect(await pathExists(image)).toBe(false)
    const orphan = await seedImage(w.home, SECOND)
    const report = okValue(await w.request(ROUTES.attachmentOrphans.path, { headers }))
    expect(report).toMatchObject({ count: 1, items: [{ attachmentId: SECOND }] })
    expect(report).not.toHaveProperty('cache')
    okValue(await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {}, headers }))
    expect(await pathExists(orphan)).toBe(false)
    expect(await pathExists(file)).toBe(true)
    expect(await pathExists(alias)).toBe(true)
    expect(await pathExists(cache)).toBe(true)
    expect(okValue(await w.request(ROUTES.attachmentOrphans.path))).toMatchObject({ count: 1, cache: { files: 1 } })
  })

  it('仅确认清缓存时，不清理检查后出现的附件；未知范围拒绝写入', async () => {
    const w = await world({ host: hostOptions([]) })
    const cache = await seedFile(join(w.home, 'cache', 'attachments', 'request-images', 'aa', 'a'.repeat(64)), 'cache')
    expect(okValue(await w.request(ROUTES.attachmentOrphans.path))).toMatchObject({ count: 0, cache: { files: 1 } })
    const orphan = await seedImage(w.home, SECOND)
    const clean = (scope: string) =>
      w.request(ROUTES.attachmentClean.path, {
        method: 'POST',
        body: {},
        headers: { [ATTACHMENT_SCOPE_HEADER]: scope },
      })
    expect((await clean('unknown')).status).toBe(400)
    expect(await pathExists(cache)).toBe(true)
    expect(okValue(await clean('cache-only'))).toEqual({ removed: 1, freedBytes: 5, failed: 0 })
    expect(await pathExists(cache)).toBe(false)
    expect(await pathExists(orphan)).toBe(true)
  })

  it('只剩 files 别名的普通文件：报告带文件名，按报告项可经宿主文件读面取回字节', async () => {
    const w = await world({ host: hostOptions([]) })
    const FILE = imageIdOf('notes-bytes')
    const alias = `${fileAliasDirOf(w.home, FILE)}/notes.txt`
    await seedFile(alias, 'notes-bytes')

    const report = okValue(await w.request(ROUTES.attachmentOrphans.path)) as AttachmentOrphanReportWire
    expect(report.items).toEqual([{ attachmentId: FILE, kind: 'file', name: 'notes.txt', bytes: 11 }])
    const item = pick(report.items, 0)
    const attachments: AttachmentsPort = {
      available: () => true,
      readImage: async () => {
        throw new AttachmentsUnavailableError()
      },
      async *readFileStream(ref) {
        expect(ref).toEqual({ attachmentId: FILE, name: 'notes.txt', bytes: 11 })
        yield await readFile(alias)
      },
    }
    const query = new URLSearchParams({
      [PARAMS.attachmentId]: item.attachmentId,
      [PARAMS.attachmentKind]: item.kind ?? 'image',
      [PARAMS.attachmentBytes]: String(item.bytes),
      ...(item.name === undefined ? {} : { [PARAMS.attachmentName]: item.name }),
    })
    const response = await readAttachmentResponse({ ...w.deps, attachments }, query)
    const wire = Buffer.isBuffer(response.body)
      ? response.body
      : Buffer.from(await new Response(response.body).arrayBuffer())
    expect(wire.toString('utf8')).toBe('notes-bytes')
    expect(response.contentType).toBe('application/octet-stream')
    const cleaned = okValue(await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} }))
    expect(cleaned).toMatchObject({ removed: 1, freedBytes: 11 })
    expect(await pathExists(alias)).toBe(false)
  })

  it('请求缓存 stat 读不出：检查失败不折成 0，清理把读不出的件计为失败', async () => {
    const fs = createFsPort()
    const w = await world({
      host: hostOptions([]),
      fs: {
        ...fs,
        statFile: async (p) => {
          if (p.includes('/cache/attachments/request-images/')) throw new Error('EACCES: cache')
          return fs.statFile(p)
        },
      },
    })
    const cacheFinal = await seedFile(
      join(w.home, 'cache', 'attachments', 'request-images', 'aa', 'a'.repeat(64)),
      'cache',
    )

    const report = await w.request(ROUTES.attachmentOrphans.path)
    expect(report.body.ok).toBe(false)
    if (!report.body.ok) {
      expect(report.body.error.code).toBe('sessiondelete/io')
      expect(report.body.error.message).toMatch(/请求图片缓存/)
    }

    const cleaned = okValue(await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} })) as {
      removed: number
      freedBytes: number
      failed: number
    }
    expect(cleaned).toMatchObject({ removed: 0, freedBytes: 0, failed: 1 })
    expect(await pathExists(cacheFinal)).toBe(true)
  })

  it('读完旧日志后活体刷盘并退出，未落盘的共享引用仍受保护', async () => {
    const fs = createFsPort()
    const spec = sessionA()
    let live = true
    const w: IntegrationWorld = await world({
      fs: {
        ...fs,
        readFile: async (path) => {
          const oldLog = await fs.readFile(path)
          // 只刷盘退出一次。退出后复核新日志时已没有写入者。
          if (live) {
            await seedSession(w.home, { ...spec, images: [SHARED] })
            live = false
          }
          return oldLog
        },
      },
    })
    w.host.listSessions.mockImplementation(async () => ({
      available: true,
      value: [{ sessionId: spec.sessionId, projectDir: PROJECT_DIR, subagent: false, live }],
    }))
    w.host.readSession.mockResolvedValue({
      session: {},
      events: [{ type: 'user/message', time: 2, data: { content: [imageBlock(SHARED)] } }],
    })
    await seedSession(w.home, spec)
    const shared = await seedImage(w.home, SHARED)
    const orphan = await seedImage(w.home, EXCLUSIVE)
    const result = okValue(await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} }))
    expect(await pathExists(shared)).toBe(true)
    expect(await pathExists(orphan)).toBe(false)
    expect(result).toMatchObject({ removed: 1, failed: 0 })
  })

  it('清理本次列举对象期间新写入的引用同时保护旧图与新图', async () => {
    const fs = createFsPort()
    const w: IntegrationWorld = await world({
      fs: {
        ...fs,
        listDirs: async (path) => {
          if (path.endsWith('/attachments/v1/objects')) {
            await seedImage(w.home, SECOND)
            await seedSession(w.home, sessionA({ images: [SHARED, SECOND] }))
          }
          return fs.listDirs(path)
        },
      },
    })
    const orphan = await seedImage(w.home, EXCLUSIVE)
    const shared = await seedImage(w.home, SHARED)

    const cleaned = okValue(await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} }))
    expect(cleaned).toEqual({ removed: 1, freedBytes: 3, failed: 0 })
    expect(await pathExists(orphan)).toBe(false)
    expect(await pathExists(shared)).toBe(true)
    expect(await pathExists(attachmentPathOf(w.home, 'image', SECOND))).toBe(true)
  })

  it('清理时引用源在列举对象后才读不出，整批跳过零删并说明原因', async () => {
    const fs = createFsPort()
    const w: IntegrationWorld = await world({
      fs: {
        ...fs,
        statFile: async (path) => {
          if (path === orphan) await seedFile(join(sessionDirOf(w.home, sessionA()), 'session.jsonl'), '{}')
          return fs.statFile(path)
        },
      },
    })
    const orphan = await seedImage(w.home, EXCLUSIVE)

    const cleaned = okValue(await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} }))
    expect(cleaned).toMatchObject({ removed: 0, freedBytes: 0, failed: 0 })
    expect(cleaned).toHaveProperty('skipped', expect.stringMatching(/无法判定孤儿/))
    expect(await pathExists(orphan)).toBe(true)
  })

  it('请求缓存目录列不出：检查失败；维护清理跳过缓存并保留原因', async () => {
    const fs = createFsPort()
    const w = await world({
      host: hostOptions([]),
      fs: {
        ...fs,
        listDirs: async (p) => {
          if (p.endsWith('/cache/attachments/request-images')) throw new Error('EACCES: cache dir')
          return fs.listDirs(p)
        },
      },
    })
    const cacheFinal = await seedFile(
      join(w.home, 'cache', 'attachments', 'request-images', 'aa', 'a'.repeat(64)),
      'cache',
    )

    const report = await w.request(ROUTES.attachmentOrphans.path)
    expect(report.body.ok).toBe(false)
    if (!report.body.ok) {
      expect(report.body.error.code).toBe('sessiondelete/io')
      expect(report.body.error.message).toMatch(/请求图片缓存/)
      const error = report.body.error as { details?: { text?: { code?: string } } }
      expect(error.details?.text?.code).toBe('orphan-cache')
    }

    const cleaned = okValue(await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} })) as {
      removed: number
      freedBytes: number
      failed: number
      skipped?: string
      skipReasons?: readonly { raw: string; text?: { code?: string } }[]
    }
    expect(cleaned).toMatchObject({ removed: 0, freedBytes: 0, failed: 0 })
    expect(cleaned.skipped).toMatch(/请求图片缓存清理失败/)
    expect(cleaned.skipReasons?.map((reason) => reason.text?.code)).toEqual(['orphan-cache'])
    expect(await pathExists(cacheFinal)).toBe(true)
  })

  it('引用源与请求缓存都读不出：清理同时保留两条结构化跳过原因', async () => {
    const fs = createFsPort()
    const w = await world({
      host: hostOptions([]),
      fs: {
        ...fs,
        listDirs: async (p) => {
          if (p.endsWith('/cache/attachments/request-images')) throw new Error('EACCES: cache dir')
          return fs.listDirs(p)
        },
      },
    })
    await seedFile(join(w.home, 'cache', 'attachments', 'request-images', 'aa', 'a'.repeat(64)), 'cache')
    await seedFile(join(sessionDirOf(w.home, sessionA({ sessionId: 'session-bad' })), 'session.jsonl'), '{}')

    const cleaned = okValue(await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} })) as {
      removed: number
      freedBytes: number
      failed: number
      skipped?: string
      skipReasons?: readonly { raw: string; text?: { code?: string } }[]
    }
    expect(cleaned).toMatchObject({ removed: 0, freedBytes: 0, failed: 0 })
    expect(cleaned.skipped).toMatch(/无法判定孤儿/)
    expect(cleaned.skipped).toMatch(/请求图片缓存清理失败/)
    expect(cleaned.skipReasons?.map((reason) => reason.text?.code)).toEqual(['orphan-refs', 'orphan-cache'])
    expect(cleaned.skipReasons?.map((reason) => reason.raw).join('；')).toBe(cleaned.skipped)
  })

  it('引用源读不出时维护清理仍失效请求缓存，跳过原因保留', async () => {
    const w = await world({ host: hostOptions([]) })
    const cacheFinal = await seedFile(
      join(w.home, 'cache', 'attachments', 'request-images', 'aa', 'a'.repeat(64)),
      'cache',
    )
    await seedFile(join(sessionDirOf(w.home, sessionA({ sessionId: 'session-bad' })), 'session.jsonl'), '{}')

    const cleaned = okValue(await w.request(ROUTES.attachmentClean.path, { method: 'POST', body: {} })) as {
      removed: number
      freedBytes: number
      failed: number
      skipped?: string
    }
    expect(cleaned).toMatchObject({ removed: 1, freedBytes: 5, failed: 0 })
    expect(cleaned.skipped).toMatch(/无法判定孤儿/)
    expect(await pathExists(cacheFinal)).toBe(false)
  })

  it('只在队列消息（agent/inbox/spliced）里引用的独占图片随彻底删除清掉', async () => {
    const spec = sessionA()
    const w = await world({ host: hostOptions([spec]) })
    const imagePath = await seedImage(w.home, EXCLUSIVE)
    await writeSessionLog(w, spec, 'session.v4.jsonl.zstd', inboxImageLogLines(spec.sessionId, EXCLUSIVE))
    const entry = entryOutcomeOf(pick(await w.apply('delete', [spec.sessionId]), 0))

    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 1, freedBytes: 3, failed: 0 })
    expect(await pathExists(imagePath)).toBe(false)
  })

  it('存活会话只在队列消息里引用的图片：彻底删除另一条共享会话时保留，孤儿检查也不算它', async () => {
    const live = sessionA({ sessionId: 'session-live' })
    const spec = sessionA({ images: [SHARED] })
    const w = await world({ host: hostOptions([spec, live]) })
    const imagePath = await seedImage(w.home, SHARED)
    await writeSessionLog(w, live, 'session.v4.jsonl.zstd', inboxImageLogLines(live.sessionId, SHARED))
    const entry = await trashSession(w, spec)

    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 0, freedBytes: 0 })
    expect(await pathExists(imagePath)).toBe(true)
    const report = okValue(await w.request(ROUTES.attachmentOrphans.path)) as AttachmentOrphanReportWire
    expect(report.count).toBe(0)
  })

  it('v3 旧格式嵌套 tool-result：待删会话独占图清掉，存活会话共享引用的图保留并在最后引用消失后释放', async () => {
    const live = sessionA({ sessionId: 'session-v3-live' })
    const spec = sessionA()
    const w = await world({ host: hostOptions([spec, live]) })
    const exclusivePath = await seedImage(w.home, EXCLUSIVE)
    const sharedPath = await seedImage(w.home, SHARED)
    await writeSessionLog(w, live, 'session.v3.jsonl.zstd', v3ToolResultLogLines(live.sessionId, [SHARED]))
    // 待删会话同时引用独占图与共享图：两张都进本次删除的候选，SHARED 只能靠存活会话的 v3 嵌套引用保住。
    await writeSessionLog(w, spec, 'session.v3.jsonl.zstd', v3ToolResultLogLines(spec.sessionId, [EXCLUSIVE, SHARED]))
    expect(await pathExists(exclusivePath)).toBe(true)
    expect(await pathExists(sharedPath)).toBe(true)
    const liveDir = sessionDirOf(w.home, live)
    const entry = entryOutcomeOf(pick(await w.apply('delete', [spec.sessionId]), 0))

    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 1, freedBytes: 3, failed: 0 })
    expect(await pathExists(exclusivePath)).toBe(false)
    expect(await pathExists(sharedPath)).toBe(true)
    expect(await pathExists(liveDir)).toBe(true)
    const report = okValue(await w.request(ROUTES.attachmentOrphans.path)) as AttachmentOrphanReportWire
    expect(report.count).toBe(0)

    // 最后一个有效引用消失后，共享图按既有清理策略释放。
    const liveEntry = entryOutcomeOf(pick(await w.apply('delete', [live.sessionId]), 0))
    expect((await purge(w, liveEntry.id)).attachments).toMatchObject({ removed: 1, freedBytes: 3, failed: 0 })
    expect(await pathExists(sharedPath)).toBe(false)
  })
})
