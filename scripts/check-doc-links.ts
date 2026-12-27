/**
 * 文档链接门：仓内文档互引一律写成文件相对路径，且按包含它的文件能解析到真实文件。
 *
 * 检查 Markdown 链接与内嵌 HTML 的锚链接，跳过围栏代码块和行内代码里的示例。相对路径逐段比对磁盘
 * 大小写——GitHub 区分大小写、Windows 不区分，写错大小写本地能开、线上 404。指本仓文件的
 * `github.com/.../blob|tree|raw` 绝对地址判红：它在 tag、旧版本页与 fork 上会把读者送到别处。
 * 服务页（npm、徽章、Actions、Issues、第三方）仍用绝对地址，放行。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { collectFiles } from '../tests/support/corpus.ts'
import { check as it, expect, group as describe, report } from './lib/check.ts'
import { ROOT, rel } from './lib/repo.ts'

const SKIP_DIRS = [
  '.agents',
  '.git',
  '.pnpm-store',
  '.superpowers',
  '.task-scratch',
  '.tmp',
  'coverage',
  'lib',
  'node_modules',
  'test-results',
] as const

const EXTERNAL = /^[a-z][a-z0-9+.-]*:/i
const SELF_FILE_ROUTE = /^(?:blob|tree|raw)\//

interface LinkAt {
  readonly line: number
  readonly target: string
}

/** 按 HTML 解析属性和注释，保留源行号。只加载含锚点的文档。 */
function htmlLinks(html: string): LinkAt[] {
  if (!/<a\s/i.test(html)) return []
  const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
    JSDOM: new (
      html: string,
      options: { includeNodeLocations: true },
    ) => {
      readonly window: Window
      nodeLocation(node: Node): { startLine: number } | undefined
    }
  }
  const dom = new JSDOM(html, { includeNodeLocations: true })
  const links: LinkAt[] = []
  for (const anchor of dom.window.document.querySelectorAll('a[href]')) {
    const target = anchor.getAttribute('href')?.trim()
    const line = dom.nodeLocation(anchor)?.startLine
    if (line !== undefined && target !== undefined) links.push({ line, target })
  }
  dom.window.close()
  return links
}

/** 折叠表格里的 <a href> 与普通 Markdown 链接共用同一套路径检查。 */
function linksIn(markdown: string): LinkAt[] {
  const links: LinkAt[] = []
  const lines = markdown.split('\n')
  let fence: string | undefined
  for (const [index, raw] of lines.entries()) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(raw)?.[1]
    if (fence !== undefined || marker !== undefined) {
      if (fence === undefined) fence = marker
      else if (marker?.startsWith(fence) && raw.trim() === marker) fence = undefined
      lines[index] = ''
      continue
    }
    const line = raw.replace(/(`+)([\s\S]*?)\1/g, '')
    lines[index] = line
    for (const match of line.matchAll(/\]\(([^()\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = match[1]
      if (target !== undefined) links.push({ line: index + 1, target })
    }
  }
  return links.concat(htmlLinks(lines.join('\n')))
}

/** 逐段核对磁盘上的真实大小写（Windows 上 `existsSync` 不区分）。 */
function caseExact(inside: string, root: string): boolean {
  let current = root
  for (const segment of inside.split(/[\\/]/)) {
    if (segment === '' || segment === '.') continue
    let names: string[]
    try {
      names = readdirSync(current)
    } catch {
      return false
    }
    if (!names.includes(segment)) return false
    current = join(current, segment)
  }
  return true
}

/** 相对目标按包含它的文件解析；返回问题描述，`undefined` 表示没问题。 */
function targetProblem(from: string, target: string, root: string): string | undefined {
  if (target.startsWith('#') || EXTERNAL.test(target)) return undefined
  const pathPart = target.split(/[#?]/)[0] ?? ''
  if (pathPart === '') return undefined
  if (pathPart.startsWith('/')) return '仓根绝对路径：GitHub 不按仓库根解析'
  const absolute = resolve(root, dirname(from), pathPart)
  const inside = relative(root, absolute)
  if (inside === '' || inside.startsWith('..')) return '解析到仓库之外'
  if (!existsSync(absolute)) return '目标文件不存在'
  if (statSync(absolute).isDirectory()) return '指向目录：链接应指具体文件'
  return caseExact(inside, root) ? undefined : '大小写与磁盘不一致：GitHub 区分大小写'
}

/** 本仓文件被写成 `blob` / `tree` / `raw` 绝对地址时判红；服务页地址放行。 */
function selfFileUrlProblem(target: string, repoUrl: string | undefined): string | undefined {
  if (repoUrl === undefined || !/^https?:/i.test(target) || !target.startsWith(`${repoUrl}/`)) return undefined
  return SELF_FILE_ROUTE.test(target.slice(repoUrl.length + 1)) ? '自指文件链接：改用相对路径' : undefined
}

function problemsIn(
  docs: Readonly<Record<string, string>>,
  root: string,
  repoUrl: string | undefined,
): readonly string[] {
  const problems: string[] = []
  for (const [file, text] of Object.entries(docs)) {
    for (const link of linksIn(text)) {
      const reason = selfFileUrlProblem(link.target, repoUrl) ?? targetProblem(file, link.target, root)
      if (reason !== undefined) problems.push(`${file}:${link.line} ${reason} → ${link.target}`)
    }
  }
  return problems
}

/** 本仓从 `package.json` 的 `repository.url` 派生，文档里不手抄。 */
function repoWebUrl(): string | undefined {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { repository?: { url?: string } }
  const url = manifest.repository?.url ?? ''
  return url === ''
    ? undefined
    : url
        .replace(/^git\+/, '')
        .replace(/\.git$/, '')
        .replace(/\/$/, '')
}

function trackedDocs(): Record<string, string> {
  const docs: Record<string, string> = {}
  for (const file of collectFiles(ROOT, /\.md$/, SKIP_DIRS).map(rel).sort()) {
    docs[file] = readFileSync(join(ROOT, file), 'utf8')
  }
  return docs
}

describe('文档链接门', () => {
  it('真仓：相对链接按文件解析得到，且没有自指文件的绝对地址', () => {
    const problems = problemsIn(trackedDocs(), ROOT, repoWebUrl())
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('HTML 只读真实锚点的 href，保留跨行标签的起始行号', () => {
    const doc = [
      '<!--',
      '<a href="./comment.md">注释</a>',
      '-->',
      '<a href=./plain.md>无引号</a>',
      `<a title='see href="./example.md"' href="./real.md">其他属性</a>`,
      '<a',
      "  HREF='../more.md'>换行</a>",
    ].join('\n')
    expect(linksIn(doc)).toEqual([
      { line: 4, target: './plain.md' },
      { line: 5, target: './real.md' },
      { line: 6, target: '../more.md' },
    ])
  })

  it('判据认得出缺失、大小写、目录、仓根与自指（负例）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-doc-links-'))
    try {
      mkdirSync(join(dir, 'docs'))
      const doc = [
        '[ok](../b.md)',
        '[missing](../gone.md)',
        '[case](../B.md)',
        '<tr><td><a href="./html-missing.md">missing</a></td></tr>',
        '[root](/b.md)',
        '[dir](../docs)',
        '[self](https://github.com/o/r/blob/main/b.md)',
        '[service](https://github.com/o/r/actions/workflows/ci.yml)',
        '[external](https://example.com/x.md)',
        '[anchor](#x)',
        '`[code](../gone.md)`',
        '`<a href="./example.md">example</a>`',
        '````md',
        '```html',
        '[fenced](../gone.md)',
        '<a href="./example.md">example</a>',
        '```',
        '````',
      ].join('\n')
      writeFileSync(join(dir, 'docs', 'a.md'), doc)
      writeFileSync(join(dir, 'b.md'), '')
      const problems = problemsIn({ 'docs/a.md': doc }, dir, 'https://github.com/o/r')
      const text = problems.join('\n')
      // Markdown 和 HTML 链接各缺一条，另有大小写、目录、仓根、自指。代码中的示例不报。
      expect(problems).toHaveLength(6)
      expect(text).toContain('html-missing.md')
      expect(text).not.toContain('example.md')
      expect(text).toContain('gone.md')
      expect(text).toContain('B.md')
      expect(text).toContain('指向目录')
      expect(text).toContain('仓根绝对路径')
      expect(text).toContain('自指文件链接')
      expect(text).not.toContain('actions/workflows')
      expect(text).not.toContain('example.com')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

report('check-doc-links')
