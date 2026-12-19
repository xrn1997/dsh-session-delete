/**
 * Node 半行为级集成：附件红线在真盘上的完整闭环。
 *
 * 只走路由入口：移入回收站（`/apply delete`）→ 彻底删除（`/apply purge`）/ 清空（`/empty`），
 * 断言落在**真文件系统**上：`.dsh` 内独占的图片副本随永久删除消失，共享引用 / 普通文件 / 源文件
 * 一个字节都不动；剩余引用源读不出时整趟跳过（fail closed）。
 *
 * 附件库布局、引用扫描与删除判据都是生产实现（`src/server/services/trash/attachments.ts`）；
 * 替身只有宿主身份端口与内存 storage 域（见 `support/api.ts`）。
 */
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFsPort } from '../../../src/server/adapters/ports/fs-port.js'
import { attachmentPathOf } from '../../../src/server/services/trash/attachments.js'
import { ROUTES } from '../../../src/shared/routes.js'
import type { AttachmentOrphanReportWire } from '../../../src/shared/wire.js'
import type { FakeHostOptions } from '../../support/fake-deps.js'
import { pick } from '../../support/fixture.js'
import { createWorld, entryOutcomeOf, okValue, purgeOutcomeOf, type IntegrationWorld } from './support/api.js'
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

  it('storages 下的 JSON 引用也算剩余引用源：图片保留', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const imagePath = await seedImage(w.home, SHARED)
    await seedFile(join(w.home, 'storages', 'index.json'), JSON.stringify({ refs: [SHARED] }))
    const entry = await trashSession(w, sessionA({ images: [SHARED] }))

    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 0 })
    expect(await pathExists(imagePath)).toBe(true)
  })

  it('cache 下的 JSON 引用也算剩余引用源：图片保留', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const imagePath = await seedImage(w.home, SHARED)
    await seedFile(join(w.home, 'cache', 'derived', 'projection.json'), `{"attachment":"${SHARED}"}`)
    const entry = await trashSession(w, sessionA({ images: [SHARED] }))

    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 0 })
    expect(await pathExists(imagePath)).toBe(true)
  })

  it('普通文件附件（file-objects）与 v2 / tmp 目录不碰：只清 objects 里的图片', async () => {
    const w = await world({ host: hostOptions([sessionA()]) })
    const imagePath = await seedImage(w.home, EXCLUSIVE)
    const fileObject = await seedFile(attachmentPathOf(w.home, 'file', EXCLUSIVE), 'pdf-bytes')
    const v2Object = await seedFile(join(w.home, 'attachments', 'v2', 'objects', 'aa', 'xx'), 'v2')
    const tmpObject = await seedFile(join(w.home, 'attachments', 'tmp', 'tmp-file'), 'tmp')
    const entry = await trashSession(w, sessionA({ images: [EXCLUSIVE], files: [{ id: EXCLUSIVE, name: 'a.pdf' }] }))

    expect((await purge(w, entry.id)).attachments).toMatchObject({ removed: 1 })
    expect(await pathExists(imagePath)).toBe(false)
    expect(await pathExists(fileObject)).toBe(true)
    expect(await pathExists(v2Object)).toBe(true)
    expect(await pathExists(tmpObject)).toBe(true)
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

  it('/empty 的聚合回执带批尾附件合计：两条独占图都清掉', async () => {
    const specs = [sessionA({ images: [EXCLUSIVE] }), sessionA({ sessionId: 'session-b', images: [SECOND] })]
    const w = await world({ host: hostOptions(specs) })
    const firstPath = await seedImage(w.home, EXCLUSIVE)
    const secondPath = await seedImage(w.home, SECOND)
    for (const spec of specs) await seedSession(w.home, spec)
    await w.apply('delete', ['session-a', 'session-b'])

    const cleared = await w.empty()
    expect(cleared.attachments).toMatchObject({ removed: 2, freedBytes: 6, failed: 0 })
    expect(await pathExists(firstPath)).toBe(false)
    expect(await pathExists(secondPath)).toBe(false)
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

  it('清理本次列举对象期间出现读不出的引用源，整批跳过并说明复核失败', async () => {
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
    expect(cleaned).toHaveProperty('skipped', expect.stringMatching(/无法复核独占/))
    expect(await pathExists(orphan)).toBe(true)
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
