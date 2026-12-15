// 主 subject：`src/server/services/verbs/search.ts`。文件按主 subject 落位（目录与 `src/` 严格 1:1 镜像）。
// 命中预览（`src/server/services/verbs/search.ts` 的 `runSearchPreview`）：按 messageIndex 取三格窗口与命中序号。
//
// 判据：命中格一定在窗口内且带高亮区间；邻句只做上下文、不带高亮；首/尾命中少一格；
// 寻址只认清册行（外部输入进不了文件系统），不是这一次查询的命中位置就回 400。
import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { createFakeDeps } from '../../../support/fake-deps.js'
import { failureOf, trashEntry } from '../../../support/world.js'
import {
  runSearchPreview,
  SEARCH_MAX_LOG_BYTES,
  type SearchPreviewRequest,
} from '../../../../src/server/services/verbs/search.js'

const rec = (o: unknown): string => JSON.stringify(o)
const userMsg = (text: string, time = 1): string =>
  rec({
    type: 'user/message',
    time,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
  })
const assistantMsg = (text: string, time = 2): string =>
  rec({
    type: 'assistant/message',
    time,
    data: { message: { content: [{ type: 'text', text }] } },
  })
const commandRun = (name: string, args: string, time = 1): string =>
  rec({
    type: 'command/run',
    time,
    data: { commandId: `cmd-${time}`, name, args, source: { kind: 'user' } },
  })
const logOf = (...lines: string[]): Buffer => zlib.zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'))
const LOG_NAME = 'session.v4.jsonl.zstd'

function worldOf(entries: { id: string; log: Buffer; parentEntryId?: string }[]) {
  const seed = entries.map((entry) =>
    trashEntry(entry.id, {
      title: '标题',
      ...(entry.parentEntryId === undefined ? {} : { parentEntryId: entry.parentEntryId }),
    }),
  )
  const logs = new Map(entries.map((entry) => [entry.id, entry.log]))
  const idOf = (path: string): string | undefined => seed.map((row) => row.id).find((id) => path.includes(id))
  const { deps } = createFakeDeps({
    seed,
    fs: {
      files: () => [LOG_NAME],
      readFile: async (path: string) => {
        const id = idOf(path)
        return (id === undefined ? undefined : logs.get(id)) ?? Buffer.alloc(0)
      },
      statFile: async () => ({ size: 0 }),
    },
  })
  return { deps, rows: seed }
}

const request = (over: Partial<SearchPreviewRequest> = {}): SearchPreviewRequest => ({
  query: '附件',
  rowId: 'r1',
  messageIndex: 1,
  ...over,
})

describe('runSearchPreview', () => {
  it('回三格：前邻 / 命中 / 后邻，命中格带 isHit 与高亮区间', async () => {
    const log = logOf(userMsg('第一句', 1), assistantMsg('这里提到附件', 2), userMsg('第三句', 3))
    const { deps, rows } = worldOf([{ id: 'r1', log }])
    const preview = await runSearchPreview(deps, request({ messageIndex: 1 }), rows)
    expect(preview.messages.map((message) => message.messageIndex)).toEqual([0, 1, 2])
    expect(preview.messages.map((message) => message.isHit)).toEqual([false, true, false])
    const hit = preview.messages[1]
    expect(hit?.ranges.length).toBe(1)
    expect(hit === undefined ? '' : hit.text.slice(hit.ranges[0]?.[0], hit.ranges[0]?.[1])).toBe('附件')
    expect(hit?.truncated).toBe(false)
  })

  it('命中是首条消息时只有两格，hitIndex 为 0', async () => {
    const log = logOf(assistantMsg('开头就提附件', 1), userMsg('第二句', 2))
    const { deps, rows } = worldOf([{ id: 'r1', log }])
    const preview = await runSearchPreview(deps, request({ messageIndex: 0 }), rows)
    expect(preview.messages.map((message) => message.messageIndex)).toEqual([0, 1])
    expect(preview.hitIndex).toBe(0)
    expect(preview.hitCount).toBe(1)
    expect(preview.previousHitMessageIndex).toBe(null)
    expect(preview.nextHitMessageIndex).toBe(null)
  })

  it('用户 command/run 提问命令经原始日志预过滤进入预览窗口', async () => {
    const log = logOf(commandRun('goal', ' 优化附件', 1), assistantMsg('收到', 2))
    const { deps, rows } = worldOf([{ id: 'r1', log }])
    const preview = await runSearchPreview(deps, request({ query: '附件', messageIndex: 0 }), rows)
    expect(preview.messages.map((message) => message.text)).toEqual(['/goal 优化附件', '收到'])
    expect(preview.messages[0]?.isHit).toBe(true)
    expect(preview.hitCount).toBe(1)
  })

  it('hitIndex 数的是本会话里第几处命中消息', async () => {
    const log = logOf(userMsg('附件一', 1), userMsg('无关', 2), userMsg('附件二', 3), userMsg('附件三', 4))
    const { deps, rows } = worldOf([{ id: 'r1', log }])
    const preview = await runSearchPreview(deps, request({ messageIndex: 2 }), rows)
    expect(preview.hitCount).toBe(3)
    expect(preview.hitIndex).toBe(1)
    // 相邻命中是**整条会话**的命中序：客户端据此导航，不需要把搜索结果页加载了几条掺进来。
    expect(preview.previousHitMessageIndex).toBe(0)
    expect(preview.nextHitMessageIndex).toBe(3)
  })

  it('长命中消息以命为中心开窗，命中一定在窗口内', async () => {
    const log = logOf(userMsg(`${'前'.repeat(2000)}附件${'后'.repeat(2000)}`, 1))
    const { deps, rows } = worldOf([{ id: 'r1', log }])
    const preview = await runSearchPreview(deps, request({ messageIndex: 0 }), rows)
    const hit = preview.messages[0]
    expect(hit?.truncated).toBe(true)
    expect(hit?.text).toContain('附件')
  })

  it('子会话的命中归到组根，rowId 仍是孩子', async () => {
    const log = logOf(userMsg('孩子提到附件', 1))
    const { deps, rows } = worldOf([
      { id: 'root', log: logOf(userMsg('父的说法', 1)) },
      { id: 'kid', log, parentEntryId: 'root' },
    ])
    const preview = await runSearchPreview(deps, request({ rowId: 'kid', messageIndex: 0 }), rows)
    expect(preview.groupId).toBe('root')
    expect(preview.rowId).toBe('kid')
  })

  it('不是这一次查询的命中位置回 400', async () => {
    const log = logOf(userMsg('没有那个词', 1))
    const { deps, rows } = worldOf([{ id: 'r1', log }])
    const failure = await failureOf(runSearchPreview(deps, request({ messageIndex: 0 }), rows))
    expect(failure.code).toBe('sessiondelete/bad-request')
  })

  it('messageIndex 越界回 400', async () => {
    const log = logOf(userMsg('附件', 1))
    const { deps, rows } = worldOf([{ id: 'r1', log }])
    const failure = await failureOf(runSearchPreview(deps, request({ messageIndex: 9 }), rows))
    expect(failure.code).toBe('sessiondelete/bad-request')
  })

  it('rowId 不在清册里回 not-found', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', log: logOf(userMsg('附件', 1)) }])
    const failure = await failureOf(runSearchPreview(deps, request({ rowId: '不存在', messageIndex: 0 }), rows))
    expect(failure.code).toBe('sessiondelete/not-found')
  })

  it('邻句也包含查询词时仍从开头截断 200 字符，不以查询词重定位', async () => {
    const previous = `${'前文'.repeat(30)}结尾才出现附件`
    const log = logOf(userMsg(previous, 1), assistantMsg('这一句命中附件', 2))
    const { deps, rows } = worldOf([{ id: 'r1', log }])
    const preview = await runSearchPreview(deps, request({ messageIndex: 1 }), rows)
    const neighbor = preview.messages[0]
    expect(neighbor?.isHit).toBe(false)
    expect(neighbor?.text.startsWith('前文')).toBe(true)
    expect(neighbor?.ranges).toEqual([])
  })

  it('日志压缩字节超过 SEARCH_MAX_LOG_BYTES 时直接拒读', async () => {
    let readCalled = false
    const seed = [trashEntry('r1', { title: '标题' })]
    const { deps } = createFakeDeps({
      seed,
      fs: {
        files: () => [LOG_NAME],
        statFile: async () => ({ size: SEARCH_MAX_LOG_BYTES + 1 }),
        readFile: async () => {
          readCalled = true
          return Buffer.alloc(0)
        },
      },
    })
    const failure = await failureOf(runSearchPreview(deps, request({ messageIndex: 0 }), seed))
    expect(failure.code).toBe('sessiondelete/io')
    expect(readCalled).toBe(false)
  })

  it('坏掉的 zstd 日志回 io 错误而不是裸抛解压异常', async () => {
    const { deps, rows } = worldOf([{ id: 'r1', log: Buffer.from('not-zstd-frame') }])
    const failure = await failureOf(runSearchPreview(deps, request({ messageIndex: 0 }), rows))
    expect(failure.code).toBe('sessiondelete/io')
  })
})
