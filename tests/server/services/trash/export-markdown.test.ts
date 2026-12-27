/**
 * 单条会话 Markdown 导出（`src/server/services/trash/export-markdown.ts`）：
 * 文件名消毒、dialogue vs full 两档折叠、无分页整本导出、HTML 块边界、体量截断闸，
 * 以及回收站 / 归档两路寻址与错误映射。
 */
import zlib from 'node:zlib'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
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
const renderGfm = (markdown: string) =>
  renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm], skipHtml: true }, markdown))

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
  it('标题里的行内代码保留字面量，普通文本里的标签不生效', () => {
    const fold = createMarkdownExportFold('dialogue')
    fold.add({ type: 'session/title', data: { title: '修复 `<button>` 与 ``A `B` & C``\r\n<details>' } })
    const { markdown } = fold.finish({ source: 'archive', sessionId: 's-title' })
    expect(renderGfm(markdown)).toContain(
      '<h1>修复 <code>&lt;button&gt;</code> 与 <code>A `B` &amp; C</code> &lt;details&gt;</h1>',
    )
  })

  it.each(['````', '~~~'])('助手回复中断时，未闭合的 %s 围栏不吞掉后续步骤和文末信息', (fence) => {
    const fold = createMarkdownExportFold('full', { maxChars: 1000 })
    const reply = [
      '```html\n<div>已完成</div>\n```',
      '- ```json\n  {}\n  ```',
      '<pre>\n```\n</pre>',
      `${fence}md\r\n` + '```',
    ].join('\n\n')
    fold.add({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: reply }] } },
    })
    fold.add({ type: 'system/message', data: { message: { content: [{ type: 'text', text: '后续步骤' }] } } })
    fold.add({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'x'.repeat(1000) }] },
    })
    const { markdown, truncated } = fold.finish({ source: 'archive', sessionId: 's-fence' })
    expect(truncated).toBe(true)
    expect(markdown.length).toBeLessThanOrEqual(1000)
    const html = renderGfm(markdown)
    expect(html).toContain('```\n</code></pre>')
    expect(html).not.toContain('后续步骤')
    expect(html).toContain('<strong>Session details</strong>')
    expect(html).toContain('<strong>Export truncated</strong>')
  })

  it.each(['- ```js\n  run()\n  ```', '<pre>\n```\n</pre>', '```md\n```js\n````'])(
    '完整的列表、HTML 或围栏不额外打开代码块 · %s',
    (text) => {
      const fold = createMarkdownExportFold('dialogue')
      fold.add({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
      const { markdown } = fold.finish({ source: 'archive', sessionId: 's-complete' })
      expect(markdown).toContain(`${text}\n\n---`)
      expect(renderGfm(markdown)).toContain('<strong>Session details</strong>')
    },
  )

  it.each(['- 示例\n\n  ```ts\n  run()', '- ```ts\n  run()\n\n普通段落\n\n~~~js\nnext()'])(
    '列表内中断的代码不影响后续顶层内容 · %s',
    (text) => {
      const fold = createMarkdownExportFold()
      fold.add({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
      const { markdown } = fold.finish({ source: 'archive', sessionId: 's-list' })
      expect(renderGfm(markdown)).toContain('<strong>Session details</strong>')
    },
  )

  it('提问整体引用，嵌套引用、列表与代码保持原意，后续回答的表格在引用外', () => {
    const fold = createMarkdownExportFold('dialogue')
    fold.add({
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [{ type: 'text', text: '帮我检查：\r\n\r\n> 原始需求\r\n\r\n- 保留缩进\n\n```js\n  run()\n```' }],
      },
    })
    fold.add({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '| 检查项 | 结果 |\n| --- | --- |\n| 缩进 | 通过 |' }] } },
    })
    const { markdown } = fold.finish({ source: 'archive', sessionId: 's-layout' })
    const html = renderGfm(markdown)
    expect(html).toContain('<h2>User #01</h2>')
    expect(html).toMatch(/<blockquote>.*帮我检查：.*<blockquote>.*原始需求.*<\/blockquote>/su)
    expect(html).toMatch(/<li>保留缩进<\/li>.*<code[^>]*> {2}run\(\)\n<\/code>.*<\/blockquote>.*<table>/su)
    expect(html).toContain('<td>通过</td>')
  })

  it('dialogue 模式先读完整问答，再查会话信息（不受详情 30 块 / 16KB 截断）', () => {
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
    expect(out.markdown).toContain('> - `shot.png` · Image · 4.0 KB')
    expect(out.markdown).toContain('`deepseek-reasoner`')
    expect(out.markdown).toMatch(/回答 35.*`session-long-1`.*`\/workspace\/demo`/su)
    expect(out.markdown).toContain('2026-12-20 08:30:00 UTC')
    expect(out.markdown.match(/^---$/gmu)).toHaveLength(1) // 仅在会话信息前分隔
    expect(out.markdown).not.toContain('内部思考不应出现在 dialogue 模式')
    expect(out.markdown).not.toContain('<details>')
  })

  it('创建时间缺失且首条时间越界时，以首个有效时间标注 UTC 日期', () => {
    const fold = createMarkdownExportFold()
    for (const time of [9e18, Date.UTC(2026, 11, 20, 23, 59), Date.UTC(2026, 11, 21)]) {
      fold.add({
        type: 'user/message',
        time,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] },
      })
    }
    const { markdown } = fold.finish({ source: 'archive', sessionId: 's-invalid-time' })
    expect(markdown).toContain('2026-12-20 UTC')
    expect(markdown).toContain('## User #01\n')
    expect(markdown).toContain('## User #02 · 23:59:00')
    expect(markdown).toContain('## User #03 · 2026-12-21 00:00:00')
  })

  it('同日只列时刻，跨日补回日期，工作步骤沿用相同时区和精度', () => {
    const fold = createMarkdownExportFold('full')
    const midnight = Date.UTC(2026, 11, 21)
    fold.add({ type: 'session', createdAt: midnight - 2000 })
    fold.add({
      type: 'user/message',
      time: midnight - 1000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] },
    })
    fold.add({
      type: 'assistant/message',
      time: midnight + 42,
      data: {
        message: {
          content: [
            { type: 'reasoning', text: '检查' },
            { type: 'text', text: '完成' },
          ],
        },
      },
    })
    const { markdown } = fold.finish({ source: 'archive', sessionId: 's-midnight' })
    expect(markdown).toContain('2026-12-20 UTC')
    expect(markdown).toContain('## User #01 · 23:59:59')
    expect(markdown).toContain('<summary>Reasoning · 2026-12-21 00:00:00.042</summary>')
    expect(markdown).toContain('**Assistant** · *2026-12-21 00:00:00.042*')
    expect(markdown.match(/^---$/gmu)).toHaveLength(1)
  })

  it('完整记录的每一步各占一个连续 HTML 块，空行和日志内的标签不能把内容挤到折叠区外', () => {
    const fold = createMarkdownExportFold('full')
    const text = { type: 'text', text: '步骤首行\r\n \t\r\n下一行 & </details>' }
    const file = {
      type: 'file',
      attachment: { attachmentId: `sha256:${'b'.repeat(64)}`, name: 'a</code>\n\n<details>.ts', bytes: 12 },
    }
    fold.add({ type: 'system/message', data: { message: { content: [text] } } })
    fold.add({ type: 'user/message', data: { source: { kind: 'env' }, content: [text, file] } })
    fold.add({ type: 'assistant/message', data: { message: { content: [{ ...text, type: 'reasoning' }] } } })
    fold.add({ type: 'tool/call', data: { callId: 'c', name: 'a\n\n</summary>', arguments: '{\n\n  "a": "<x>"\n}' } })
    fold.add({ type: 'tool/result', data: { message: { toolCallId: 'c', content: [text, file] } } })
    fold.add({ type: 'compaction/summary', data: { summary: [text] } })
    fold.add({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '后续**回答**' }] } } })

    const { markdown } = fold.finish({ source: 'archive', sessionId: 's-html' })
    // Typora 在空行处拆块。即使一行上只有空格或制表符，也不能把 HTML 折叠块分成两段。
    const steps = markdown.split(/\r?\n[ \t]*\r?\n/u).filter((chunk) => chunk.startsWith('<details>'))
    expect(steps).toHaveLength(5)
    for (const step of steps) {
      expect(step).toMatch(/<\/details>$/u)
      expect(step.match(/<\/?details>/gu)).toEqual(['<details>', '</details>'])
      expect(step).toContain('下一行 &amp; &lt;/details&gt;')
    }
    expect(markdown).toContain('a&lt;/code&gt;  &lt;details&gt;.ts')
    expect(markdown).toContain('&lt;/summary&gt;')
    expect(markdown).toContain('&lt;x&gt;')
    // 用 GFM 隐去原始 HTML 后只应剩下对话，验证后续 Markdown 仍能独立解析。
    const visible = renderGfm(markdown)
    expect(visible).not.toContain('步骤首行')
    expect(visible).toContain('后续<strong>回答</strong>')
  })

  it('full 模式包含思考、配对工具调用与预格式化输出，并按 maxToolChars / maxChars 诚实截断', () => {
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
    expect(out.markdown).toContain('<pre><code>```ts')
    expect(out.markdown).toContain('(result truncated)')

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

  it('问答和文末信息刚好放下时保留短回复，超限后才为提示腾出整块', () => {
    const render = (maxChars: number) => {
      const fold = createMarkdownExportFold('dialogue', { maxChars })
      fold.add({
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '原始提问\n'.repeat(200) }] },
      })
      fold.add({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '短回复' }] } } })
      return fold.finish({ source: 'archive', sessionId: 's-exact' })
    }
    const full = render(5000)
    expect(full.markdown).toContain('短回复')
    expect(render(full.markdown.length)).toEqual(full)

    const clipped = render(full.markdown.length - 1)
    expect(clipped.truncated).toBe(true)
    expect(clipped.markdown.length).toBeLessThan(full.markdown.length)
    expect(clipped.markdown).not.toContain('原始提问')
    expect(clipped.markdown).toContain('`s-exact`')
    expect(clipped.markdown).toContain('Export truncated')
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
    expect(outDialogue.markdown).toContain('## User #01\n\n> /goal 完成验证')
    expect(outDialogue.markdown).toContain('`` /proj/`demo` ``')
    expect(outDialogue.markdown).not.toContain('**Created**')
    expect(outDialogue.markdown.match(/\*\*Assistant\*\*/gu)).toHaveLength(1)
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
