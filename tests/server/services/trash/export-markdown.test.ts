/**
 * 单条会话 Markdown 导出（`src/server/services/trash/export-markdown.ts`）：
 * 文件名消毒、dialogue vs full 两档折叠、无分页整本导出、代码围栏防冲突、体量截断闸，
 * 以及回收站 / 归档两路寻址与错误映射。
 */
import zlib from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  createMarkdownExportFold,
  exportArchiveMarkdown,
  exportTrashMarkdown,
  safeExportFilename,
} from '../../../../src/server/services/trash/export-markdown.js'
import { makeEntryId, type TrashEntry } from '../../../../src/server/services/trash/entry.js'
import { MAX_SESSION_LOG_BYTES } from '../../../../src/server/services/log/session-log.js'
import type { DetailDeps } from '../../../../src/server/services/trash/detail-blocks.js'
import { createMemoryManifest } from '../../../support/memory-manifest.js'
import { createFakeDeps } from '../../../support/fake-deps.js'
import { trashEntry } from '../../../support/world.js'

const DELETED_AT = Date.UTC(2026, 11, 20, 8, 30, 0)
const ENTRY_ID = makeEntryId(DELETED_AT, 'session-export-1234')
const rec = (o: unknown) => JSON.stringify(o)
const frame = (...lines: string[]) => zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8'))

const makeTrashEntry = (): TrashEntry =>
  trashEntry(ENTRY_ID, {
    sessionId: 'session-export-1234',
    workspaceId: 'ws-1',
    wasArchived: false,
    deletedAt: DELETED_AT,
    title: '排障：数据库连接超时',
    sizeBytes: 2048,
  })

describe('safeExportFilename', () => {
  it('清洗非法/控制/双向覆盖字符、保留中文、剥离首尾点并规避 Windows 保留设备名', () => {
    expect(safeExportFilename('排障: a/b\\c*?"<>|', 'session-abcdef123456')).toBe('排障_ a_b_c______-abcdef12.md')
    expect(safeExportFilename('   ', 'session-abcdef123456')).toBe('abcdef12.md')
    expect(safeExportFilename('topic abcdef12', 'session-abcdef123456')).toBe('topic abcdef12.md')
    expect(safeExportFilename('', 'session-con')).toBe('session-con.md')
    expect(safeExportFilename('NUL.log', 'session-nul')).toBe('session-NUL.log.md')
    expect(safeExportFilename('.env', 'session-12345678')).toBe('env-12345678.md')
    expect(safeExportFilename(`${'.'.repeat(59)} x`, '!!!')).toBe('session.md')
    expect(safeExportFilename(`abc\u202emd\u007f`, 'session-12345678')).toBe('abc_md_-12345678.md')
  })
})

describe('createMarkdownExportFold', () => {
  it('dialogue 模式只导出元数据与完整用户/助手对话（不受详情 30 块 / 16KB 截断）', () => {
    const fold = createMarkdownExportFold('dialogue')
    fold.add({ type: 'session', createdAt: 1_760_000_000_000, cwd: '/workspace/demo' })
    fold.add({ type: 'session/title', time: 1_760_000_000_100, data: { title: '长对话留底' } })
    const longReply = 'A'.repeat(20_000)
    for (let i = 1; i <= 35; i += 1) {
      fold.add({ type: 'turn/start', time: 1_760_000_000_000 + i * 1000 })
      fold.add({
        type: 'user/message',
        time: 1_760_000_000_000 + i * 1000,
        data: {
          source: { kind: 'user' },
          content: [
            { type: 'text', text: `问题 ${i}` },
            ...(i === 1
              ? [
                  {
                    type: 'image',
                    attachment: {
                      attachmentId: `sha256:${'a'.repeat(64)}`,
                      name: 'shot.png',
                      bytes: 4096,
                      mediaType: 'image/png',
                      width: 100,
                      height: 100,
                    },
                  },
                ]
              : []),
          ],
        },
      })
      fold.add({
        type: 'assistant/message',
        time: 1_760_000_000_500 + i * 1000,
        data: {
          message: {
            source: { model: 'deepseek-reasoner' },
            content: [
              { type: 'reasoning', text: '内部思考不应出现在 dialogue 模式' },
              { type: 'text', text: i === 1 ? longReply : `回答 ${i}` },
            ],
          },
        },
      })
      fold.add({
        type: 'tool/call',
        time: 1_760_000_000_600 + i * 1000,
        data: { callId: `c-${i}`, name: 'bash', arguments: '{"cmd":"ls"}' },
      })
      fold.add({
        type: 'tool/result',
        time: 1_760_000_000_700 + i * 1000,
        data: { message: { toolCallId: `c-${i}`, isError: false, content: [{ type: 'text', text: 'ok' }] } },
      })
    }

    const out = fold.finish({ source: 'trash', sessionId: 'session-long-1', deletedAt: DELETED_AT })
    expect(out.truncated).toBe(false)
    expect(out.filename).toBe('长对话留底-long-1.md')
    expect(out.markdown).toContain('# 长对话留底')
    expect(out.markdown).toContain('## User #01')
    expect(out.markdown).toContain('## User #35')
    expect(out.markdown).toContain(longReply)
    expect(out.markdown).toContain('- [image] `shot.png` (4.0 KB)')
    expect(out.markdown).toContain('deepseek-reasoner')
    expect(out.markdown).not.toContain('内部思考不应出现在 dialogue 模式')
    expect(out.markdown).not.toContain('<details>')
  })

  it('full 模式包含思考、配对工具调用与动态反引号围栏，并按 maxToolChars / maxChars 诚实截断', () => {
    const fold = createMarkdownExportFold('full', { maxToolChars: 300 })
    fold.add({ type: 'session', createdAt: 1_760_000_000_000, cwd: '/workspace/demo' })
    fold.add({
      type: 'user/message',
      time: 1_760_000_001_000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '排查脚本' }] },
    })
    fold.add({
      type: 'assistant/message',
      time: 1_760_000_002_000,
      data: {
        message: {
          content: [
            { type: 'reasoning', text: '先检查输出' },
            { type: 'text', text: '我来执行命令。' },
          ],
        },
      },
    })
    fold.add({
      type: 'tool/call',
      time: 1_760_000_003_000,
      data: { callId: 'call-1', name: 'shell', arguments: '{"cmd":"cat README.md"}' },
    })
    fold.add({
      type: 'tool/result',
      time: 1_760_000_004_000,
      data: {
        message: {
          toolCallId: 'call-1',
          isError: false,
          content: [{ type: 'text', text: '```ts\nconst x = 1\n```\n' + 'z'.repeat(400) }],
        },
      },
    })

    const out = fold.finish({ source: 'archive', sessionId: 'session-full-1' })
    expect(out.truncated).toBe(false)
    expect(out.markdown).toContain('<summary>Reasoning')
    expect(out.markdown).toContain('<summary>Tool: shell (ok)')
    // 工具输出内含 ```，围栏自动升级为 ```` 避免打断 Markdown
    expect(out.markdown).toContain('````\n```ts')
    expect(out.markdown).toContain('*(result truncated)*')

    // 总字符上限触发 truncated: true
    const capped = createMarkdownExportFold('dialogue', { maxChars: 1000 })
    capped.add({ type: 'session', createdAt: 1_760_000_000_000 })
    capped.add({
      type: 'user/message',
      time: 1_760_000_001_000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'x'.repeat(1200) }] },
    })
    const cappedOut = capped.finish({ source: 'trash', sessionId: 's-cap' })
    expect(cappedOut.truncated).toBe(true)
    expect(cappedOut.markdown).toContain('Export truncated')
    expect(cappedOut.markdown.length).toBeLessThanOrEqual(1000)
  })

  it('header 自身超闸与截断提示加入后都不越过 maxChars，并诚实标 truncated', () => {
    const giant = createMarkdownExportFold('dialogue', { maxChars: 1000 })
    giant.add({ type: 'session/title', data: { title: 'T'.repeat(2000) } })
    const giantOut = giant.finish({ source: 'archive', sessionId: 's-giant' })
    expect(giantOut.truncated).toBe(true)
    expect(giantOut.markdown).toContain('Export truncated')
    expect(giantOut.markdown.length).toBeLessThanOrEqual(1000)

    // 扫过「header 自己就超闸」与「header 还装得下、第一块装不下」的交界：输出始终不越过总字符闸。
    for (let titleLength = 0; titleLength <= 1000; titleLength += 50) {
      const fold = createMarkdownExportFold('dialogue', { maxChars: 1000 })
      fold.add({ type: 'session/title', data: { title: 'T'.repeat(titleLength) } })
      fold.add({
        type: 'user/message',
        time: 1_760_000_001_000,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
      })
      const out = fold.finish({ source: 'archive', sessionId: 's-boundary' })
      expect(out.markdown.length, `titleLength=${titleLength}`).toBeLessThanOrEqual(1000)
    }

    // 代理对（emoji 等非 BMP 字符）占 2 个 UTF-16 码元：截断后 .length 仍须 <= maxChars 且不切坏代理对。
    const astral = createMarkdownExportFold('dialogue', { maxChars: 1000 })
    astral.add({ type: 'session/title', data: { title: '🔥'.repeat(1200) } })
    const astralOut = astral.finish({ source: 'archive', sessionId: 's-astral' })
    expect(astralOut.truncated).toBe(true)
    expect(astralOut.markdown.length).toBeLessThanOrEqual(1000)
    expect(astralOut.markdown).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  })

  it('dialogue 模式下交错 reasoning 不拆断同一条助手消息，且越界时间戳与 </details> / 反引号安全处理', () => {
    const dialogue = createMarkdownExportFold('dialogue')
    dialogue.add({ type: 'session', createdAt: 1_760_000_000_000_000_000, cwd: '/proj/`demo`' })
    dialogue.add({
      type: 'command/run',
      time: Number.POSITIVE_INFINITY,
      data: { source: { kind: 'user' }, name: 'goal', args: '完成验证' },
    })
    dialogue.add({
      type: 'assistant/message',
      time: 1_760_000_001_000,
      data: {
        message: {
          content: [
            { type: 'text', text: '第一段正文' },
            { type: 'reasoning', text: '中间思考' },
            { type: 'text', text: '第二段正文' },
          ],
        },
      },
    })
    const outDialogue = dialogue.finish({ source: 'trash', sessionId: 's-interleave' })
    expect(outDialogue.markdown).toContain('## User #01\n\n/goal 完成验证')
    expect(outDialogue.markdown).toContain('`` /proj/`demo` ``')
    expect(outDialogue.markdown).not.toContain('**Created**:')
    expect(outDialogue.markdown.match(/## Assistant/gu)).toHaveLength(1)
    expect(outDialogue.markdown).toContain('第一段正文\n第二段正文')

    const full = createMarkdownExportFold('full')
    full.add({
      type: 'user/message',
      time: 1_760_000_000_000,
      data: { source: { kind: 'injection' }, content: [{ type: 'text', text: '含闭合标签 </details> 继续' }] },
    })
    full.add({
      type: 'user/message',
      time: 1_760_000_000_500,
      data: {
        source: { kind: 'injection' },
        content: [{ type: 'text', text: '也转义 </details >、</details\t> 与 <details>' }],
      },
    })
    full.add({
      type: 'tool/call',
      time: 1_760_000_001_000,
      data: { callId: 'dup', name: 'noop', arguments: '' },
    })
    full.add({
      type: 'tool/call',
      time: 1_760_000_002_000,
      data: { callId: 'dup', name: 'fail', arguments: '{"a":1}' },
    })
    full.add({
      type: 'tool/result',
      time: 1_760_000_003_000,
      data: { message: { toolCallId: 'dup', isError: false, content: [] } },
    })
    full.add({
      type: 'tool/result',
      time: 1_760_000_004_000,
      data: { message: { toolCallId: 'dup', isError: true, content: [{ type: 'text', text: 'boom' }] } },
    })
    const outFull = full.finish({ source: 'archive', sessionId: 's-full-edge' })
    expect(outFull.markdown).toContain('含闭合标签 &lt;/details&gt; 继续')
    expect(outFull.markdown).toContain('也转义 &lt;/details &gt;、&lt;/details\t&gt; 与 &lt;details&gt;')
    expect(outFull.markdown).toContain('<summary>Tool: noop (ok)')
    expect(outFull.markdown).toContain('<summary>Tool: fail (error)')
    expect(outFull.markdown).not.toContain('\n\n\n\n</details>')
  })
})

describe('exportTrashMarkdown', () => {
  it('读多帧 zstd 日志并导出，同时对缺目录 / 超大日志响亮报错', async () => {
    const raw = Buffer.concat([
      frame(
        rec({ type: 'session', version: 4, id: 'session-export-1234', createdAt: 1_760_000_000_000, cwd: '/proj' }),
      ),
      frame(
        rec({
          type: 'user/message',
          time: 1_760_000_001_000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] },
        }),
      ),
    ])
    const rows = createMemoryManifest([makeTrashEntry()])
    const deps: DetailDeps = {
      fs: {
        exists: vi.fn(async () => true),
        listFiles: vi.fn(async () => ['session.v4.jsonl.zstd']),
        statFile: vi.fn(async () => ({ size: raw.length })),
        readFile: vi.fn(async () => raw),
      },
      rows: () => rows.list(),
      home: '/h',
    }
    const exported = await exportTrashMarkdown(deps)(ENTRY_ID, 'dialogue')
    expect(exported.filename).toBe('排障：数据库连接超时-export-1.md')
    expect(exported.markdown).toContain('你好')

    const tooLargeDeps: DetailDeps = {
      ...deps,
      fs: { ...deps.fs, statFile: vi.fn(async () => ({ size: MAX_SESSION_LOG_BYTES + 1 })) },
    }
    await expect(exportTrashMarkdown(tooLargeDeps)(ENTRY_ID)).rejects.toMatchObject({ code: 'sessiondelete/io' })
  })
})

describe('exportArchiveMarkdown', () => {
  it('遵守归档寻址边界：允许已归档本体或已归档根的子会话，拒绝未归档非成员', async () => {
    const made = createFakeDeps({
      archived: (id) => id === 'archived-root',
      members: { 'archived-root': [{ sessionId: 'child-1', projectDir: '--p--' }] },
      logs: {
        'archived-root': {
          session: { createdAt: 1_760_000_000_000, cwd: '/proj' },
          events: [
            {
              type: 'user/message',
              time: 1_760_000_001_000,
              data: { source: { kind: 'user' }, content: [{ type: 'text', text: '归档内容' }] },
            },
          ],
        },
        'child-1': {
          session: { createdAt: 1_760_000_000_000, cwd: '/proj', parentSession: 'archived-root' },
          events: [
            {
              type: 'subagent/descriptor',
              time: 1_760_000_000_100,
              data: { label: '子研究' },
            },
            {
              type: 'user/message',
              time: 1_760_000_001_000,
              data: { source: { kind: 'user' }, content: [{ type: 'text', text: '子任务内容' }] },
            },
          ],
        },
        'active-other': {
          session: { createdAt: 1_760_000_000_000, cwd: '/proj' },
          events: [],
        },
      },
    })

    const rootOut = await exportArchiveMarkdown(made.deps)('archived-root', 'dialogue')
    expect(rootOut.markdown).toContain('归档内容')

    const childOut = await exportArchiveMarkdown(made.deps)('child-1', 'dialogue', 'archived-root')
    expect(childOut.filename).toBe('子研究-child-1.md')
    expect(childOut.markdown).toContain('子任务内容')

    await expect(exportArchiveMarkdown(made.deps)('active-other', 'dialogue')).rejects.toMatchObject({
      code: 'sessiondelete/not-found',
    })
    await expect(exportArchiveMarkdown(made.deps)('child-1', 'dialogue')).rejects.toMatchObject({
      code: 'sessiondelete/not-found',
    })
  })
})
