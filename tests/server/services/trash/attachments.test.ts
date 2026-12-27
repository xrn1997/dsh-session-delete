import zlib from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import type { SessionDeleteConfig } from '../../../../src/server/config.js'
import {
  attachmentKeyOf,
  attachmentPathOf,
  fileAliasDirOf,
  attachmentsInContent,
  cleanOrphanAttachments,
  executeAttachmentRemoval,
  attachmentIdsOfDir,
  planBatchAttachmentRemoval,
  recheckAttachmentRemovalExclusivity,
  scanOrphanAttachments,
} from '../../../../src/server/services/trash/attachments.js'
import { createFakeDeps } from '../../../support/fake-deps.js'
import { MAX_SESSION_LOG_BYTES } from '../../../../src/server/services/log/session-log.js'

const HOME = '/h'
const ID = `sha256:${'a'.repeat(64)}`
const ID2 = `sha256:${'b'.repeat(64)}`
const ID3 = `sha256:${'c'.repeat(64)}`
const log = (sessionId: string, id: string) => logWith(sessionId, { type: 'text', text: '看图' }, imageBlock(id))

const imagePath = (id: string) => attachmentPathOf(HOME, 'image', id)

/** 独占计划的单组形：批级计划的一组 = 全部被删目录；测试要的只是它退化出来的 `plan` 那一格。 */
const planRemoval = async (deps: Parameters<typeof planBatchAttachmentRemoval>[0], dirs: readonly string[]) =>
  (await planBatchAttachmentRemoval(deps, [{ id: 'all', dirs }])).plan

/** 额外安全用例的载荷构造：与 `log` 同一日志形状，content 段由用例点名。 */
const imageBlock = (id: string) => ({
  type: 'image',
  attachment: { attachmentId: id, mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
})
const fileBlock = (id: string) => ({ type: 'file', attachment: { attachmentId: id, name: 'a.pdf', bytes: 9 } })
const logWith = (sessionId: string, ...content: unknown[]) =>
  zlib.zstdCompressSync(
    Buffer.from(
      [
        JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1, cwd: 'C:/p' }),
        JSON.stringify({ type: 'user/message', time: 2, data: { source: { kind: 'user' }, content } }),
      ].join('\n') + '\n',
      'utf8',
    ),
  )
/** 任意事件形状的日志：只钉日志里有没有读出引用，header 版本随用例（旧格式用 v3）。 */
const logWithEvents = (version: number, ...events: unknown[]) =>
  zlib.zstdCompressSync(
    Buffer.from(
      [
        JSON.stringify({ type: 'session', version, id: 'session-x', createdAt: 1, cwd: 'C:/p' }),
        ...events.map((event) => JSON.stringify(event)),
      ].join('\n') + '\n',
      'utf8',
    ),
  )

/** 中间夹一行坏 JSON：`walkSessionLog` 不抛，只把坏行计数（`unparsedLines`）。 */
const logWithBadLine = (id: string) =>
  zlib.zstdCompressSync(
    Buffer.from(
      [
        JSON.stringify({ type: 'session', version: 4, id: 'session-a', createdAt: 1, cwd: 'C:/p' }),
        '{"type":"user/message","time":2,"data":',
        JSON.stringify({
          type: 'user/message',
          time: 3,
          data: { source: { kind: 'user' }, content: [imageBlock(id)] },
        }),
      ].join('\n') + '\n',
      'utf8',
    ),
  )

/** 末尾不带换行：最后一行等于"写了一半"，`walkSessionLog` 记 `truncatedTailBytes > 0`。 */
const logTruncatedTail = (...content: unknown[]) =>
  zlib.zstdCompressSync(
    Buffer.from(
      [
        JSON.stringify({ type: 'session', version: 4, id: 'session-b', createdAt: 1, cwd: 'C:/p' }),
        JSON.stringify({ type: 'user/message', time: 2, data: { source: { kind: 'user' }, content } }),
      ].join('\n'),
      'utf8',
    ),
  )

function makeWorld(over: {
  logs: Record<string, Buffer>
  dirs?: ((p: string) => string[]) | undefined
  files?: ((p: string) => string[]) | undefined
  sizes?: Record<string, number> | undefined
  statFile?: ((p: string) => { size: number }) | undefined
  removeFile?: ((p: string) => void) | undefined
  realpath?: ((p: string) => string) | undefined
  config?: SessionDeleteConfig | undefined
}) {
  const made = createFakeDeps({
    home: HOME,
    config: over.config,
    fs: {
      exists: true,
      dirs: over.dirs ?? (() => []),
      files: over.files ?? (() => []),
      readFile: (p) => {
        const found = over.logs[p]
        if (found !== undefined) return found
        throw new Error(`no fixture for ${p}`)
      },
      fileSize: (p) => over.sizes?.[p] ?? 100,
      statFile: over.statFile,
      removeFile: over.removeFile,
      realpath: over.realpath,
    },
  })
  return made
}

describe('附件内容块', () => {
  it('只认合法 image/file block；畸形 id 与非附件段跳过', () => {
    expect(
      attachmentsInContent([
        { type: 'text', text: 'x' },
        { type: 'image', attachment: { attachmentId: ID, mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
        { type: 'file', attachment: { attachmentId: ID2, name: 'a.pdf', bytes: 9 } },
        { type: 'image', attachment: { attachmentId: '../../etc/passwd' } },
      ]),
    ).toEqual([
      { kind: 'image', id: ID, mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
      { kind: 'file', id: ID2, name: 'a.pdf', bytes: 9 },
    ])
  })

  it('下探旧格式嵌套的内容块（tool-result 包装）：内层附件按原序读出', () => {
    expect(
      attachmentsInContent([
        { type: 'text', text: 'x' },
        {
          type: 'tool-result',
          toolCallId: 'c1',
          content: [
            { type: 'text', text: 'inner' },
            imageBlock(ID),
            { type: 'tool-result', toolCallId: 'c2', content: [fileBlock(ID2)] },
          ],
        },
        imageBlock(ID3),
      ]),
    ).toEqual([
      { kind: 'image', id: ID, mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
      { kind: 'file', id: ID2, name: 'a.pdf', bytes: 9 },
      { kind: 'image', id: ID3, mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
    ])
  })
})

describe('路径闸', () => {
  it('只由 ID 推导到 objects/file-objects，且拒绝路径穿越', () => {
    expect(imagePath(ID)).toBe(`/h/attachments/v1/objects/aa/${'a'.repeat(64)}`)
    expect(attachmentPathOf(HOME, 'file', ID2)).toBe(`/h/attachments/v1/file-objects/bb/${'b'.repeat(64)}`)
    expect(() => attachmentPathOf(HOME, 'image', 'sha256:../../x')).toThrow(/附件 id/)
    expect(() => attachmentPathOf(HOME, 'image', `sha256:${'A'.repeat(64)}`)).toThrow(/附件 id/)
    // 长度够 64 但含穿越字符：栅栏是整串形状，不是长度。
    expect(() => attachmentPathOf(HOME, 'image', `sha256:${'a'.repeat(62)}/..`)).toThrow(/附件 id/)
  })
})

describe('日志提取', () => {
  it('从 user/message 的 content 里读出图片 id', async () => {
    const dir = '/h/sessions/--p--/session-x'
    const made = makeWorld({
      logs: { [`${dir}/session.v4.jsonl.zstd`]: log('session-x', ID) },
      files: (p) => (p === dir ? ['session.v4.jsonl.zstd'] : []),
    })
    const read = await attachmentIdsOfDir(made.deps, dir)
    expect(read.unreadable).toBeUndefined()
    expect([...read.refs.images]).toEqual([ID])
  })

  it('队列消息（agent/inbox/spliced）的 inserted[].content 也读出图片 id', async () => {
    const dir = '/h/sessions/--p--/session-x'
    const made = makeWorld({
      logs: {
        [`${dir}/session.v4.jsonl.zstd`]: logWithEvents(4, {
          type: 'agent/inbox/spliced',
          time: 2,
          data: {
            target: 'next-turn',
            start: 0,
            inserted: [{ id: 'm-1', role: 'user', source: { kind: 'user' }, content: [imageBlock(ID)] }],
          },
        }),
      },
      files: (p) => (p === dir ? ['session.v4.jsonl.zstd'] : []),
    })
    const read = await attachmentIdsOfDir(made.deps, dir)
    expect(read.unreadable).toBeUndefined()
    expect([...read.refs.images]).toEqual([ID])
  })

  it('v3 工具结果的嵌套 tool-result 块里也读出图片 id', async () => {
    const dir = '/h/sessions/--p--/session-x'
    const made = makeWorld({
      logs: {
        [`${dir}/session.v3.jsonl.zstd`]: logWithEvents(3, {
          type: 'tool/result',
          time: 2,
          data: {
            message: {
              id: 'm-tool',
              role: 'user',
              source: { kind: 'tool', callId: 'c1' },
              content: [{ type: 'tool-result', toolCallId: 'c1', content: [imageBlock(ID)] }],
            },
          },
        }),
      },
      files: (p) => (p === dir ? ['session.v3.jsonl.zstd'] : []),
    })
    const read = await attachmentIdsOfDir(made.deps, dir)
    expect(read.unreadable).toBeUndefined()
    expect([...read.refs.images]).toEqual([ID])
  })

  it('标题请求（messages[].content）与压缩摘要（summary / rawOutput）的图片 id 也读出', async () => {
    const dir = '/h/sessions/--p--/session-x'
    const made = makeWorld({
      logs: {
        [`${dir}/session.v4.jsonl.zstd`]: logWithEvents(
          4,
          { type: 'session/title-llm-request', time: 2, data: { messages: [{ content: [imageBlock(ID)] }] } },
          { type: 'compaction/summary', time: 3, data: { summary: [imageBlock(ID2)], rawOutput: [imageBlock(ID3)] } },
        ),
      },
      files: (p) => (p === dir ? ['session.v4.jsonl.zstd'] : []),
    })
    const read = await attachmentIdsOfDir(made.deps, dir)
    expect(read.unreadable).toBeUndefined()
    expect([...read.refs.images].sort()).toEqual([ID, ID2, ID3].sort())
  })

  it('assistant/attempt 的 stream 里 block-end 的图片 id 也读出', async () => {
    const dir = '/h/sessions/--p--/session-x'
    const made = makeWorld({
      logs: {
        [`${dir}/session.v4.jsonl.zstd`]: logWithEvents(4, {
          type: 'assistant/attempt',
          time: 2,
          data: {
            turn: 1,
            step: 1,
            stream: [{ type: 'chunk', time: 2, chunk: { type: 'block-end', index: 0, block: imageBlock(ID) } }],
          },
        }),
      },
      files: (p) => (p === dir ? ['session.v4.jsonl.zstd'] : []),
    })
    const read = await attachmentIdsOfDir(made.deps, dir)
    expect(read.unreadable).toBeUndefined()
    expect([...read.refs.images]).toEqual([ID])
  })

  it('v1 顶层 assistant/chunk 的 block-end 图片 id 也读出', async () => {
    const dir = '/h/sessions/--p--/session-x'
    const made = makeWorld({
      logs: {
        [`${dir}/session.v1.jsonl.zstd`]: logWithEvents(1, {
          type: 'assistant/chunk',
          time: 2,
          data: { turn: 1, step: 1, chunk: { type: 'block-end', index: 0, block: imageBlock(ID) } },
        }),
      },
      files: (p) => (p === dir ? ['session.v1.jsonl.zstd'] : []),
    })
    const read = await attachmentIdsOfDir(made.deps, dir)
    expect(read.unreadable).toBeUndefined()
    expect([...read.refs.images]).toEqual([ID])
  })
})

describe('单目录引用扫描', () => {
  it('空目录 = 没有引用；只有子目录、没有规范日志 = 不可读', async () => {
    const empty = makeWorld({ logs: {}, dirs: () => [], files: () => [] })
    expect(await attachmentIdsOfDir(empty.deps, '/h/sessions/--p--/session-empty')).toEqual({
      refs: { images: new Set(), files: new Set() },
      present: true,
    })

    const nested = makeWorld({
      logs: {},
      dirs: (p) => (p === '/h/sessions/--p--/session-nested' ? ['child'] : []),
      files: () => [],
    })
    const read = await attachmentIdsOfDir(nested.deps, '/h/sessions/--p--/session-nested')
    expect(read.refs.images.size).toBe(0)
    expect(read.unreadable).toMatch(/没有可读的会话日志/)
  })

  // 宿主格式迁移的暂存名（`generation.ts`：`session.migration.<token>.jsonl[.zstd].tmp`，后缀来自
  // `logSuffix(compression)`）：它是同一会话历史日志的完整拷贝，且只在历史规范日志还在时出现——
  // 可读规范日志已覆盖它的引用，可以忽略。没有规范日志时它仍按不可读 fail closed（拷贝里可能正藏着共享引用）。
  // 日志大小没有宿主上限：读整本之前先看大小，超限按不可读跳过（fail closed），不为一份读不完的
  // 引用源把整本字节压进内存，更不把它折成"没有引用"。
  it('整本日志超过读取上限 ⇒ unreadable，不整本读', async () => {
    const dir = '/h/sessions/--p--/session-huge'
    const made = makeWorld({
      logs: {},
      files: (p) => (p === dir ? ['session.v4.jsonl.zstd'] : []),
      statFile: () => ({ size: MAX_SESSION_LOG_BYTES + 1 }),
    })
    const read = await attachmentIdsOfDir(made.deps, dir)
    expect(read.refs.images.size).toBe(0)
    expect(read.unreadable).toMatch(/超过整本读取上限/)
    expect(made.fs.readFile).not.toHaveBeenCalled()
  })

  // 宿主的内核写锁与日志常态并存（以写方式打开即截断、从不写入内容、释放也不删除）：它不是会话内容。
  // 非空的锁 = 我们对这个文件的理解失效（宿主不会往里写字节）：仍然 fail closed。
  // 锁到手、日志还没落盘的目录（首次实体化写入前的现场）：没有记录就没有引用，与空目录同判。
})

describe('独占计划与执行', () => {
  it('只删被删会话引用、剩余任何会话都不引用的图片', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const remaining = '/h/sessions/--p--/session-b'
    const made = makeWorld({
      logs: {
        [`${removed}/session.v4.jsonl.zstd`]: log('session-a', ID),
        [`${remaining}/session.v4.jsonl.zstd`]: log('session-b', ID),
      },
      dirs: (p) => (p === '/h/sessions' ? ['--p--'] : p === '/h/sessions/--p--' ? ['session-b'] : []),
      files: (p) => (p === remaining ? ['session.v4.jsonl.zstd'] : []),
      sizes: { [imagePath(ID)]: 7 },
    })
    const plan = await planRemoval(made.deps, [removed])
    expect(plan.entries).toEqual([])
    expect(plan.bytes).toBe(0)
  })

  it('候选日志读不出：跳过它自己的 id，不删；其他候选照常', async () => {
    const bad = '/h/session-trash/20260101T000000Z-session-bad'
    const good = '/h/session-trash/20260101T000000Z-session-good'
    const made = makeWorld({
      logs: { [`${good}/session.v4.jsonl.zstd`]: log('session-good', ID) },
      dirs: (p) => (p === '/h/sessions' ? [] : []),
      files: (p) => (p === bad ? ['session.v4.jsonl.zstd'] : p === good ? ['session.v4.jsonl.zstd'] : []),
      sizes: { [imagePath(ID)]: 7 },
    })
    // bad 目录存在且声明有日志，但 readFile 没夹具 ⇒ 抛 ⇒ 该候选被跳过
    const plan = await planRemoval(made.deps, [bad, good])
    expect(plan.entries.map((e) => e.id)).toEqual([ID])
    expect(plan.skipped).toMatch(/日志读不出/)
  })

  // 永久删除的两侧都会撞上宿主的 0 字节内核锁 `session.lock`：被删候选与剩余会话/回收站目录里它都与规范日志并存。
  it('候选与剩余目录里都有宿主的 session.lock：独占照常判定，不整份跳过', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const remaining = '/h/sessions/--p--/session-b'
    const made = makeWorld({
      logs: {
        [`${removed}/session.v4.jsonl.zstd`]: log('session-a', ID),
        [`${remaining}/session.v4.jsonl.zstd`]: log('session-b', ID),
      },
      dirs: (p) => (p === '/h/sessions' ? ['--p--'] : p === '/h/sessions/--p--' ? ['session-b'] : []),
      files: (p) => (p === removed || p === remaining ? ['session.v4.jsonl.zstd', 'session.lock'] : []),
      statFile: (p) => ({ size: p.endsWith('/session.lock') ? 0 : p === imagePath(ID) ? 7 : 100 }),
    })
    const plan = await planRemoval(made.deps, [removed])
    expect(plan.skipped).toBeUndefined()
    expect(plan.entries).toEqual([])
    expect(plan.bytes).toBe(0)
  })

  it('剩余会话日志读不出：整体跳过（fail closed）', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const remaining = '/h/sessions/--p--/session-b'
    const made = makeWorld({
      logs: { [`${removed}/session.v4.jsonl.zstd`]: log('session-a', ID) },
      dirs: (p) => (p === '/h/sessions' ? ['--p--'] : p === '/h/sessions/--p--' ? ['session-b'] : []),
      files: (p) => (p === removed ? ['session.v4.jsonl.zstd'] : p === remaining ? ['session.v4.jsonl.zstd'] : []),
      sizes: { [imagePath(ID)]: 7 },
    })
    const plan = await planRemoval(made.deps, [removed])
    expect(plan.entries).toEqual([])
    expect(plan.skipped).toMatch(/无法证明独占|读不到/)
  })

  // 计划是数据、会过期：计划与真删对象之间新增的引用必须保住对象（ADR-0041）。
  it('执行期复核：计划之后另一个会话引用了同一张图 ⇒ 从计划里剔除', async () => {
    const remaining = '/h/sessions/--p--/session-b'
    const made = makeWorld({
      logs: { [`${remaining}/session.v4.jsonl.zstd`]: log('session-b', ID) },
      dirs: (p) => (p === '/h/sessions' ? ['--p--'] : p === '/h/sessions/--p--' ? ['session-b'] : []),
      files: (p) => (p === remaining ? ['session.v4.jsonl.zstd'] : []),
    })
    const plan = { entries: [{ kind: 'image' as const, id: ID, path: imagePath(ID), bytes: 7 }], bytes: 7 }

    const rechecked = await recheckAttachmentRemovalExclusivity(made.deps, plan)

    expect(rechecked.plan.entries).toEqual([])
    expect(rechecked.plan.bytes).toBe(0)
    expect(rechecked.recheckSkipped).toBeUndefined()
  })

  it('执行期复核读不出 ⇒ 空计划 + skipped（fail closed，宁可留孤儿）', async () => {
    const remaining = '/h/sessions/--p--/session-b'
    const made = makeWorld({
      logs: {},
      dirs: (p) => (p === '/h/sessions' ? ['--p--'] : p === '/h/sessions/--p--' ? ['session-b'] : []),
      // 非规范日志（明文）：这个引用源读不懂，复核必须整体跳过。
      files: (p) => (p === remaining ? ['session.v4.jsonl'] : []),
    })
    const plan = { entries: [{ kind: 'image' as const, id: ID, path: imagePath(ID), bytes: 7 }], bytes: 7 }

    const rechecked = await recheckAttachmentRemovalExclusivity(made.deps, plan)

    expect(rechecked.plan.entries).toEqual([])
    expect(rechecked.plan.bytes).toBe(0)
    expect(rechecked.plan.skipped).toMatch(/无法复核独占/)
    // 复核失败按结构化的一格交回：批驱动合成 per-id 不拿原文子串当判据。
    expect(rechecked.recheckSkipped).toMatch(/无法复核独占/)
  })

  // 计划期「候选日志读不出」与执行期「复核读不出」是两条不同的原因，二选一等于藏掉一条。
  it('执行只碰计划里的 objects 路径；失败计数、成功字节分开算', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const removedFiles: string[] = []
    const made = makeWorld({
      logs: { [`${removed}/session.v4.jsonl.zstd`]: log('session-a', ID) },
      dirs: () => [],
      files: (p) => (p === removed ? ['session.v4.jsonl.zstd'] : []),
      sizes: { [imagePath(ID)]: 7 },
      removeFile: (p) => {
        removedFiles.push(p)
      },
    })
    const plan = await planRemoval(made.deps, [removed])
    const stats = await executeAttachmentRemoval(made.deps, plan)
    expect(removedFiles).toEqual([imagePath(ID)])
    expect(stats).toEqual({ removed: 1, freedBytes: 7, failed: 0, failedKeys: [] })
  })

  // 以下三条覆盖 ENOENT、失败计数与普通文件对象加别名的删除。
  it('对象已不在（ENOENT）：不进计划，也不算失败、不置 skipped', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const made = makeWorld({
      logs: { [`${removed}/session.v4.jsonl.zstd`]: log('session-a', ID) },
      files: (p) => (p === removed ? ['session.v4.jsonl.zstd'] : []),
      statFile: (p) => {
        if (p === imagePath(ID)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return { size: 100 }
      },
    })
    const plan = await planRemoval(made.deps, [removed])
    const stats = await executeAttachmentRemoval(made.deps, plan)
    expect(plan.entries).toEqual([])
    expect(plan.bytes).toBe(0)
    expect(plan.skipped).toBeUndefined()
    expect(stats).toEqual({ removed: 0, freedBytes: 0, failed: 0, failedKeys: [] })
    expect(made.fs.removeFile).not.toHaveBeenCalled()
  })

  it('普通文件附件：独占时删 file-objects 对象与 files 别名', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const fileObject = attachmentPathOf(HOME, 'file', ID2)
    const aliasDir = fileAliasDirOf(HOME, ID2)
    const alias = `${aliasDir}/a.pdf`
    const removedFiles: string[] = []
    const made = makeWorld({
      logs: { [`${removed}/session.v4.jsonl.zstd`]: logWith('session-a', fileBlock(ID2)) },
      files: (p) => {
        if (p === removed) return ['session.v4.jsonl.zstd']
        if (p === aliasDir) return ['a.pdf']
        return []
      },
      sizes: { [fileObject]: 9, [alias]: 9 },
      removeFile: (p) => {
        removedFiles.push(p)
      },
    })
    const plan = await planRemoval(made.deps, [removed])
    expect(plan.entries).toEqual([{ kind: 'file', id: ID2, name: 'a.pdf', path: fileObject, bytes: 9 }])
    const stats = await executeAttachmentRemoval(made.deps, plan)
    expect(stats).toEqual({ removed: 1, freedBytes: 9, failed: 0, failedKeys: [] })
    expect(removedFiles).toEqual([fileObject, alias])
  })

  it('普通文件对象存在但别名目录读不出：计划不删，按对象不可读跳过', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const fileObject = attachmentPathOf(HOME, 'file', ID2)
    const aliasDir = fileAliasDirOf(HOME, ID2)
    const made = makeWorld({
      logs: { [`${removed}/session.v4.jsonl.zstd`]: logWith('session-a', fileBlock(ID2)) },
      files: (p) => {
        if (p === removed) return ['session.v4.jsonl.zstd']
        if (p === aliasDir) throw new Error('EACCES: read alias dir')
        return []
      },
      sizes: { [fileObject]: 9 },
    })
    const plan = await planRemoval(made.deps, [removed])
    expect(plan.entries).toEqual([])
    expect(plan.bytes).toBe(0)
    expect(plan.skipped).toMatch(/附件对象读不出/)
    expect(made.fs.removeFile).not.toHaveBeenCalled()
  })

  it('同一个 sha256 同时是图片与普通文件：引用按 kind 分桶，不互相保护', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const remaining = '/h/sessions/--p--/session-b'
    const made = makeWorld({
      logs: {
        [`${removed}/session.v4.jsonl.zstd`]: logWith('session-a', imageBlock(ID), fileBlock(ID)),
        [`${remaining}/session.v4.jsonl.zstd`]: logWith('session-b', imageBlock(ID)),
      },
      dirs: (p) => (p === '/h/sessions' ? ['--p--'] : p === '/h/sessions/--p--' ? ['session-b'] : []),
      files: (p) => (p === removed ? ['session.v4.jsonl.zstd'] : p === remaining ? ['session.v4.jsonl.zstd'] : []),
      sizes: { [imagePath(ID)]: 7, [attachmentPathOf(HOME, 'file', ID)]: 9 },
    })
    const plan = await planRemoval(made.deps, [removed])
    expect(plan.entries).toEqual([{ kind: 'file', id: ID, path: attachmentPathOf(HOME, 'file', ID), bytes: 9 }])
  })

  it('同一个 sha256 同时是图片与普通文件：普通文件受保护时图片仍按独占清理', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const remaining = '/h/sessions/--p--/session-b'
    const made = makeWorld({
      logs: {
        [`${removed}/session.v4.jsonl.zstd`]: logWith('session-a', imageBlock(ID), fileBlock(ID)),
        [`${remaining}/session.v4.jsonl.zstd`]: logWith('session-b', fileBlock(ID)),
      },
      dirs: (p) => (p === '/h/sessions' ? ['--p--'] : p === '/h/sessions/--p--' ? ['session-b'] : []),
      files: (p) => (p === removed ? ['session.v4.jsonl.zstd'] : p === remaining ? ['session.v4.jsonl.zstd'] : []),
      sizes: { [imagePath(ID)]: 7, [attachmentPathOf(HOME, 'file', ID)]: 9 },
    })
    const plan = await planRemoval(made.deps, [removed])
    expect(plan.entries).toEqual([{ kind: 'image', id: ID, path: imagePath(ID), bytes: 7 }])
  })

  it('storages/cache 的 JSON 引用也算共享：保留对象', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const storages = '/h/storages'
    const projectCache = `${storages}/session_projcache`
    const cacheSessions = `${projectCache}/sessions`
    const json = `${cacheSessions}/session-b.json`
    const made = makeWorld({
      logs: {
        [`${removed}/session.v4.jsonl.zstd`]: log('session-a', ID),
        [json]: Buffer.from(JSON.stringify({ title: 'b', attachments: [ID] }), 'utf8'),
      },
      dirs: (p) => (p === storages ? ['session_projcache'] : p === projectCache ? ['sessions'] : []),
      files: (p) => (p === removed ? ['session.v4.jsonl.zstd'] : p === cacheSessions ? ['session-b.json'] : []),
      sizes: { [json]: 64 },
    })
    const plan = await planRemoval(made.deps, [removed])
    expect(plan.entries).toEqual([])
    expect(plan.bytes).toBe(0)
  })

  it('会话语料可用时：活体会话的当前事件流保护图片与普通文件，JSON 里的同 id 引用不再当权威', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const storages = '/h/storages'
    const json = `${storages}/index.json`
    const made = makeWorld({
      logs: {
        [`${removed}/session.v4.jsonl.zstd`]: logWith('session-a', imageBlock(ID), imageBlock(ID3), fileBlock(ID2)),
        [json]: Buffer.from(JSON.stringify({ attachments: [ID3] }), 'utf8'),
      },
      dirs: () => [],
      files: (p) => (p === removed ? ['session.v4.jsonl.zstd'] : p === storages ? ['index.json'] : []),
      sizes: { [imagePath(ID3)]: 7 },
    })
    made.host.listSessions.mockResolvedValue({
      available: true,
      value: [{ sessionId: 'session-live', projectDir: '--p--', subagent: false, live: true }],
    })
    made.host.readSession.mockResolvedValue({
      session: {},
      events: [
        {
          type: 'user/message',
          time: 2,
          data: { source: { kind: 'user' }, content: [imageBlock(ID), fileBlock(ID2)] },
        },
      ],
    })
    const plan = await planRemoval(made.deps, [removed])
    expect(plan.entries).toEqual([{ kind: 'image', id: ID3, path: imagePath(ID3), bytes: 7 }])
    expect(plan.skipped).toBeUndefined()
  })

  it('活体会话快照读不出 ⇒ fail closed，不把「读不到」折成「没有引用」', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const made = makeWorld({
      logs: { [`${removed}/session.v4.jsonl.zstd`]: log('session-a', ID) },
      files: (p) => (p === removed ? ['session.v4.jsonl.zstd'] : []),
      sizes: { [imagePath(ID)]: 7 },
    })
    made.host.listSessions.mockResolvedValue({
      available: true,
      value: [{ sessionId: 'session-live', projectDir: '--p--', subagent: false, live: true }],
    })
    made.host.readSession.mockRejectedValue(new Error('snapshot failed'))

    const plan = await planRemoval(made.deps, [removed])
    expect(plan.entries).toEqual([])
    expect(plan.skipped).toMatch(/读不到剩余引用源/)
    expect(plan.skipped).toMatch(/snapshot failed/)
  })
})

describe('引用源不可读（fail closed）', () => {
  it('storages 里超过 10 MiB 的 JSON 不是"没有引用"：整体跳过，不删', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const storages = '/h/storages'
    const big = `${storages}/session_projcache.json`
    const made = makeWorld({
      logs: { [`${removed}/session.v4.jsonl.zstd`]: log('session-a', ID) },
      files: (p) => (p === removed ? ['session.v4.jsonl.zstd'] : p === storages ? ['session_projcache.json'] : []),
      // 夹具只声明尺寸：判据本来就是 stat.size，读满 10 MiB 不增加信息。
      statFile: () => ({ size: 10 * 1024 * 1024 + 1 }),
    })
    const plan = await planRemoval(made.deps, [removed])
    const stats = await executeAttachmentRemoval(made.deps, plan)
    expect(plan.entries).toEqual([])
    expect(plan.bytes).toBe(0)
    expect(plan.skipped).toMatch(/无法证明独占/)
    expect(plan.skipped).toMatch(/未扫描/)
    expect(plan.skipped).toContain(big)
    expect(stats).toEqual({ removed: 0, freedBytes: 0, failed: 0, failedKeys: [] })
    expect(made.fs.removeFile).not.toHaveBeenCalled()
  })

  it('清册外的 session-trash 子目录也算剩余引用：引用 IMAGE 即保留', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const unlisted = '/h/session-trash/20260101T000000Z-manual'
    const made = makeWorld({
      logs: {
        [`${removed}/session.v4.jsonl.zstd`]: log('session-a', ID),
        [`${unlisted}/session.v4.jsonl.zstd`]: log('manual', ID),
      },
      dirs: (p) => (p === '/h/session-trash' ? ['20260101T000000Z-session-a', '20260101T000000Z-manual'] : []),
      files: (p) => (p === removed || p === unlisted ? ['session.v4.jsonl.zstd'] : []),
      sizes: { [imagePath(ID)]: 7 },
    })
    const plan = await planRemoval(made.deps, [removed])
    expect(plan.entries).toEqual([])
    expect(plan.bytes).toBe(0)
    expect(plan.skipped).toBeUndefined()
    expect(made.fs.removeFile).not.toHaveBeenCalled()
  })
})

describe('损坏日志按不可读处理', () => {
  it('候选日志有坏行：即使还能解析出合法图片引用，也跳过不删', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const made = makeWorld({
      logs: { [`${removed}/session.v4.jsonl.zstd`]: logWithBadLine(ID) },
      files: (p) => (p === removed ? ['session.v4.jsonl.zstd'] : []),
      sizes: { [imagePath(ID)]: 7 },
    })
    const plan = await planRemoval(made.deps, [removed])
    const stats = await executeAttachmentRemoval(made.deps, plan)
    expect(plan.entries).toEqual([])
    expect(plan.bytes).toBe(0)
    expect(plan.skipped).toMatch(/日志读不出/)
    expect(stats).toEqual({ removed: 0, freedBytes: 0, failed: 0, failedKeys: [] })
    expect(made.fs.removeFile).not.toHaveBeenCalled()
  })

  it('剩余会话日志尾巴被截断：整体跳过（fail closed）', async () => {
    const removed = '/h/session-trash/20260101T000000Z-session-a'
    const remaining = '/h/sessions/--p--/session-b'
    const made = makeWorld({
      logs: {
        [`${removed}/session.v4.jsonl.zstd`]: log('session-a', ID),
        // 剩下这条日志没有任何图片引用，但最后一行少了换行 ⇒ 少读的行可能正是共享引用
        [`${remaining}/session.v4.jsonl.zstd`]: logTruncatedTail({ type: 'text', text: 'hi' }),
      },
      dirs: (p) => (p === '/h/sessions' ? ['--p--'] : p === '/h/sessions/--p--' ? ['session-b'] : []),
      files: (p) => (p === removed ? ['session.v4.jsonl.zstd'] : p === remaining ? ['session.v4.jsonl.zstd'] : []),
      sizes: { [imagePath(ID)]: 7 },
    })
    const plan = await planRemoval(made.deps, [removed])
    expect(plan.entries).toEqual([])
    expect(plan.bytes).toBe(0)
    expect(plan.skipped).toMatch(/无法证明独占/)
    expect(made.fs.removeFile).not.toHaveBeenCalled()
  })
})

describe('执行闸：只认 ID 推导出的 objects 路径', () => {
  it('手搭计划里指向 objects 之外的路径被拒绝，且不删', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const made = makeWorld({ logs: {} })
      const plan = {
        entries: [
          { kind: 'image' as const, id: ID, path: '/h/sessions/--p--/session-b/session.v4.jsonl.zstd', bytes: 7 },
        ],
        bytes: 7,
      }
      expect(await executeAttachmentRemoval(made.deps, plan)).toEqual({
        removed: 0,
        freedBytes: 0,
        failed: 1,
        failedKeys: [attachmentKeyOf('image', ID)],
      })
      expect(made.fs.removeFile).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('计划路径带 .. 穿越（id 合法）：与推导不一致即拒绝', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const made = makeWorld({ logs: {} })
      const plan = {
        entries: [
          {
            kind: 'image' as const,
            id: ID,
            path: `${imagePath(ID)}/../../../sessions/--p--/session-b/session.v4.jsonl.zstd`,
            bytes: 7,
          },
        ],
        bytes: 7,
      }
      expect(await executeAttachmentRemoval(made.deps, plan)).toEqual({
        removed: 0,
        freedBytes: 0,
        failed: 1,
        failedKeys: [attachmentKeyOf('image', ID)],
      })
      expect(made.fs.removeFile).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('计划条目用 file-objects 路径也拒绝：kind=image 只认 objects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const made = makeWorld({ logs: {} })
      const plan = {
        entries: [{ kind: 'image' as const, id: ID, path: attachmentPathOf(HOME, 'file', ID), bytes: 7 }],
        bytes: 7,
      }
      expect(await executeAttachmentRemoval(made.deps, plan)).toEqual({
        removed: 0,
        freedBytes: 0,
        failed: 1,
        failedKeys: [attachmentKeyOf('image', ID)],
      })
      expect(made.fs.removeFile).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('畸形 id 的条目被拒绝，不碰它声明的路径', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const made = makeWorld({ logs: {} })
      const badId = `sha256:${'a'.repeat(62)}/..`
      const plan = { entries: [{ kind: 'image' as const, id: badId, path: '../../etc/passwd', bytes: 7 }], bytes: 7 }
      expect(await executeAttachmentRemoval(made.deps, plan)).toEqual({
        removed: 0,
        freedBytes: 0,
        failed: 1,
        failedKeys: [attachmentKeyOf('image', badId)],
      })
      expect(made.fs.removeFile).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

// 孤儿附件：对象存在、但活动会话、清册外回收站目录与缓存都不再引用它。
// 扫的是全部引用源（宿主会话语料 + 日志 + 回收站；无会话语料读面的旧宿主回退 storages/cache JSON），
// 只列规范形状：objects / file-objects 的 `<2 hex>/<64 hex>` 与 files 的 `<2 hex>/<64 hex>/<name>` 别名；
// tmp / v2 / cache 与非规范名字一律不进候选。任一引用源或对象列表读不出 ⇒ 整份跳过。
describe('孤儿附件扫描与清理', () => {
  const OBJECTS = `${HOME}/attachments/v1/objects`
  const ACTIVE = '/h/sessions/--p--/session-active'
  const TRASHED = '/h/session-trash/20260101T000000Z-session-trashed'
  const LOG = 'session.v4.jsonl.zstd'
  const hex = (char: string) => char.repeat(64)

  const worldDirs = (p: string): string[] => {
    if (p === '/h/sessions') return ['--p--']
    if (p === '/h/sessions/--p--') return ['session-active']
    if (p === '/h/session-trash') return ['20260101T000000Z-session-trashed']
    // 真实布局里 tmp/file-objects/v2 与 objects 平级；这里故意塞进 objects，钉住"不认的名字一律跳过"。
    if (p === OBJECTS) return ['aa', 'bb', 'cc', 'tmp', 'file-objects', 'v2', 'cache']
    return []
  }
  const worldFiles = (p: string): string[] => {
    if (p === ACTIVE || p === TRASHED) return [LOG]
    if (p === `${OBJECTS}/aa`) return [hex('a')]
    if (p === `${OBJECTS}/bb`) return [hex('b')]
    if (p === `${OBJECTS}/cc`) return [hex('c')]
    return []
  }
  const worldLogs = () => ({
    [`${ACTIVE}/${LOG}`]: log('session-active', ID),
    [`${TRASHED}/${LOG}`]: log('session-trashed', ID2),
  })
  const worldSizes = () => ({ [imagePath(ID)]: 10, [imagePath(ID2)]: 20, [imagePath(ID3)]: 30 })

  function orphanWorld(
    over: {
      dirs?: (p: string) => string[]
      files?: (p: string) => string[]
      logs?: Record<string, Buffer>
      sizes?: Record<string, number>
      statFile?: (p: string) => { size: number }
      removeFile?: (p: string) => void
      realpath?: (p: string) => string
    } = {},
  ) {
    return makeWorld({
      logs: over.logs ?? worldLogs(),
      dirs: over.dirs ?? worldDirs,
      files: over.files ?? worldFiles,
      sizes: over.sizes ?? worldSizes(),
      statFile: over.statFile,
      removeFile: over.removeFile,
      realpath: over.realpath,
    })
  }

  it('objects 下三个对象：活动会话与回收站引用保留，只报无引用那个', async () => {
    const made = orphanWorld()
    const plan = await scanOrphanAttachments(made.deps)
    expect(plan.skipped).toBeUndefined()
    expect(plan.entries).toEqual([{ kind: 'image', id: ID3, path: imagePath(ID3), bytes: 30 }])
    expect(plan.bytes).toBe(30)
  })
  it('普通文件孤儿：file-objects 对象与 files 别名一起清理', async () => {
    const FILE = `sha256:${hex('d')}`
    const fileObject = attachmentPathOf(HOME, 'file', FILE)
    const aliasDir = fileAliasDirOf(HOME, FILE)
    const alias = `${aliasDir}/d.pdf`
    const fileObjectsRoot = `${HOME}/attachments/v1/file-objects`
    const filesRoot = `${HOME}/attachments/v1/files`
    const removed: string[] = []
    const made = orphanWorld({
      dirs: (p) => {
        if (p === fileObjectsRoot) return ['dd']
        if (p === filesRoot) return ['dd']
        if (p === `${filesRoot}/dd`) return [hex('d')]
        return worldDirs(p)
      },
      files: (p) => {
        if (p === `${fileObjectsRoot}/dd`) return [hex('d')]
        if (p === aliasDir) return ['d.pdf']
        return worldFiles(p)
      },
      sizes: { ...worldSizes(), [fileObject]: 9, [alias]: 9 },
      removeFile: (p) => {
        removed.push(p)
      },
    })
    const plan = await scanOrphanAttachments(made.deps)
    expect(plan.skipped).toBeUndefined()
    expect(plan.entries).toEqual([
      { kind: 'image', id: ID3, path: imagePath(ID3), bytes: 30 },
      { kind: 'file', id: FILE, name: 'd.pdf', path: fileObject, bytes: 9 },
    ])
    expect(plan.bytes).toBe(39)

    const stats = await cleanOrphanAttachments(made.deps)
    expect(stats).toEqual({ removed: 2, freedBytes: 39, failed: 0 })
    expect(removed).toEqual([imagePath(ID3), fileObject, alias])
  })

  it('对象已不在、只剩 files 别名：仍按孤儿普通文件报出并清掉别名', async () => {
    const FILE = `sha256:${hex('e')}`
    const fileObject = attachmentPathOf(HOME, 'file', FILE)
    const aliasDir = fileAliasDirOf(HOME, FILE)
    const alias = `${aliasDir}/e.pdf`
    const filesRoot = `${HOME}/attachments/v1/files`
    const removed: string[] = []
    const sizes = { ...worldSizes(), [alias]: 9 }
    const made = orphanWorld({
      dirs: (p) => {
        if (p === filesRoot) return ['ee']
        if (p === `${filesRoot}/ee`) return [hex('e')]
        return worldDirs(p)
      },
      files: (p) => {
        if (p === aliasDir) return ['e.pdf']
        if (p === `${OBJECTS}/cc`) return []
        return worldFiles(p)
      },
      statFile: (p) => {
        if (p === fileObject) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return { size: sizes[p] ?? 0 }
      },
      removeFile: (p) => {
        removed.push(p)
      },
    })
    const plan = await scanOrphanAttachments(made.deps)
    expect(plan.skipped).toBeUndefined()
    expect(plan.entries).toEqual([{ kind: 'file', id: FILE, name: 'e.pdf', path: fileObject, bytes: 9 }])

    const stats = await cleanOrphanAttachments(made.deps)
    expect(stats).toEqual({ removed: 1, freedBytes: 9, failed: 0 })
    expect(removed).toEqual([fileObject, alias])
  })

  // `listDirs` 跟随软链之后，目录图不再是树：软链绕回祖先时按真实路径去重才停得住。
  // 没有这一步，引用扫描会一路下潜，维护卡的「检查」永远不返回。
  it('软链绕回祖先：按真实路径去重，引用扫描不会绕圈', async () => {
    const STORAGES = `${HOME}/storages`
    const LOOP = `${STORAGES}/loop`
    let loopListings = 0
    const made = orphanWorld({
      dirs: (p) => {
        if (p === STORAGES) return ['loop']
        if (p === LOOP || p.startsWith(`${LOOP}/`)) {
          // 真软链让同一个物理目录在更深的路径下再次出现；去重失效时这里会一直列下去。
          loopListings++
          if (loopListings > 4) throw new Error('引用扫描在软链环上绕圈')
          return ['loop']
        }
        return worldDirs(p)
      },
      realpath: (p) => (p === LOOP || p.startsWith(`${LOOP}/`) ? STORAGES : p),
    })
    const plan = await scanOrphanAttachments(made.deps)
    expect(plan.skipped).toBeUndefined()
    expect(loopListings).toBe(0) // 环在 realpath 那一步就断了，一次都没去列它
    expect(plan.entries.map((entry) => entry.id)).toEqual([ID3])
  })

  // 宿主在每个已实体化的会话目录里留一个 0 字节内核锁 `session.lock`（flock 的目标：以 "w" 打开即截断、
  // 从不写入内容、释放也不删除）——回收站条目搬走整个目录，锁也跟着过去。它是常态并存物，不是引用源。
  it('规范日志旁有宿主的 0 字节 session.lock：检查照常出结果，不整份跳过', async () => {
    const made = orphanWorld({
      files: (p) => (p === ACTIVE || p === TRASHED ? [LOG, 'session.lock'] : worldFiles(p)),
      statFile: (p) => ({ size: p.endsWith('/session.lock') ? 0 : (worldSizes()[p] ?? 100) }),
    })
    const plan = await scanOrphanAttachments(made.deps)
    expect(plan.skipped).toBeUndefined()
    expect(plan.entries.map((entry) => entry.id)).toEqual([ID3])
    expect(plan.bytes).toBe(30)
  })

  // sessions/ 根下的项目目录只有宿主的 `--<slug>--` 与 `_no-cwd`；`.dsh-go-lifecycle` 这类隐藏目录是
  // 其它程序的日志 / 暂存，不属于会话语料，其中的哈希子目录没有规范会话日志也不能让整份扫描失败（issue #20）。
  it('sessions/ 根下的隐藏目录不是会话项目：不参与剩余引用扫描（issue #20）', async () => {
    const GO = '/h/sessions/.dsh-go-lifecycle'
    const made = orphanWorld({
      dirs: (p) => {
        if (p === '/h/sessions') return ['--p--', '.dsh-go-lifecycle']
        if (p === GO) return ['0123abcd', 'deadbeef']
        if (p === `${GO}/0123abcd`) return ['deletion']
        return worldDirs(p)
      },
      files: (p) => {
        if (p === `${GO}/0123abcd`) return ['deleted.json']
        if (p === `${GO}/deadbeef`) return ['deleted.json', 'session.lock']
        return worldFiles(p)
      },
    })
    const plan = await scanOrphanAttachments(made.deps)
    expect(plan.skipped).toBeUndefined()
    expect(plan.entries.map((entry) => entry.id)).toEqual([ID3])
    expect(plan.bytes).toBe(30)
  })

  // 回收站条目名从时间戳起头，根下的隐藏目录不是条目；里面的 `deleted.json` 也不能把检查拖失败。
  it('session-trash 根下的隐藏目录不是条目：不参与剩余引用扫描', async () => {
    const HIDDEN = '/h/session-trash/.probe'
    const made = orphanWorld({
      dirs: (p) => (p === '/h/session-trash' ? ['20260101T000000Z-session-trashed', '.probe'] : worldDirs(p)),
      files: (p) => (p === HIDDEN ? ['deleted.json'] : worldFiles(p)),
    })
    const plan = await scanOrphanAttachments(made.deps)
    expect(plan.skipped).toBeUndefined()
    expect(plan.entries.map((entry) => entry.id)).toEqual([ID3])
  })

  // 隐藏过滤只落在这两处根目录：会话目录本身可以是 `.` 开头的合法 id（宿主 `encodeSegment` 不会转义 `.`）。
  it('项目内的隐藏会话目录仍是引用源：日志里的引用照常保留对象', async () => {
    const HIDDEN_SESSION = '/h/sessions/--p--/.session-hidden'
    const made = orphanWorld({
      dirs: (p) => {
        if (p === '/h/sessions/--p--') return ['session-active', '.session-hidden']
        return worldDirs(p)
      },
      files: (p) => (p === HIDDEN_SESSION ? [LOG] : worldFiles(p)),
      logs: { ...worldLogs(), [`${HIDDEN_SESSION}/${LOG}`]: log('.session-hidden', ID2) },
    })
    const plan = await scanOrphanAttachments(made.deps)
    expect(plan.skipped).toBeUndefined()
    expect(plan.entries.map((entry) => entry.id)).toEqual([ID3])
  })

  // 宿主 0.4.0-rc.1 原生永久删除先把目录 rename 成 `<段>~deleting-<12hex>` 再递归 rm：
  // 残留目录既不应继续保护已删会话的旧附件，也不应因半删状态把剩余引用扫描拖失败。
  it('项目内的 ~deleting- 残留目录不是会话语料：既不阻断扫描也不保旧附件', async () => {
    const RESIDUE_INTACT = '/h/sessions/--p--/session-gone~deleting-a1b2c3d4e5f6'
    const RESIDUE_HALF = '/h/sessions/--p--/session-half~deleting-010203040506'
    const made = orphanWorld({
      dirs: (p) => {
        if (p === '/h/sessions/--p--') {
          return ['session-active', 'session-gone~deleting-a1b2c3d4e5f6', 'session-half~deleting-010203040506']
        }
        return worldDirs(p)
      },
      files: (p) => {
        if (p === RESIDUE_INTACT) return [LOG]
        if (p === RESIDUE_HALF) return ['partial.tmp']
        return worldFiles(p)
      },
      logs: { ...worldLogs(), [`${RESIDUE_INTACT}/${LOG}`]: log('session-gone', ID3) },
    })
    const plan = await scanOrphanAttachments(made.deps)
    expect(plan.skipped).toBeUndefined()
    expect(plan.entries.map((entry) => entry.id)).toEqual([ID3])
    expect(plan.bytes).toBe(30)
  })

  // 反例：字面含 `~deleting-` 的合法会话 id 会被宿主 encodeSegment 编成 `~007Edeleting-`，仍按普通会话参与扫描。
  it('编码后的 ~007Edeleting- 会话目录仍是引用源：日志里的引用照常保留对象', async () => {
    const ENCODED_SESSION = '/h/sessions/--p--/foo~007Edeleting-bar'
    const made = orphanWorld({
      dirs: (p) => {
        if (p === '/h/sessions/--p--') return ['session-active', 'foo~007Edeleting-bar']
        return worldDirs(p)
      },
      files: (p) => (p === ENCODED_SESSION ? [LOG] : worldFiles(p)),
      logs: { ...worldLogs(), [`${ENCODED_SESSION}/${LOG}`]: log('foo~deleting-bar', ID3) },
    })
    const plan = await scanOrphanAttachments(made.deps)
    expect(plan.skipped).toBeUndefined()
    expect(plan.entries).toEqual([])
  })

  it('引用源读不出 ⇒ 整份报告跳过（entries 为空，不拿 0 冒充"没有孤儿"）', async () => {
    const made = orphanWorld({
      files: (p) => (p === ACTIVE ? ['session.v4.jsonl'] : worldFiles(p)),
    })
    const plan = await scanOrphanAttachments(made.deps)
    expect(plan.entries).toEqual([])
    expect(plan.bytes).toBe(0)
    expect(plan.skipped).toMatch(/无法判定孤儿/)
    expect(plan.skipped).toMatch(/没有可读的会话日志/)
    expect(plan.skipped).not.toMatch(/另有/)
  })

  it('多处引用源读不出 ⇒ 诊断原文带出其余失败计数（issue #20 附带建议）', async () => {
    const SECOND = '/h/sessions/--p--/session-second'
    const made = orphanWorld({
      dirs: (p) => {
        if (p === '/h/sessions/--p--') return ['session-active', 'session-second']
        return worldDirs(p)
      },
      files: (p) => {
        if (p === ACTIVE || p === SECOND) return ['deleted.json']
        return worldFiles(p)
      },
    })
    const plan = await scanOrphanAttachments(made.deps)
    expect(plan.entries).toEqual([])
    expect(plan.bytes).toBe(0)
    expect(plan.skipped).toContain(ACTIVE)
    expect(plan.skipped).toContain('（另有 1 处）')
  })

  it('对象前缀目录列不出 ⇒ 跳过；非 ENOENT 的 stat 失败同样整份跳过（fail closed）', async () => {
    const listFailed = orphanWorld({
      dirs: (p) => {
        if (p === OBJECTS) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
        return worldDirs(p)
      },
    })
    const listed = await scanOrphanAttachments(listFailed.deps)
    expect(listed.entries).toEqual([])
    expect(listed.skipped).toMatch(/无法判定孤儿/)

    const statFailed = orphanWorld({
      statFile: (p) => {
        if (p === imagePath(ID3)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
        return { size: worldSizes()[p] ?? 0 }
      },
    })
    const planned = await scanOrphanAttachments(statFailed.deps)
    expect(planned.entries).toEqual([])
    expect(planned.bytes).toBe(0)
    expect(planned.skipped).toMatch(/无法判定孤儿/)
  })

  it('clean 只删计划里的孤儿对象；objects 内非规范名字与平级 tmp / v2 / cache 不碰', async () => {
    const removed: string[] = []
    const made = orphanWorld({
      removeFile: (p) => {
        removed.push(p)
      },
    })
    const stats = await cleanOrphanAttachments(made.deps)
    // 线上读数就这三格：`failedKeys` 是批尾的内部读数，不从维护卡的回执过线。
    expect(stats).toEqual({ removed: 1, freedBytes: 30, failed: 0 })
    expect(removed).toEqual([imagePath(ID3)])
    const listed = made.fs.listFiles.mock.calls.map(([p]) => p)
    for (const ignored of ['tmp', 'file-objects', 'v2', 'cache']) {
      expect(listed).not.toContain(`${OBJECTS}/${ignored}`)
      expect(listed).not.toContain(`${HOME}/attachments/v1/${ignored}`)
    }
  })

  it('跳过时 clean 一件都不删，回执原样带 skipped', async () => {
    const removed: string[] = []
    const made = orphanWorld({
      files: (p) => (p === ACTIVE ? ['session.v4.jsonl'] : worldFiles(p)),
      removeFile: (p) => {
        removed.push(p)
      },
    })
    const stats = await cleanOrphanAttachments(made.deps)
    expect(stats).toMatchObject({ removed: 0, freedBytes: 0, failed: 0 })
    expect(stats.skipped).toMatch(/无法判定孤儿/)
    expect(removed).toEqual([])
    expect(made.fs.removeFile).not.toHaveBeenCalled()
  })

  it('clean：被引用对象的 stat 失败不阻断孤儿清理；孤儿候选 stat 失败仍整趟跳过', async () => {
    const removed: string[] = []
    const referencedStatFailed = orphanWorld({
      statFile: (p) => {
        if (p === imagePath(ID)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
        return { size: worldSizes()[p] ?? 0 }
      },
      removeFile: (p) => {
        removed.push(p)
      },
    })
    await expect(cleanOrphanAttachments(referencedStatFailed.deps)).resolves.toEqual({
      removed: 1,
      freedBytes: 30,
      failed: 0,
    })
    expect(removed).toEqual([imagePath(ID3)])

    const orphanStatFailed = orphanWorld({
      statFile: (p) => {
        if (p === imagePath(ID3)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
        return { size: worldSizes()[p] ?? 0 }
      },
      removeFile: (p) => {
        removed.push(p)
      },
    })
    const stats = await cleanOrphanAttachments(orphanStatFailed.deps)
    expect(stats).toMatchObject({ removed: 0, freedBytes: 0, failed: 0 })
    expect(stats.skipped).toMatch(/无法判定孤儿/)
    expect(removed).toEqual([imagePath(ID3)])
  })
})

// 批级计划（「一次批一扫」）：一批多组共享**一次**剩余引用扫描——这是批量永久删除的性能主菜。
// 候选 → 组的映射（`byGroup`）只收进 `plan.entries` 的对象，且对象**单归属**：同批多组候选命中
// 同一个对象时只归第一组（按组序先到先得），批内读数相加才不双计。
describe('批级独占计划：一次批一扫', () => {
  const GA = '/h/session-trash/20260101T000000Z-session-a'
  const GB = '/h/session-trash/20260101T000000Z-session-b'
  const REMAINING = '/h/sessions/--p--/session-c'
  const LOG = 'session.v4.jsonl.zstd'
  const sessionsEmpty = (p: string) =>
    p === '/h/sessions' ? ['--p--'] : p === '/h/sessions/--p--' ? ['session-c'] : []

  it('两组共享一次剩余引用扫描：同一引用源只走一遍', async () => {
    const made = makeWorld({
      logs: {
        [`${GA}/${LOG}`]: log('session-a', ID),
        [`${GB}/${LOG}`]: log('session-b', ID2),
        [`${REMAINING}/${LOG}`]: log('session-c', ID3),
      },
      dirs: sessionsEmpty,
      files: (p) => (p === GA || p === GB || p === REMAINING ? [LOG] : []),
      sizes: { [imagePath(ID)]: 7, [imagePath(ID2)]: 8, [imagePath(ID3)]: 9 },
    })
    const batch = await planBatchAttachmentRemoval(made.deps, [
      { id: 'ga', dirs: [GA] },
      { id: 'gb', dirs: [GB] },
    ])
    // 性能主菜的判据：两组共享同一次全语料扫描（逐组各扫时这两个计数都会是 2）。
    expect(made.fs.readFile.mock.calls.filter(([p]) => p === `${REMAINING}/${LOG}`)).toHaveLength(1)
    expect(made.fs.listFiles.mock.calls.filter(([p]) => p === REMAINING)).toHaveLength(1)
    expect(batch.plan.entries.map((e) => e.id)).toEqual([ID, ID2])
    expect(batch.plan.bytes).toBe(15)
    expect(batch.plan.skipped).toBeUndefined()
  })

  it('候选目录的 exists 读失败只跳过该组，不把整批计划炸掉', async () => {
    const made = makeWorld({
      logs: { [`${GB}/${LOG}`]: log('session-b', ID2) },
      dirs: sessionsEmpty,
      files: (p) => (p === GB ? [LOG] : []),
      sizes: { [imagePath(ID2)]: 8 },
    })
    made.fs.exists.mockImplementation(async (p: string) => {
      if (p === GA) throw new Error('EACCES: exists')
      return true
    })
    const batch = await planBatchAttachmentRemoval(made.deps, [
      { id: 'ga', dirs: [GA] },
      { id: 'gb', dirs: [GB] },
    ])
    expect(batch.plan.entries.map((entry) => entry.id)).toEqual([ID2])
    expect(batch.plan.skipped).toMatch(/1 个被删会话日志读不出/)
    expect(batch.unreadableCandidatesByGroup.get('ga')).toBe(1)
    expect(batch.byGroup.get('gb')).toEqual(new Set([attachmentKeyOf('image', ID2)]))
  })

  it('对象 stat 读不出按单归属记进自己的组：合计句在 skipped，组数在 byGroup 面', async () => {
    const made = makeWorld({
      logs: { [`${GA}/${LOG}`]: log('session-a', ID), [`${GB}/${LOG}`]: log('session-b', ID2) },
      dirs: sessionsEmpty,
      files: (p) => (p === GA || p === GB ? [LOG] : []),
      // ID 的 stat 抛错（权限档，不是"不在"）；ID2 正常。
      sizes: { [imagePath(ID2)]: 8 },
    })
    made.fs.statFile.mockImplementation(async (p: string) => {
      if (p === imagePath(ID)) throw new Error('EACCES: stat')
      return { size: 8 }
    })
    const batch = await planBatchAttachmentRemoval(made.deps, [
      { id: 'ga', dirs: [GA] },
      { id: 'gb', dirs: [GB] },
    ])
    expect(batch.plan.entries.map((entry) => entry.id)).toEqual([ID2])
    expect(batch.plan.skipped).toMatch(/1 个附件对象读不出/)
    expect(batch.unreadableObjectsByGroup.get('ga')).toBe(1)
    expect(batch.unreadableObjectsByGroup.has('gb')).toBe(false)
    // 对象的读不出是逐组事实，不进全批共享格（那里只住证明失败）。
    expect(batch.sharedSkipped).toBeUndefined()
  })

  it('byGroup 只含进 plan.entries 的对象：剩余仍引用的共享图不归任何组', async () => {
    // GB 的日志与剩余会话都引用 ID2 ⇒ 共享保留、不进 entries ⇒ 也不进 byGroup。
    const made = makeWorld({
      logs: {
        [`${GA}/${LOG}`]: log('session-a', ID),
        [`${GB}/${LOG}`]: log('session-b', ID2),
        [`${REMAINING}/${LOG}`]: log('session-c', ID2),
      },
      dirs: sessionsEmpty,
      files: (p) => (p === GA || p === GB || p === REMAINING ? [LOG] : []),
      sizes: { [imagePath(ID)]: 7, [imagePath(ID2)]: 8 },
    })
    const batch = await planBatchAttachmentRemoval(made.deps, [
      { id: 'ga', dirs: [GA] },
      { id: 'gb', dirs: [GB] },
    ])
    expect(batch.plan.entries.map((e) => e.id)).toEqual([ID])
    expect(batch.byGroup.get('ga')).toEqual(new Set([attachmentKeyOf('image', ID)]))
    expect(batch.byGroup.has('gb')).toBe(false)
  })

  it('同一对象被两组候选命中 ⇒ 只归第一组（对象单归属，批内相加不双计）', async () => {
    const made = makeWorld({
      logs: { [`${GA}/${LOG}`]: log('session-a', ID), [`${GB}/${LOG}`]: log('session-b', ID) },
      dirs: () => [],
      files: (p) => (p === GA || p === GB ? [LOG] : []),
      sizes: { [imagePath(ID)]: 7 },
    })
    const batch = await planBatchAttachmentRemoval(made.deps, [
      { id: 'ga', dirs: [GA] },
      { id: 'gb', dirs: [GB] },
    ])
    expect(batch.plan.entries.map((e) => e.id)).toEqual([ID])
    expect(batch.byGroup.get('ga')).toEqual(new Set([attachmentKeyOf('image', ID)]))
    expect(batch.byGroup.has('gb')).toBe(false)
  })

  it('同 id 的两组按并集合并候选（不静默丢后一组）', async () => {
    const made = makeWorld({
      logs: { [`${GA}/${LOG}`]: log('session-a', ID), [`${GB}/${LOG}`]: log('session-b', ID2) },
      dirs: () => [],
      files: (p) => (p === GA || p === GB ? [LOG] : []),
      sizes: { [imagePath(ID)]: 7, [imagePath(ID2)]: 8 },
    })
    const batch = await planBatchAttachmentRemoval(made.deps, [
      { id: 'dup', dirs: [GA] },
      { id: 'dup', dirs: [GB] },
    ])
    expect(batch.plan.entries.map((e) => e.id)).toEqual([ID, ID2])
    expect(batch.byGroup.get('dup')).toEqual(new Set([attachmentKeyOf('image', ID), attachmentKeyOf('image', ID2)]))
  })

  it('跨组共享候选目录只读一次，对象仍按组序单归属', async () => {
    const made = makeWorld({
      logs: { [`${GA}/${LOG}`]: log('session-a', ID), [`${GB}/${LOG}`]: log('session-b', ID2) },
      dirs: () => [],
      files: (p) => (p === GA || p === GB ? [LOG] : []),
      sizes: { [imagePath(ID)]: 7, [imagePath(ID2)]: 8 },
    })
    const batch = await planBatchAttachmentRemoval(made.deps, [
      { id: 'ga', dirs: [GA] },
      { id: 'gb', dirs: [GA, GB] },
    ])
    expect(made.fs.listFiles.mock.calls.filter(([p]) => p === GA)).toHaveLength(1)
    expect(batch.plan.entries.map((entry) => entry.id)).toEqual([ID, ID2])
    expect(batch.byGroup.get('ga')).toEqual(new Set([attachmentKeyOf('image', ID)]))
    expect(batch.byGroup.get('gb')).toEqual(new Set([attachmentKeyOf('image', ID2)]))
  })

  it('同一不可读候选目录被两组共享 ⇒ 合计只数一次，逐组仍各归因一次', async () => {
    const made = makeWorld({
      logs: {},
      dirs: sessionsEmpty,
      files: (p) => (p === GA ? [LOG] : []),
    })
    const batch = await planBatchAttachmentRemoval(made.deps, [
      { id: 'ga', dirs: [GA] },
      { id: 'gb', dirs: [GA] },
    ])
    expect(batch.plan.skipped).toBe('1 个被删会话日志读不出')
    expect(batch.unreadableCandidatesByGroup.get('ga')).toBe(1)
    expect(batch.unreadableCandidatesByGroup.get('gb')).toBe(1)
    expect(made.fs.listFiles.mock.calls.filter(([p]) => p === GA)).toHaveLength(1)
  })

  it('剩余引用源读不出 ⇒ 整体 skipped（fail closed 照旧），byGroup 空', async () => {
    const made = makeWorld({
      logs: { [`${GA}/${LOG}`]: log('session-a', ID) },
      dirs: sessionsEmpty,
      // 剩余会话声明有日志但没有夹具 ⇒ readFile 抛 ⇒ 读不出，不折成"没有引用"。
      files: (p) => (p === GA || p === REMAINING ? [LOG] : []),
      sizes: { [imagePath(ID)]: 7 },
    })
    const batch = await planBatchAttachmentRemoval(made.deps, [{ id: 'ga', dirs: [GA] }])
    expect(batch.plan.entries).toEqual([])
    expect(batch.plan.skipped).toMatch(/无法证明独占|读不到/)
    expect(batch.byGroup.size).toBe(0)
  })

  it('executeAttachmentRemoval 回执带 failedKeys：失败对象逐个点名（批尾按组归失败要用）', async () => {
    const made = makeWorld({
      logs: {},
      sizes: { [imagePath(ID)]: 7, [imagePath(ID2)]: 8 },
      removeFile: (p) => {
        if (p === imagePath(ID2)) throw new Error('EBUSY')
      },
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const stats = await executeAttachmentRemoval(made.deps, {
        entries: [
          { kind: 'image' as const, id: ID, path: imagePath(ID), bytes: 7 },
          { kind: 'image' as const, id: ID2, path: imagePath(ID2), bytes: 8 },
        ],
        bytes: 15,
      })
      expect(stats).toEqual({ removed: 1, freedBytes: 7, failed: 1, failedKeys: [attachmentKeyOf('image', ID2)] })
    } finally {
      warn.mockRestore()
    }
  })
})
