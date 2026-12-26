import { randomBytes } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { projectDirOfCwd } from '../../../src/server/adapters/ports/host-port.js'
import { externalPresenceSnapshot } from '../../../src/server/services/trash/external-sessions.js'
import { ROUTES } from '../../../src/shared/routes.js'
import { WIRE_VALUE_GUARDS, type IntegrationRowWire } from '../../../src/shared/wire.js'
import { pick } from '../../support/fixture.js'
import { createWorld, okValue, type IntegrationWorld } from './support/api.js'
import { CWD, seedFile, seedSession, sessionLogLines, zstdFrame } from './support/world.js'

// 真正核对头部归属时，目录键必须从日志夹具的 cwd 派生。
const PROJECT_DIR = projectDirOfCwd(CWD)

async function rows(w: IntegrationWorld) {
  const value = okValue(await w.request(ROUTES.integrations.path))
  if (!WIRE_VALUE_GUARDS.integrations(value)) throw Error('invalid integrations response')
  return value.sources.flatMap((source) => source.groups.flatMap((group) => group.members))
}

function request(w: IntegrationWorld, row: IntegrationRowWire, before?: number) {
  return w.request(ROUTES.integrationDetail.path, {
    method: 'POST',
    body: { sessionId: row.sessionId, readKey: row.readKey, before },
  })
}

async function detail(w: IntegrationWorld, row: IntegrationRowWire, before?: number) {
  const value = okValue(await request(w, row, before))
  if (!WIRE_VALUE_GUARDS.integrationDetail(value)) throw Error('invalid integration detail')
  return value
}

async function current(w: IntegrationWorld, sessionId: string) {
  const folder = join(w.home, 'bot')
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'state.json'), JSON.stringify({ version: 1, bots: { demo: { sessionId } } }))
}

it('其他会话 · 宿主当前绑定未归档，正文按需可读，归档和移入权限不变', async () => {
  const sessionId = 'session-current'
  const identity = { sessionId, projectDir: projectDirOfCwd('project'), subagent: false }
  const w = await createWorld({
    host: {
      corpus: [identity],
      archivedIds: [],
      archived: () => false,
      projectDirOf: identity.projectDir,
      logs: {
        [sessionId]: {
          session: { createdAt: 1, cwd: 'project' },
          events: [
            {
              type: 'user/message',
              time: 2,
              data: { source: { kind: 'user' }, content: [{ type: 'text', text: '最新提问' }] },
            },
          ],
        },
      },
    },
  })
  onTestFinished(() => w.cleanup())
  await seedSession(w.home, { ...identity, cwd: 'project' })
  await current(w, 'current')
  const row = pick(await rows(w), 0)
  expect(row).toMatchObject({ sessionId, location: 'session', reason: 'protected', movable: false, archived: false })
  expect(w.host.readSession).not.toHaveBeenCalled()
  expect(w.host.titleSnapshots).not.toHaveBeenCalled()
  expect(row.readKey).toMatch(/^[a-f0-9]{64}$/u)
  expect(await detail(w, row)).toMatchObject({
    sessionId,
    cwd: 'project',
    blocks: [{ kind: 'user', text: '最新提问' }],
    prompts: [{ preview: '最新提问' }],
  })
  expect(w.host.readSession).toHaveBeenCalledTimes(1)
  expect((await w.request(ROUTES.archiveDetail.path, { method: 'POST', body: { sessionId } })).body).toMatchObject({
    ok: false,
  })
  expect(await w.apply('delete', [sessionId])).toMatchObject([{ ok: false, error: { code: 'sessiondelete/live' } }])
  expect((await request(w, { ...row, sessionId: 'unlisted' })).body).toMatchObject({ ok: false })
  expect((await request(w, { ...row, readKey: 'f'.repeat(64) })).body).toMatchObject({ ok: false })
  await current(w, 'new-current')
  expect((await request(w, row)).body).toMatchObject({ ok: false })
  expect(w.host.readSession).toHaveBeenCalledTimes(1)
})

const archive = 'sessions-archive'
const plain = 'session.v4.jsonl'

it.each([
  [join(archive, 'plain-workspace'), false],
  [join('dsh-bot-session-recovery', 'a'.repeat(64)), true],
  [join(archive, 'private-workspace'), true],
] as const)('其他会话 · %s 按头定位，正文跨帧分页且提问目录只发一次', async (root, compressed) => {
  const w = await createWorld()
  onTestFinished(() => w.cleanup())
  const sessionId = 'session-external'
  const lines = [pick(sessionLogLines({ sessionId }), 0)]
  for (let i = 0; i < 50; i++) lines.push(pick(sessionLogLines({ sessionId, text: `提问${i}` }), 1))
  const content = compressed
    ? Buffer.concat([zstdFrame(lines.slice(0, 20)), zstdFrame(lines.slice(20))])
    : Buffer.from(lines.join('\n') + '\n')
  const file = await seedFile(join(w.home, root, sessionId, compressed ? plain + '.zstd' : plain), content)
  await current(w, 'external')
  const list = await rows(w)
  expect(JSON.stringify(list)).not.toMatch(/提问|private-workspace|session\.v4/)
  expect(list).toHaveLength(2)
  const row = pick(list, 1)
  expect(row).toMatchObject({ sessionId, location: 'external', movable: false })
  expect(row.readKey).toMatch(/^[a-f0-9]{64}$/u)
  const tail = await detail(w, row)
  expect(tail).toMatchObject({ sessionId, source: 'external', userMessageCount: 50 })
  expect(tail.prompts).toHaveLength(50)
  if (tail.olderCursor === null) throw new Error('missing cursor')
  const head = await detail(w, pick(list, 0), tail.olderCursor)
  expect(head.prompts).toBeUndefined()
  expect(head.olderCursor).toBeNull()
  expect([...head.blocks, ...tail.blocks].map((b) => (b.kind === 'user' ? b.text : null))).toEqual(
    Array.from({ length: 50 }, (_, i) => `提问${i}`),
  )
  expect(w.host.readSession).not.toHaveBeenCalled()
  expect(await readFile(file)).toEqual(content)
})

it('其他会话 · 同 ID 的多份独立归档按分组稳定排列并分别读，无法确定来源的关联不猜位置', async () => {
  const w = await createWorld()
  onTestFinished(() => w.cleanup())
  const sessionId = 'example'
  await current(w, sessionId)
  for (const workspace of ['private-b', 'private-a', 'private-c']) {
    await seedFile(
      join(w.home, archive, workspace, sessionId, plain),
      sessionLogLines({ sessionId, text: workspace }).join('\n') + '\n',
    )
  }
  const list = await rows(w)
  expect(list).toHaveLength(4)
  expect(list.every((row) => row.location === 'conflict' && !row.movable)).toBe(true)
  expect(pick(list, 0).readKey).toBeUndefined()
  expect(JSON.stringify(list)).not.toContain('private')
  const copies = list.slice(1)
  expect(new Set(copies.map((row) => row.readKey)).size).toBe(3)
  expect(copies.map((row) => row.order)).toEqual([1, 2, 3])
  const texts = await Promise.all(
    copies.map(async (row) => {
      const block = pick((await detail(w, row)).blocks, 0)
      return block.kind === 'user' ? block.text : null
    }),
  )
  expect(texts).toEqual(['private-a', 'private-b', 'private-c'])
})

it('其他会话 · 外部日志的坏邻居不挡正文，换成同 ID 的新文件后旧键失效，不回传路径或私有内容', async () => {
  const w = await createWorld()
  onTestFinished(() => w.cleanup())
  const root = join(w.home, archive, 'private-location')
  await seedFile(join(root, 'bad', plain), 'not JSON\n')
  const sessionId = 'good'
  const file = await seedFile(join(root, sessionId, plain), sessionLogLines({ sessionId }).join('\n') + '\n')
  const row = pick(await rows(w), 0)
  expect(await detail(w, row)).toMatchObject({ blocks: [{ kind: 'user', text: '你好' }] })
  await rename(file, join(root, 'old.json'))
  await writeFile(file, sessionLogLines({ sessionId, text: 'NEVER-REPORT' }).join('\n') + '\n')
  const response = await request(w, row)
  expect(response.body).toMatchObject({ ok: false })
  expect(JSON.stringify(response.body)).not.toMatch(/private-location|NEVER-REPORT|session\.v4/)
  expect(await detail(w, pick(await rows(w), 0))).toMatchObject({ blocks: [{ text: 'NEVER-REPORT' }] })
  expect((await w.request(ROUTES.attachmentOrphans.path)).body).toMatchObject({ ok: false })
})

it('其他会话 · 宿主无法回放时只读已核实的原始日志，正文读取不重扫列表，替换身份后拒读', async () => {
  const sessionId = 'session-local'
  const identity = { sessionId, projectDir: PROJECT_DIR, subagent: false, createdAt: 10 }
  const w = await createWorld({ host: { corpus: [identity], projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  const dir = await seedSession(w.home, { ...identity, text: '盘上原文' })
  await current(w, 'local')
  const row = pick(await rows(w), 0)
  w.host.listSessions.mockClear()
  expect(await detail(w, row)).toMatchObject({ sessionId, source: 'session', blocks: [{ text: '盘上原文' }] })
  expect(w.host.listSessions).not.toHaveBeenCalled()
  await seedSession(w.home, { ...identity, createdAt: 11, text: '同名新记录' })
  expect((await request(w, row)).body).toMatchObject({ ok: false })
  await writeFile(join(dir, plain + '.zstd'), zstdFrame(sessionLogLines({ ...identity, sessionId: 'other' })))
  expect((await request(w, row)).body).toMatchObject({ ok: false })
  const pathRequest = await w.request(ROUTES.integrationDetail.path, {
    method: 'POST',
    body: { sessionId, readKey: row.readKey, path: dir },
  })
  expect(pathRequest.status).toBe(400)
  expect(JSON.stringify(pathRequest.body)).not.toContain(dir)
})

it('其他会话 · 读宿主的过程中解绑，不能把已失效的正文交给前端', async () => {
  const sessionId = 'old'
  const identity = { sessionId, projectDir: PROJECT_DIR, subagent: false }
  const w = await createWorld({ host: { corpus: [identity] } })
  onTestFinished(() => w.cleanup())
  await seedSession(w.home, identity)
  await current(w, sessionId)
  const row = pick(await rows(w), 0)
  w.host.readSession.mockImplementationOnce(async () => {
    await current(w, 'other')
    return { session: { cwd: 'PRIVATE-LOCATION' }, events: [] }
  })
  const response = await request(w, row)
  expect(response.body).toMatchObject({ ok: false })
  expect(JSON.stringify(response.body)).not.toContain('PRIVATE-LOCATION')
})

it('其他会话 · 尚未落盘的活体支持读取，身份变化后旧键拒读', async () => {
  const sessionId = 'active'
  const identity = { sessionId, projectDir: projectDirOfCwd('a'), subagent: false, live: true, createdAt: 7 }
  const w = await createWorld({
    host: {
      corpus: [identity],
      live: () => true,
      logs: { [sessionId]: { session: { cwd: 'a', createdAt: 7 }, events: [] } },
    },
  })
  onTestFinished(() => w.cleanup())
  await current(w, sessionId)
  const row = pick(await rows(w), 0)
  expect(row).toMatchObject({ sessionId, location: 'session', movable: false })
  expect(await detail(w, row)).toMatchObject({ cwd: 'a' })
  w.host.readSession.mockResolvedValueOnce({ session: { cwd: 'b', createdAt: 7 }, events: [] })
  expect((await request(w, row)).body).toMatchObject({ ok: false })
  w.host.readSession.mockResolvedValueOnce({ session: { createdAt: 7 }, events: [] })
  expect((await request(w, row)).body).toMatchObject({ ok: false })
  w.host.readSession.mockResolvedValueOnce({ session: { cwd: 'a' }, events: [] })
  expect((await request(w, row)).body).toMatchObject({ ok: false })
})

it('其他会话 · 语料读取故障不影响独立副本，所有关联禁止写入', async () => {
  const w = await createWorld()
  onTestFinished(() => w.cleanup())
  await current(w, 'missing')
  const sessionId = 'external'
  await seedFile(join(w.home, archive, 'ws', sessionId, plain), sessionLogLines({ sessionId }).join('\n') + '\n')
  w.host.listSessions.mockRejectedValueOnce(new Error('PRIVATE'))
  const list = await rows(w)
  expect(list.every((row) => !row.movable)).toBe(true)
  expect(await detail(w, pick(list, 1))).toMatchObject({ sessionId, source: 'external', blocks: [{ text: '你好' }] })
  expect(JSON.stringify(list)).not.toContain('PRIVATE')
})

it('其他会话 · 即使日志存在，宿主明确拒绝回放也不会绕过权限', async () => {
  const identity = { sessionId: 'private', projectDir: PROJECT_DIR, subagent: false }
  const w = await createWorld({ host: { corpus: [identity] } })
  onTestFinished(() => w.cleanup())
  await seedSession(w.home, identity)
  await current(w, identity.sessionId)
  w.host.readSession.mockRejectedValueOnce(Object.assign(new Error('PRIVATE'), { code: 'EACCES' }))
  const response = await request(w, pick(await rows(w), 0))
  expect(response.body).toMatchObject({ ok: false })
  expect(JSON.stringify(response.body)).not.toContain('PRIVATE')
})

it.each([false, true])('其他会话 · 完整末行可显示但不能用作附件清理证明，压缩=%s', async (compressed) => {
  const w = await createWorld()
  onTestFinished(() => w.cleanup())
  const sessionId = 'without-newline'
  const content = Buffer.from(sessionLogLines({ sessionId, text: '未换行的末条' }).join('\n'))
  await seedFile(
    join(w.home, archive, 'demo', sessionId, compressed ? plain + '.zstd' : plain),
    compressed ? zstdCompressSync(content) : content,
  )
  const row = pick(await rows(w), 0)
  expect(await detail(w, row)).toMatchObject({ blocks: [{ text: '未换行的末条' }] })
  expect((await w.request(ROUTES.attachmentOrphans.path)).body).toMatchObject({ ok: false })
})

it.each(['大压缩帧', '高压缩比'])('其他会话 · %s 仅读首行建清单，按需读取完整日志', async (kind) => {
  const w = await createWorld()
  onTestFinished(() => w.cleanup())
  const sessionId = 'large'
  const text =
    'large-first-frame-' + (kind === '大压缩帧' ? randomBytes(1024 * 1024).toString('base64') : 'x'.repeat(1024 * 1024))
  const log = zstdFrame(sessionLogLines({ sessionId, text }))
  expect(log.length > 64 * 1024).toBe(kind === '大压缩帧')
  await seedFile(join(w.home, archive, 'demo', sessionId, plain + '.zstd'), log)
  const row = pick(await rows(w), 0)
  expect(JSON.stringify(row)).not.toContain('large-first-frame-')
  const block = pick((await detail(w, row)).blocks, 0)
  expect(block).toMatchObject({ kind: 'user', truncated: true })
  expect(block.kind === 'user' && block.text).toContain('large-first-frame-')
  expect(await (await externalPresenceSnapshot(w.home))()).toEqual([sessionId])
})

it('其他会话 · 恢复目录里有无效分组时仍展示合法分组，保留旧代日志但只预览 v4', async () => {
  const w = await createWorld()
  onTestFinished(() => w.cleanup())
  const root = join(w.home, 'dsh-bot-session-recovery')
  const sessionId = 'multiple-versions'
  const dir = join(root, 'b'.repeat(64), sessionId)
  await mkdir(join(root, 'invalid'), { recursive: true })
  await seedFile(join(dir, 'session.v3.jsonl.zstd'), zstdFrame(sessionLogLines({ sessionId, text: '过时记录' })))
  await seedFile(join(dir, plain + '.zstd'), zstdFrame(sessionLogLines({ sessionId, text: '最新一代' })))
  const row = pick(await rows(w), 0)
  expect(row).toMatchObject({ sessionId, reason: 'incomplete', movable: false })
  expect(await detail(w, row)).toMatchObject({ blocks: [{ text: '最新一代' }] })
  expect((await w.request(ROUTES.attachmentOrphans.path)).body).toMatchObject({ ok: false })
})

it('其他会话 · 前缀能识别，正文损坏时显式失败，不能把剩下几条伪装成完整日志', async () => {
  const w = await createWorld()
  onTestFinished(() => w.cleanup())
  const sessionId = 'broken'
  await seedFile(join(w.home, archive, 'demo', sessionId, plain), sessionLogLines({ sessionId }).join('\n') + '\n{')
  const response = await request(w, pick(await rows(w), 0))
  expect(response.body).toMatchObject({ ok: false, error: { code: 'sessiondelete/io' } })
  expect(JSON.stringify(response.body)).not.toContain(w.home)
})

it('其他会话 · 同 ID 的宿主原件与插件副本可分别读，位置冲突时不能移入', async () => {
  const sessionId = 'session-twin'
  const identity = { sessionId, projectDir: PROJECT_DIR, subagent: false }
  const w = await createWorld({ host: { corpus: [identity], archivedIds: [sessionId], projectDirOf: PROJECT_DIR } })
  onTestFinished(() => w.cleanup())
  await seedSession(w.home, { ...identity, text: '宿主原件' })
  await current(w, 'twin')
  await seedFile(
    join(w.home, archive, 'demo', sessionId, plain),
    sessionLogLines({ sessionId, text: '历史副本' }).join('\n') + '\n',
  )
  const list = await rows(w)
  expect(list).toHaveLength(2)
  expect(list.every((row) => row.location === 'conflict' && !row.movable)).toBe(true)
  const host = pick(list, 0)
  const external = pick(list, 1)
  expect(host).toMatchObject({ sessionId, readSource: 'session' })
  expect(external).toMatchObject({ sessionId, readSource: 'external' })
  expect(await detail(w, host)).toMatchObject({ source: 'session', blocks: [{ text: '宿主原件' }] })
  expect(await detail(w, external)).toMatchObject({ source: 'external', blocks: [{ text: '历史副本' }] })
})

it('其他会话 · 宿主没有清册接口时按索引精确查询项目，不能据此授予写权限', async () => {
  const sessionId = 'session-resident'
  const w = await createWorld({ host: { projectDirOf: PROJECT_DIR, archivedIds: [sessionId] } })
  onTestFinished(() => w.cleanup())
  w.host.listSessions.mockResolvedValue({ available: false })
  await seedSession(w.home, { sessionId, projectDir: PROJECT_DIR, text: '只有持久化头可用' })
  await current(w, 'resident')
  const row = pick(await rows(w), 0)
  expect(row).toMatchObject({ sessionId, location: 'session', movable: false })
  expect(w.host.readSession).not.toHaveBeenCalled()
  expect(await detail(w, row)).toMatchObject({ blocks: [{ text: '只有持久化头可用' }] })
  await seedSession(w.home, { sessionId, projectDir: PROJECT_DIR, createdAt: 51, text: '新身份' })
  expect((await request(w, row)).body).toMatchObject({ ok: false })
  expect(await detail(w, pick(await rows(w), 0))).toMatchObject({ blocks: [{ text: '新身份' }] })
})

it('其他会话 · 内存中闲置的会话没有运行中的任务，仍可通过宿主头核实', async () => {
  const sessionId = 'idle'
  const identity = { sessionId, projectDir: projectDirOfCwd('project'), live: true, subagent: false }
  const w = await createWorld({
    host: {
      corpus: [identity],
      projectDirOf: identity.projectDir,
      live: () => false,
      logs: { [sessionId]: { session: { cwd: 'project' }, events: [] } },
    },
  })
  onTestFinished(() => w.cleanup())
  await current(w, sessionId)
  const row = pick(await rows(w), 0)
  expect(await detail(w, row)).toMatchObject({ sessionId, source: 'session', cwd: 'project' })
  w.host.projectDirOf.mockResolvedValue(projectDirOfCwd('moved'))
  expect((await request(w, row)).body).toMatchObject({ ok: false })
})

it('其他会话 · 归档同目录的附加元数据不能遮蔽唯一 v4 日志，也不能作为完整性证明', async () => {
  const w = await createWorld()
  onTestFinished(() => w.cleanup())
  const sessionId = 'with-metadata'
  const dir = join(w.home, archive, 'project', sessionId)
  await seedFile(join(dir, plain), sessionLogLines({ sessionId, text: '唯一正文' }).join('\n') + '\n')
  await seedFile(join(dir, 'metadata.json'), '{"source":"DO-NOT-READ"}')
  const row = pick(await rows(w), 0)
  expect(row).toMatchObject({ sessionId, movable: false, reason: 'incomplete' })
  expect(await detail(w, row)).toMatchObject({ blocks: [{ text: '唯一正文' }] })
  expect((await w.request(ROUTES.attachmentOrphans.path)).body).toMatchObject({ ok: false })
  await seedFile(join(dir, plain + '.zstd'), zstdFrame(sessionLogLines({ sessionId, text: '另一份' })))
  expect(await rows(w)).toEqual([])
  expect((await request(w, row)).body).toMatchObject({ ok: false })
})

it('其他会话 · 宿主清册异常时同 ID 的外部副本不能顶替当前绑定', async () => {
  const sessionId = 'session-shared-id'
  const w = await createWorld()
  onTestFinished(() => w.cleanup())
  await current(w, sessionId)
  await seedFile(
    join(w.home, archive, 'project', sessionId, plain),
    sessionLogLines({ sessionId, text: '只属于副本' }).join('\n') + '\n',
  )
  w.host.listSessions.mockRejectedValueOnce(new Error('unavailable'))
  const list = await rows(w)
  const index = pick(list, 0)
  expect(index).toMatchObject({ role: 'current', movable: false })
  expect(index.readKey).toBeUndefined()
  expect(await detail(w, pick(list, 1))).toMatchObject({ source: 'external', blocks: [{ text: '只属于副本' }] })
})

it('其他会话 · 清册缺少创建时间时也不能把替换后的同名会话拼到旧页', async () => {
  const sessionId = 'undated'
  const identity = { sessionId, projectDir: PROJECT_DIR, subagent: false }
  const w = await createWorld({ host: { corpus: [identity] } })
  onTestFinished(() => w.cleanup())
  await current(w, sessionId)
  await seedSession(w.home, { ...identity, createdAt: 10, text: '被换掉的原文' })
  const row = pick(await rows(w), 0)
  expect(await detail(w, row)).toMatchObject({ blocks: [{ text: '被换掉的原文' }] })
  await seedSession(w.home, { ...identity, createdAt: 11, text: '替换的另一份' })
  expect((await request(w, row, 1)).body).toMatchObject({ ok: false })
})

it('其他会话 · 宿主缺回放时仍拒绝头部归属其他项目的原日志', async () => {
  const sessionId = 'other-project'
  const identity = { sessionId, projectDir: PROJECT_DIR, subagent: false, createdAt: 10 }
  const w = await createWorld({ host: { corpus: [identity] } })
  onTestFinished(() => w.cleanup())
  await current(w, sessionId)
  await seedSession(w.home, { ...identity, cwd: '/wrong', text: '其他项目内容' })
  const response = await request(w, pick(await rows(w), 0))
  expect(response.body).toMatchObject({ ok: false })
  expect(JSON.stringify(response.body)).not.toContain('其他项目内容')
})
