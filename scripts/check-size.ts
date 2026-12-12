/**
 * 文件规模棘轮：单个源码文件的行数是「拆哪个文件」的触发条件，不是风格判据。
 * 150–400 行是拆文件的建议区间（不是判据）；这里只守 1200 行的硬线，存量超标记档、只减不增。
 * 常驻文档另守 `AGENTS.md` §0 的预算：行数与字符数上限，超限先删重复、再压缩。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check as it, expect, group as describe, report } from './lib/check.ts'
import { collectFiles } from '../tests/support/corpus.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const rel = (abs: string): string => abs.slice(ROOT.length).split(/[\\/]/).join('/')
const SRC_FILES: readonly string[] = collectFiles(join(ROOT, 'src'), /\.(?:ts|tsx)$/)
  .map(rel)
  .sort()

const SIZE_LIMIT = 1200
/** 存量超标文件 → 记档行数。只减不增；拆到线内必须删表项。 */
const SIZE_ALLOWLIST: Readonly<Record<string, number>> = {}

function oversizeProblems(
  files: Readonly<Record<string, number>>,
  allowlist: Readonly<Record<string, number>>,
  limit: number,
): string[] {
  const problems: string[] = []
  for (const [file, lines] of Object.entries(files)) {
    const allowed = allowlist[file]
    if (allowed === undefined && lines > limit) {
      problems.push(`${file}: ${lines} 行 > 上限 ${limit} 行（新文件不许超；确有必要就进白名单并写明为什么）`)
    }
    if (allowed !== undefined && lines > allowed) {
      problems.push(`${file}: ${lines} 行 > 白名单档位 ${allowed} 行（存量只许变小，不许涨）`)
    }
    if (allowed !== undefined && lines <= limit) {
      problems.push(`${file}: ${lines} 行已在 ${limit} 行以内，把白名单这一条删掉`)
    }
  }
  for (const file of Object.keys(allowlist)) {
    if (files[file] === undefined) problems.push(`${file}: 白名单指向的文件不存在，删掉这一条`)
  }
  return problems
}

/** 行数按 `\n` 数：没有尾换行的最后一行也算一行。 */
const lineCountOf = (file: string): number => {
  const text = readFileSync(join(ROOT, file), 'utf8')
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

/** 字符数按 Unicode 码点数：中文算 1 个字符，不按 UTF-8 字节（`wc -c` 会把预算读成三倍）。 */
const charCountOf = (file: string): number => [...readFileSync(join(ROOT, file), 'utf8')].length

interface DocSize {
  readonly lines: number
  readonly chars: number
}

interface DocBudget {
  readonly lines?: number
  readonly chars?: number
}

/** 常驻文档预算（`AGENTS.md` §0）：超限先删重复、再压缩，不靠提额。 */
const DOC_BUDGETS: Readonly<Record<string, DocBudget>> = {
  'ARCHITECTURE.md': { lines: 200 },
  'AGENTS.md': { chars: 8000 },
  'README.md': { lines: 220, chars: 8000 },
  'CHANGELOG.md': { lines: 600, chars: 26000 },
}

function docBudgetProblems(
  docs: Readonly<Record<string, DocSize>>,
  budgets: Readonly<Record<string, DocBudget>>,
): string[] {
  const problems: string[] = []
  for (const [file, budget] of Object.entries(budgets)) {
    const size = docs[file]
    if (size === undefined) {
      problems.push(`${file}: 预算指向的文档不存在`)
      continue
    }
    if (budget.lines !== undefined && size.lines > budget.lines) {
      problems.push(`${file}: ${size.lines} 行 > 预算 ${budget.lines} 行`)
    }
    if (budget.chars !== undefined && size.chars > budget.chars) {
      problems.push(`${file}: ${size.chars} 字符 > 预算 ${budget.chars} 字符`)
    }
  }
  return problems
}

describe('文件规模门 · 常驻文档预算', () => {
  it('真仓：常驻文档在预算内', () => {
    const docs: Record<string, DocSize> = {}
    for (const file of Object.keys(DOC_BUDGETS)) docs[file] = { lines: lineCountOf(file), chars: charCountOf(file) }
    const problems = docBudgetProblems(docs, DOC_BUDGETS)
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('判据认得出超限与缺文件（负例）', () => {
    const problems = docBudgetProblems(
      { 'ARCHITECTURE.md': { lines: 201, chars: 10 }, 'AGENTS.md': { lines: 10, chars: 8001 } },
      { 'ARCHITECTURE.md': { lines: 200 }, 'AGENTS.md': { chars: 8000 }, 'GONE.md': { lines: 1 } },
    ).join('\n')
    expect(problems).toContain('ARCHITECTURE.md: 201 行 > 预算 200 行')
    expect(problems).toContain('AGENTS.md: 8001 字符 > 预算 8000 字符')
    expect(problems).toContain('GONE.md: 预算指向的文档不存在')
    expect(
      docBudgetProblems({ 'ARCHITECTURE.md': { lines: 200, chars: 1 } }, { 'ARCHITECTURE.md': { lines: 200 } }),
    ).toEqual([])
  })
})

describe('文件规模门 · 单个源码文件的行数', () => {
  it('真仓：白名单之外都在上限内，白名单只减不增', () => {
    const files: Record<string, number> = {}
    for (const file of SRC_FILES) files[file] = lineCountOf(file)
    const problems = oversizeProblems(files, SIZE_ALLOWLIST, SIZE_LIMIT)
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('判据认得出四种失效（负例）', () => {
    const problems = oversizeProblems(
      { 'a.ts': 1500, 'b.ts': 1400, 'c.ts': 900, 'd.ts': 10 },
      { 'b.ts': 1300, 'c.ts': 900, 'gone.ts': 1300 },
      1200,
    ).join('\n')
    expect(problems).toContain('a.ts: 1500 行 > 上限 1200 行')
    expect(problems).toContain('b.ts: 1400 行 > 白名单档位 1300 行')
    expect(problems).toContain('c.ts: 900 行已在 1200 行以内')
    expect(problems).toContain('gone.ts: 白名单指向的文件不存在')
    expect(oversizeProblems({ 'a.ts': 1200, 'b.ts': 1300 }, { 'b.ts': 1300 }, 1200)).toEqual([])
  })
})

report('check-size')
