// 回收站单条详情的策略层（`src/server/services/trash/detail.ts`）：块投影、分页游标、工具配对与载荷闸。
//
// 这里的判据都不是口味：注入/推理/工具都要进正文（用户要“全部”），但每块有闸、每页有界；
// 簿记事件不进正文；工具结果按 callId 回填到调用块，跨页也不许把“已完成”误报成“未完成”。
import zlib from 'node:zlib'
import { expect, it, vi } from 'vitest'
import { makeEntryId, type TrashEntry } from '../../../../src/server/services/trash/entry.js'
import { createMemoryManifest } from '../../../support/memory-manifest.js'
import {
  PAGE_BLOCK_LIMIT,
  PAGE_CHAR_LIMIT,
  PER_BLOCK_CHAR_CAP,
  PROMPT_PREVIEW_LIMIT,
  createDetailFold,
  readTrashDetail,
  type DetailDeps,
} from '../../../../src/server/services/trash/detail.js'
import { trashEntry } from '../../../support/world.js'
import { pick } from '../../../support/fixture.js'
import { MAX_SESSION_LOG_BYTES } from '../../../../src/server/services/log/session-log.js'

/** 游标在上一行已被 expect 钉成"有值"：这一判只是让编译器跟上，真没值是夹具与断言脱节，响亮失败。 */
function olderCursorOf(value: number | null): number {
  if (value === null) throw new Error('夹具脱节：olderCursor 应有值')
  return value
}

const DELETED_AT = Date.UTC(2026, 9, 14, 6, 56, 58)
const id = makeEntryId(DELETED_AT, 'session-x')
const rec = (o: unknown) => JSON.stringify(o)
/** 一帧 = 一次 append（真实日志就是这么长出来的） */
const frame = (...lines: string[]) => zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8'))

const entry = (): TrashEntry =>
  trashEntry(id, {
    sessionId: 'session-x',
    workspaceId: 'ws',
    wasArchived: true,
    deletedAt: DELETED_AT,
    title: '清册标题',
    sizeBytes: 1234,
  })

function makeDeps(
  log: Buffer,
  over: { exists?: boolean; files?: string[] | null; rows?: TrashEntry[]; size?: number } = {},
) {
  const fs = {
    exists: vi.fn(async () => over.exists ?? true),
    listFiles: vi.fn(async () => over.files ?? ['session.v4.jsonl.zstd']),
    // 详情读整本前先看大小（`MAX_SESSION_LOG_BYTES`）：缺省 0 = 远低于上限。
    statFile: vi.fn(async () => ({ size: over.size ?? 0 })),
    readFile: vi.fn(async () => log),
  }
  // 详情认的是路由交来的 **raw 行**（/detail 是纯读，不对账）：假件照同一个 seam 造。
  const rows = createMemoryManifest(over.rows ?? [entry()])
  const deps: DetailDeps = { fs, rows: () => rows.list(), home: '/h' }
  return { deps, fs }
}

/** 带 header 的日志（其余记录追加在后面） */
const body = (...lines: Record<string, unknown>[]) =>
  frame(rec({ type: 'session', version: 4, id: 'session-x', createdAt: 10, cwd: 'C:/develop/x' }), ...lines.map(rec))

const userLine = (time: number, text: string) => ({
  type: 'user/message',
  time,
  data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
})
const commandRunLine = (time: number, name: string, args?: string, sourceKind = 'user') => ({
  type: 'command/run',
  time,
  data: {
    commandId: `cmd-${time}`,
    name,
    ...(args === undefined ? {} : { args }),
    source: { kind: sourceKind },
  },
})
const injectionLine = (time: number, kind: string, text: string) => ({
  type: 'user/message',
  time,
  data: { source: { kind }, content: [{ type: 'text', text }] },
})
const asstLine = (time: number, content: unknown[], model?: string) => ({
  type: 'assistant/message',
  time,
  data: { message: { ...(model === undefined ? {} : { source: { provider: 'p', model } }), content } },
})
const toolCallLine = (time: number, callId: string, name: string, args: string) => ({
  type: 'tool/call',
  time,
  data: { callId, name, arguments: args },
})
const toolResultLine = (time: number, callId: string, text: string, isError = false, extra: unknown[] = []) => ({
  type: 'tool/result',
  time,
  data: { message: { toolCallId: callId, isError, content: [{ type: 'text', text }, ...extra] } },
})
const img = (n: number) => ({
  type: 'image',
  attachment: { attachmentId: `sha256:${n.toString(16).padStart(64, '0')}`, mediaType: 'image/png', bytes: 1 },
})

it('按清册定位目录，读出元信息；正文是按日志顺序排的块（user / assistant / tool）', async () => {
  const log = body(
    { type: 'session/title', time: 11, data: { title: '日志标题' } },
    { type: 'turn/start', time: 12 },
    userLine(13, '先看改动'),
    asstLine(14, [{ type: 'text', text: '改动分四层' }], 'm-1'),
    toolCallLine(15, 'c1', 'read', '{"file_path":"a.ts"}'),
  )
  const { deps, fs } = makeDeps(log)
  const detail = await readTrashDetail(deps)(id)

  expect(fs.readFile).toHaveBeenCalledWith(`/h/session-trash/${id}/session.v4.jsonl.zstd`)
  expect(detail).toMatchObject({
    entryId: id,
    cwd: 'C:/develop/x',
    createdAt: 10,
    lastActivity: 15,
    logTitle: '日志标题',
    turnCount: 1,
    userMessageCount: 1,
    assistantMessageCount: 1,
    toolCallCount: 1,
    injectedCount: 0,
    olderCursor: null,
  })
  expect(detail.models).toEqual(['m-1'])
  expect(detail.blocks.map((block) => block.kind)).toEqual(['user', 'assistant', 'tool'])
  expect(detail.blocks[0]).toMatchObject({ kind: 'user', text: '先看改动', truncated: false, attachments: [] })
  expect(detail.blocks[1]).toMatchObject({ kind: 'assistant', text: '改动分四层', truncated: false, attachments: [] })
  expect(detail.blocks[2]).toMatchObject({
    kind: 'tool',
    callId: 'c1',
    name: 'read',
    status: 'unfinished',
    args: '{"file_path":"a.ts"}',
    argsTruncated: false,
    result: '',
    resultTruncated: false,
  })
})

it('宿主注入成为可折叠的 injection 块，sourceKind 原样过线', async () => {
  const log = body(
    userLine(13, '真提问'),
    injectionLine(14, 'agent-instructions', '<system-reminder>…'),
    injectionLine(15, 'runtime-context', 'Current runtime context…'),
    injectionLine(16, 'skill-catalog', 'A skill is…'),
  )
  const detail = await readTrashDetail(makeDeps(log).deps)(id)

  expect(detail.blocks.map((block) => block.kind)).toEqual(['user', 'injection', 'injection', 'injection'])
  expect(detail.blocks[1]).toMatchObject({
    kind: 'injection',
    sourceKind: 'agent-instructions',
    text: '<system-reminder>…',
  })
  expect(detail.blocks[2]).toMatchObject({ kind: 'injection', sourceKind: 'runtime-context' })
  expect(detail.blocks[3]).toMatchObject({ kind: 'injection', sourceKind: 'skill-catalog' })
  expect(detail.userMessageCount).toBe(1)
  expect(detail.injectedCount).toBe(3)
})

it('用户斜杠命令 command/run 成为用户块并进入提问索引；非用户或非提问命令不算', async () => {
  const log = body(
    {
      type: 'command/run',
      time: 12,
      data: { commandId: 'c1', name: 'goal', args: ' 优化界面', source: { kind: 'user' } },
    },
    { type: 'command/run', time: 13, data: { commandId: 'c2', name: 'other', args: ' x', source: { kind: 'tool' } } },
    { type: 'command/run', time: 14, data: { commandId: 'c3', name: 'goal', source: { kind: 'user' } } },
    {
      type: 'command/run',
      time: 15,
      data: { commandId: 'c4', name: 'plan', args: ' 调研界面', source: { kind: 'user' } },
    },
    userLine(16, '怎么回事？'),
  )
  const detail = await readTrashDetail(makeDeps(log).deps)(id)

  expect(detail.blocks.map((block) => block.kind)).toEqual(['user', 'user', 'user'])
  expect(detail.blocks[0]).toMatchObject({
    kind: 'user',
    time: 12,
    text: '/goal 优化界面',
    truncated: false,
    attachments: [],
  })
  expect(detail.blocks[1]).toMatchObject({ kind: 'user', time: 14, text: '/goal' })
  expect(detail.userMessageCount).toBe(3)
  expect(detail.prompts).toEqual([
    { id: '0', at: 12, preview: '/goal 优化界面' },
    { id: '1', at: 14, preview: '/goal' },
    { id: '2', at: 16, preview: '怎么回事？' },
  ])
})

it('plan 命令不重复立用户块：提问来自宿主另写的 user/message，计划模式通知是注入块', async () => {
  const log = body(
    {
      type: 'command/run',
      time: 12,
      data: { commandId: 'c1', name: 'plan', args: ' 调研界面', source: { kind: 'user' } },
    },
    { type: 'plan/mode', time: 13, data: { active: true } },
    injectionLine(14, 'plan-mode', 'The user switched this session to plan mode.'),
    userLine(15, '调研界面'),
  )
  const detail = await readTrashDetail(makeDeps(log).deps)(id)

  expect(detail.blocks.map((block) => block.kind)).toEqual(['injection', 'user'])
  expect(detail.blocks[0]).toMatchObject({ kind: 'injection', sourceKind: 'plan-mode' })
  expect(detail.blocks[1]).toMatchObject({ kind: 'user', time: 15, text: '调研界面' })
  expect(detail.userMessageCount).toBe(1)
  expect(detail.prompts).toEqual([{ id: '1', at: 15, preview: '调研界面' }])
})

it('思考成为 reasoning 块；只含 reasoning + tool-call 的助手消息也计数', async () => {
  const log = body(
    asstLine(12, [
      { type: 'reasoning', text: '想' },
      { type: 'tool-call', name: 'pwsh' },
    ]),
    toolCallLine(13, 'c1', 'pwsh', '{}'),
  )
  const detail = await readTrashDetail(makeDeps(log).deps)(id)

  expect(detail.blocks.map((block) => block.kind)).toEqual(['reasoning', 'tool'])
  expect(detail.blocks[0]).toMatchObject({ kind: 'reasoning', text: '想', truncated: false })
  expect(detail.assistantMessageCount).toBe(1)
  expect(detail.toolCallCount).toBe(1)
})

it('tool/call + tool/result 按 callId 配成一块：成功 / 失败 / 缺结果三态', async () => {
  const log = body(
    toolCallLine(1, 'c1', 'read', '{"path":"a"}'),
    toolResultLine(2, 'c1', '内容'),
    toolCallLine(3, 'c2', 'bash', 'ls'),
    toolCallLine(4, 'c3', 'write', 'x'),
    toolResultLine(5, 'c3', '失败', true),
  )
  const detail = await readTrashDetail(makeDeps(log).deps)(id)

  expect(detail.blocks.map((block) => block.kind)).toEqual(['tool', 'tool', 'tool'])
  expect(detail.blocks[0]).toMatchObject({
    kind: 'tool',
    callId: 'c1',
    name: 'read',
    status: 'ok',
    args: '{"path":"a"}',
    result: '内容',
  })
  expect(detail.blocks[1]).toMatchObject({ kind: 'tool', callId: 'c2', status: 'unfinished', result: '' })
  expect(detail.blocks[2]).toMatchObject({ kind: 'tool', callId: 'c3', status: 'error', result: '失败' })
  expect(detail.toolCallCount).toBe(3)
})

it('附件的两道闸：每块 20、每页 200；文本与计数照旧', async () => {
  const msg = (time: number, count: number) => ({
    type: 'user/message',
    time,
    data: {
      source: { kind: 'user' },
      content: [
        { type: 'text', text: `第${time}条` },
        ...Array.from({ length: count }, (_u, i) => img(time * 100 + i)),
      ],
    },
  })
  const log = body(msg(1, 25), ...Array.from({ length: 11 }, (_u, i) => msg(10 + i, 20)))
  const detail = await readTrashDetail(makeDeps(log).deps)(id)

  expect(pick(detail.blocks, 0).attachments).toHaveLength(20)
  expect(detail.blocks.reduce((sum, block) => sum + block.attachments.length, 0)).toBe(200)
  expect(detail.blocks).toHaveLength(12)
  expect(detail.userMessageCount).toBe(12)
  expect(detail.blocks.every((block) => block.kind === 'user' && block.text.startsWith('第'))).toBe(true)
})

it('单块超限：正文、工具参数、工具结果各自截断并标 truncated', async () => {
  const log = body(
    userLine(1, '0123456789'),
    toolCallLine(2, 'c1', 'bash', '0123456789'),
    toolResultLine(3, 'c1', '0123456789'),
  )
  const detail = await readTrashDetail(makeDeps(log).deps, { perBlockChars: 6, pageBlocks: 30 })(id)

  expect(detail.blocks[0]).toMatchObject({ kind: 'user', text: '012345', truncated: true })
  expect(detail.blocks[1]).toMatchObject({
    kind: 'tool',
    args: '012345',
    argsTruncated: true,
    result: '012345',
    resultTruncated: true,
  })
})

it('分页：尾部一页 + 更早一页，游标拼接后等于全量', async () => {
  const log = body(...Array.from({ length: 40 }, (_unused, i) => userLine(i, `第${i}条`)))
  const { deps } = makeDeps(log)

  const tail = await readTrashDetail(deps, { perBlockChars: 16_000, pageBlocks: 30 })(id)
  expect(tail.blocks).toHaveLength(30)
  expect(tail.blocks[0]).toMatchObject({ kind: 'user', text: '第10条' })
  expect(tail.blocks[29]).toMatchObject({ kind: 'user', text: '第39条' })
  expect(tail.olderCursor).toBe(10)
  expect(tail.userMessageCount).toBe(40)

  const older = await readTrashDetail(deps, { perBlockChars: 16_000, pageBlocks: 30 })(
    id,
    olderCursorOf(tail.olderCursor),
  )
  expect(older.blocks).toHaveLength(10)
  expect(older.blocks[0]).toMatchObject({ kind: 'user', text: '第0条' })
  expect(older.blocks[9]).toMatchObject({ kind: 'user', text: '第9条' })
  expect(older.olderCursor).toBeNull()

  expect([...older.blocks, ...tail.blocks].map((block) => (block.kind === 'user' ? block.text : ''))).toHaveLength(40)
})

it('页级字符闸：尾页只装预算内的后几块，挤出的块在更早页原样取回（不丢、不重）', async () => {
  const text = (i: number) => `${String(i).padStart(3, '0')}${'x'.repeat(97)}`
  const log = body(...Array.from({ length: 6 }, (_unused, i) => userLine(i, text(i))))
  const { deps } = makeDeps(log)
  const limits = { perBlockChars: 16_000, pageBlocks: 30, pageChars: 250 }

  const tail = await readTrashDetail(deps, limits)(id)
  expect(tail.blocks.map((block) => (block.kind === 'user' ? block.text.slice(0, 3) : ''))).toEqual(['004', '005'])
  expect(tail.olderCursor).toBe(4)

  const older = await readTrashDetail(deps, limits)(id, olderCursorOf(tail.olderCursor))
  expect(older.blocks.map((block) => (block.kind === 'user' ? block.text.slice(0, 3) : ''))).toEqual(['002', '003'])
  expect(older.olderCursor).toBe(2)

  const oldest = await readTrashDetail(deps, limits)(id, olderCursorOf(older.olderCursor))
  expect(oldest.blocks.map((block) => (block.kind === 'user' ? block.text.slice(0, 3) : ''))).toEqual(['000', '001'])
  expect(oldest.olderCursor).toBeNull()
})

it('同一 callId 出两块：先出的那块被挤出页，不许把仍在页内的那块误报成未完成', async () => {
  // ADR-0026 决定 3 的不变量：配对认块对象，不认 callId 这一格。
  const log = body(
    toolCallLine(1, 'c1', 'read', '{}'),
    toolCallLine(2, 'c1', 'read', '{}'),
    userLine(3, '垫1'),
    userLine(4, '垫2'),
    userLine(5, '垫3'),
    toolResultLine(6, 'c1', '完成'),
  )
  const detail = await readTrashDetail(makeDeps(log).deps, { perBlockChars: 16_000, pageBlocks: 4 })(id)

  expect(detail.blocks.map((block) => block.kind)).toEqual(['tool', 'user', 'user', 'user'])
  expect(detail.blocks[0]).toMatchObject({ kind: 'tool', callId: 'c1', status: 'ok', result: '完成' })
  expect(detail.toolCallCount).toBe(2)
})

it('同 id 的结果多过待配的块：后到的不改写已经配上结果的块', async () => {
  const log = body(
    toolCallLine(1, 'c1', 'read', '{}'),
    toolResultLine(2, 'c1', '读数'),
    toolResultLine(3, 'c1', '又来一条'),
  )
  const detail = await readTrashDetail(makeDeps(log).deps)(id)

  expect(detail.blocks).toHaveLength(1)
  expect(detail.blocks[0]).toMatchObject({ status: 'ok', result: '读数' })
})

it('调用块没带 callId：照常入页、念未完成，也不接任何结果', async () => {
  const log = body(
    toolCallLine(1, '', 'read', '{}'),
    toolCallLine(2, 'c2', 'read', '{}'),
    toolResultLine(3, 'c2', '结果'),
    toolResultLine(4, '', '串场'),
  )
  const detail = await readTrashDetail(makeDeps(log).deps)(id)

  expect(detail.blocks[0]).toMatchObject({ kind: 'tool', callId: '', status: 'unfinished', result: '' })
  expect(detail.blocks[1]).toMatchObject({ kind: 'tool', callId: 'c2', status: 'ok', result: '结果' })
  expect(detail.toolCallCount).toBe(2)
})

it('条目不在清册 ⇒ sessiondelete/trash-empty，且一次文件读都不做', async () => {
  const { deps, fs } = makeDeps(body({ type: 'turn/start', time: 1 }))
  await expect(readTrashDetail(deps)('nope')).rejects.toMatchObject({ code: 'sessiondelete/trash-empty' })
  expect(fs.listFiles).not.toHaveBeenCalled()
  expect(fs.readFile).not.toHaveBeenCalled()
})

// `/detail` 声明为 pure：清册只走 raw 面（读索引、不对账）。这条钉的是 seam 本身——一次详情读只发生
// 一次 `raw()`；`list()`（对账 + 写行）根本不在这条路上，那是 `/list` 与写动词的面。
it('清册只走 raw 面：一次详情读只发生一次 raw()', async () => {
  const raw = vi.fn(async () => [entry()])
  const deps: DetailDeps = {
    fs: {
      exists: vi.fn(async () => true),
      listFiles: vi.fn(async () => ['session.v4.jsonl.zstd']),
      statFile: vi.fn(async () => ({ size: 0 })),
      readFile: vi.fn(async () => body({ type: 'turn/start', time: 1 })),
    },
    rows: raw,
    home: '/h',
  }
  await expect(readTrashDetail(deps)(id)).resolves.toMatchObject({ entryId: id })
  expect(raw).toHaveBeenCalledTimes(1)
})

it('目录不在 / 目录里没有会话日志 ⇒ sessiondelete/io 带原文', async () => {
  const gone = makeDeps(body({ type: 'turn/start', time: 1 }), { exists: false })
  await expect(readTrashDetail(gone.deps)(id)).rejects.toMatchObject({
    code: 'sessiondelete/io',
    message: /回收站目录不在/,
  })
  const empty = makeDeps(body({ type: 'turn/start', time: 1 }), { files: ['notes.txt'] })
  await expect(readTrashDetail(empty.deps)(id)).rejects.toMatchObject({
    code: 'sessiondelete/io',
    message: /没有会话日志/,
  })
})

// 日志大小没有宿主上限：读整本之前先过显式上限（`MAX_SESSION_LOG_BYTES`，取值的家在
// `src/server/services/log/session-log.ts`）。超限抛 io 带实际字节与上限原文，绝不截成半条正文，也不整本读。
it('日志超过整本读取上限 ⇒ io 带字节原文，且一次 readFile 都不发', async () => {
  const size = MAX_SESSION_LOG_BYTES + 1
  const { deps, fs } = makeDeps(body({ type: 'turn/start', time: 1 }), { size })
  await expect(readTrashDetail(deps)(id)).rejects.toMatchObject({
    code: 'sessiondelete/io',
    message: new RegExp(`会话日志 ${size} 字节超过整本读取上限 ${MAX_SESSION_LOG_BYTES} 字节`),
  })
  expect(fs.readFile).not.toHaveBeenCalled()
})

it('读盘抛 ⇒ sessiondelete/io，原文留在 message 里', async () => {
  const fs = {
    exists: vi.fn(async () => true),
    listFiles: vi.fn(async () => ['session.v4.jsonl.zstd']),
    statFile: vi.fn(async () => ({ size: 0 })),
    readFile: vi.fn(async () => {
      throw new Error('EACCES: permission denied')
    }),
  }
  const rows = createMemoryManifest([entry()])
  const deps: DetailDeps = { fs, rows: () => rows.list(), home: '/h' }
  await expect(readTrashDetail(deps)(id)).rejects.toMatchObject({ code: 'sessiondelete/io', message: /EACCES/ })
})

// 整本读取的 seam 把 stat 与 read 分成两条落点：两条 io 原文各自保留，且 stat 失败时一次 readFile 都不发。
it('日志解不开 ⇒ io 带"第 N 帧"那句原文，绝不回半条正文', async () => {
  const payload = Buffer.from(rec({ type: 'turn/start', time: 1 }) + '\n', 'utf8')
  const blockHeader = (size: number) => {
    const v = 1 | (size << 3) // last=1, type=0 Raw
    return Buffer.from([v & 255, (v >>> 8) & 255, (v >>> 16) & 255])
  }
  const needsDictionary = Buffer.concat([
    // desc=0x01：DID 1 字节（字典 7，本机没有）+ 非单段带 Window + 无 FCS + 不承诺校验和
    // ⇒ 帧边界算得出来，内容必然解不开，正好走"第 N 帧解压失败"那条路
    Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x01, 0x00, 0x07]),
    blockHeader(payload.length),
    payload,
  ])
  const log = Buffer.concat([frame(rec({ type: 'session', createdAt: 1, cwd: 'C:/x' })), needsDictionary])
  await expect(readTrashDetail(makeDeps(log).deps)(id)).rejects.toMatchObject({
    code: 'sessiondelete/io',
    message: /第 2 帧解压失败/,
  })
})

it('同一目录两代并存 ⇒ 读的是最新那代（旧代是截了尾巴的快照，字母序会先撞上它）', async () => {
  // 真机形态（2026-10-16 本机 7 个目录）：换代时老代留在原地，新代是老代迁移后的超集。
  // v3 只到 9/23，v4 一直写到 9/30 ⇒ 读到 v3 就等于把后面那几天的对话整段看不见。
  const v3 = body(userLine(13, '先看改动'), asstLine(14, [{ type: 'text', text: '改动分四层' }]))
  const v4 = body(
    userLine(13, '先看改动'),
    asstLine(14, [{ type: 'text', text: '改动分四层' }]),
    userLine(15, '再来一轮'),
    asstLine(16, [{ type: 'text', text: '第二轮' }]),
  )
  const readFile = vi.fn(async (path: string) => (path.endsWith('session.v3.jsonl.zstd') ? v3 : v4))
  const rows = createMemoryManifest([entry()])
  const deps: DetailDeps = {
    fs: {
      exists: vi.fn(async () => true),
      listFiles: vi.fn(async () => ['session.v3.jsonl.zstd', 'session.v4.jsonl.zstd']),
      statFile: vi.fn(async () => ({ size: 0 })),
      readFile,
    },
    rows: () => rows.list(),
    home: '/h',
  }

  const detail = await readTrashDetail(deps)(id)

  expect(readFile).toHaveBeenCalledWith(`/h/session-trash/${id}/session.v4.jsonl.zstd`)
  expect(detail.blocks.map((block) => (block.kind === 'user' || block.kind === 'assistant' ? block.text : ''))).toEqual(
    ['先看改动', '改动分四层', '再来一轮', '第二轮'],
  )
  expect(detail.lastActivity).toBe(16)
})

it('生产的三个闸就是这三位数字（改它必须是有意的，别让它悄悄漂）', () => {
  expect(PER_BLOCK_CHAR_CAP).toBe(16_000)
  expect(PAGE_BLOCK_LIMIT).toBe(30)
  expect(PAGE_CHAR_LIMIT).toBe(500_000)
})

const kidId = makeEntryId(DELETED_AT, 'session-kid')
const kid = (): TrashEntry =>
  trashEntry(kidId, {
    sessionId: 'session-kid',
    parentEntryId: id,
    deletedAt: DELETED_AT,
    title: '孩子',
    sizeBytes: 55,
  })
const kid2Id = makeEntryId(DELETED_AT, 'session-kid-2')
const kid2 = (): TrashEntry =>
  trashEntry(kid2Id, {
    sessionId: 'session-kid-2',
    parentEntryId: id,
    deletedAt: DELETED_AT,
    title: '孩子二',
    sizeBytes: 66,
  })
const grandkidId = makeEntryId(DELETED_AT, 'session-grandkid')
const grandkid = (): TrashEntry =>
  trashEntry(grandkidId, {
    sessionId: 'session-grandkid',
    parentEntryId: kidId,
    deletedAt: DELETED_AT,
    title: '孙辈',
    sizeBytes: 7,
  })

it('父条目详情带子会话摘要：清册原序、完整清册行形状、指向父的 parentEntryId', async () => {
  // 清册里 kid2 在 kid 前面：摘要必须按这份原序过线，不许按 id 或标题重排
  const { deps } = makeDeps(body(userLine(13, '父的话')), { rows: [entry(), kid2(), kid()] })
  const detail = await readTrashDetail(deps)(id)
  expect(detail.subagents?.map((child) => child.id)).toEqual([kid2Id, kidId])
  expect(detail.subagents?.[1]).toMatchObject({
    id: kidId,
    sessionId: 'session-kid',
    title: '孩子',
    sizeBytes: 55,
    parentEntryId: id,
  })
  expect(detail.subagentsTotal).toBeUndefined()
  expect(detail.subagentsSizeBytes).toBe(121)
})

it('孩子自己的详情没有 subagents 这一格（它不是组根）', async () => {
  const { deps } = makeDeps(body(userLine(13, '孩子的话')), { rows: [entry(), kid()] })
  const detail = await readTrashDetail(deps)(kidId)
  expect(detail.subagents).toBeUndefined()
})

it('折不进这一条的下一代不进展详情段（中间行自己占清单行）', async () => {
  const { deps } = makeDeps(body(userLine(13, '父的话')), { rows: [entry(), kid(), grandkid()] })
  const rootDetail = await readTrashDetail(deps)(id)
  // 根只接住直接孩子；孙辈的父本身也是孩子，折不进根
  expect(rootDetail.subagents?.map((child) => child.id)).toEqual([kidId])
  // 中间行不是组根：孙辈自己占清单行，详情不再重复给入口（ADR-0055 否掉的双入口）
  const childDetail = await readTrashDetail(deps)(kidId)
  expect(childDetail.subagents).toBeUndefined()
})

it('没有孩子的条目缺席这一格（缺席不是空数组）', async () => {
  const detail = await readTrashDetail(makeDeps(body(userLine(13, '独白'))).deps)(id)
  expect(detail.subagents).toBeUndefined()
  expect(detail.subagentsSizeBytes).toBeUndefined()
})

it('子会话摘要过条数闸：只过线前 N 条，总数另走 subagentsTotal', async () => {
  const { deps } = makeDeps(body(userLine(13, '父的话')), { rows: [entry(), kid2(), kid(), grandkid()] })
  const detail = await readTrashDetail(deps, {
    perBlockChars: PER_BLOCK_CHAR_CAP,
    pageBlocks: PAGE_BLOCK_LIMIT,
    subagents: 1,
  })(id)
  expect(detail.subagents).toHaveLength(1)
  expect(detail.subagentsTotal).toBe(2)
  // 合计按全量孩子算：已列只有 1 条，大小仍是 66 + 55。
  expect(detail.subagentsSizeBytes).toBe(121)
})

it('子会话行补 label：日志 `subagent/catalog` 的 label 按 bare id 配到孩子行（与工作中同名）', async () => {
  // 真机判据（2026-11-03 本机回收站）：清册标题是主会话那套起名法，同批子会话撞成同名分不清；
  // label 是委派时的 description，父日志的 `subagent/catalog` 事件逐孩子记着它（可与清册写法不同代）。
  const log = body(
    userLine(13, '父的话'),
    {
      type: 'subagent/catalog',
      time: 14,
      data: { version: 0, childId: 'kid-2', childCreatedAt: 12, mode: 'continuable', label: 'Standards 轴全仓审查' },
    },
    {
      type: 'subagent/catalog',
      time: 15,
      data: {
        version: 0,
        childId: 'session-kid',
        childCreatedAt: 11,
        mode: 'continuable',
        label: 'Spec 轴文档对账审查',
      },
    },
  )
  const { deps } = makeDeps(log, { rows: [entry(), kid2(), kid()] })
  const detail = await readTrashDetail(deps)(id)
  expect(detail.subagents?.map((child) => child.label)).toEqual(['Standards 轴全仓审查', 'Spec 轴文档对账审查'])
})

it('独立子会话（没有父详情可兜）从自己的 `subagent/descriptor` 取 label，随详情过线', async () => {
  // 这是删除时清册标题已经起错、父条目又不在回收站里的存量条目：父日志的 catalog 读不到，
  // 但子会话自己的日志第一帧就有 `subagent/descriptor`，label 与工作中同名（ADR-0058 的边界）。
  const log = body(
    {
      type: 'subagent/descriptor',
      time: 12,
      data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'Standards 轴全仓审查' },
    },
    userLine(13, '孩子自己的话'),
  )
  const { deps } = makeDeps(log)
  const detail = await readTrashDetail(deps)(id)
  expect(detail.label).toBe('Standards 轴全仓审查')
})

it('fork 孩子的清册标题和父/兄弟撞名时，父详情读它自己的日志标题补 label', async () => {
  const parentLog = body(userLine(13, '父的话'))
  const forkKidId = makeEntryId(DELETED_AT, 'session-fork-kid')
  const childLog = frame(
    rec({
      type: 'session',
      version: 4,
      id: 'session-fork-kid',
      createdAt: 10,
      cwd: 'C:/develop/x',
      parentSession: 'session-x',
      isSeeded: true,
    }),
    rec({ type: 'session/title', time: 11, data: { title: '在吗问候 (1)', messageSeqs: [] } }),
  )
  const fs = {
    exists: vi.fn(async () => true),
    listFiles: vi.fn(async () => ['session.v4.jsonl.zstd']),
    statFile: vi.fn(async () => ({ size: 0 })),
    readFile: vi.fn(async (path: string) => (path.includes(forkKidId) ? childLog : parentLog)),
  }
  const rows = createMemoryManifest([
    entry(),
    trashEntry(forkKidId, {
      sessionId: 'session-fork-kid',
      parentEntryId: id,
      deletedAt: DELETED_AT,
      title: '清册标题',
      sizeBytes: 55,
    }),
  ])
  const detail = await readTrashDetail({ fs, rows: () => rows.list(), home: '/h' })(id)
  expect(fs.readFile).toHaveBeenCalledTimes(2)
  expect(detail.subagents?.[0]?.label).toBe('在吗问候 (1)')
})

// ── 提问索引（详情右缘的提问目录用它导航） ──────────────────────────────────────
// 它是**整条会话**的提问，不是这一页的：id 必须是块在整条日志里的序号（跟着分页走的那一格），
// 否则点一句老提问既跳不到位、也补不到那一页。

it('首次读带整条会话的提问索引：id 是块序号、按日志顺序、覆盖未进本页的老提问', async () => {
  const log = body(
    userLine(13, '第一问'),
    asstLine(14, [{ type: 'text', text: '答一' }]),
    userLine(16, '第二问'),
    asstLine(17, [{ type: 'text', text: '答二' }]),
  )
  // 只留最后两块：第二问与答二。第一问在更早的页里，但索引里必须有它。
  const detail = await readTrashDetail(makeDeps(log).deps, {
    perBlockChars: PER_BLOCK_CHAR_CAP,
    pageBlocks: 2,
  })(id)
  expect(detail.blocks.map((block) => block.kind)).toEqual(['user', 'assistant'])
  expect(detail.olderCursor).toBe(2)
  expect(detail.prompts).toEqual([
    { id: '0', at: 13, preview: '第一问' },
    { id: '2', at: 16, preview: '第二问' },
  ])
})

it('command/run 提问同样进入整条会话提问索引并按块序做锚点', async () => {
  const log = body(
    commandRunLine(12, 'goal', ' 第一问'),
    asstLine(13, [{ type: 'text', text: '答一' }]),
    userLine(14, '第二问'),
  )
  const detail = await readTrashDetail(makeDeps(log).deps, {
    perBlockChars: PER_BLOCK_CHAR_CAP,
    pageBlocks: 2,
  })(id)
  expect(detail.blocks.map((block) => block.kind)).toEqual(['assistant', 'user'])
  expect(detail.olderCursor).toBe(1)
  expect(detail.prompts).toEqual([
    { id: '0', at: 12, preview: '/goal 第一问' },
    { id: '2', at: 14, preview: '第二问' },
  ])
})

it('提问索引的预览有界：空白折叠，超长带省略号', async () => {
  const long = `第一行\n\n第二行 ${'很长的正文'.repeat(40)}`
  const detail = await readTrashDetail(makeDeps(body(userLine(13, long))).deps)(id)
  const preview = detail.prompts?.[0]?.preview ?? ''
  expect(preview.length).toBe(PROMPT_PREVIEW_LIMIT)
  expect(preview.endsWith('…')).toBe(true)
  expect(preview).not.toContain('\n')
})

// ── DetailFold（折叠核心的直接用例）：回收站与归档两档共用这一份折叠，
// 合成的 `session` 头与 raw JSONL 的头记录同形（`readArchiveDetail` 的薄适配靠这一点）。
it('DetailFold：喂合成 session 头 + 事件流，产出 SessionDetailWire 基座（cwd/createdAt/label/计数/块/游标）', () => {
  const fold = createDetailFold()
  fold.add({ type: 'session', cwd: 'C:/develop/x', createdAt: 10, parentSession: 'session-p' })
  fold.add({ type: 'session/title', time: 1, data: { title: '日志标题' } })
  fold.add({ type: 'turn/start', time: 2 })
  fold.add(userLine(3, '先看改动'))
  fold.add(asstLine(4, [{ type: 'text', text: '改动分四层' }], 'm-1'))
  fold.add(toolCallLine(5, 'call-1', 'bash', '{"cmd":"ls"}'))
  fold.add(toolResultLine(6, 'call-1', 'ok'))
  fold.add({ type: 'subagent/descriptor', time: 7, data: { label: '子任务名' } })
  const core = fold.finish()
  expect(core).toMatchObject({
    cwd: 'C:/develop/x',
    createdAt: 10,
    lastActivity: 7,
    logTitle: '日志标题',
    label: '子任务名',
    models: ['m-1'],
    turnCount: 1,
    userMessageCount: 1,
    assistantMessageCount: 1,
    toolCallCount: 1,
    injectedCount: 0,
    olderCursor: null,
  })
  expect(core.blocks.map((block) => block.kind)).toEqual(['user', 'assistant', 'tool'])
  expect(core.prompts).toEqual([{ id: '0', at: 3, preview: '先看改动' }])
})
