/**
 * 模块入口的公开面门：入口 re-export 的每个名字都必须真有模块之外的消费者。
 * 没人用的公开面会把接口撑大；这条判据是纯路径/文本扫描，不需要 TS AST。
 *
 * 范围只到客户端 `features/<name>/index.ts`（`CLIENT_DIRS` 里登记为 module 的目录）。
 * server / shared 的 barrel（`wire.ts`、`host-port.ts`、`batch.ts` 等）是对外契约面，
 * 其导出面由类型使用方与 `check-package.ts` 兜底；不在这里要求“src 内必须有人 import”。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { check as it, expect, group as describe, report } from './lib/check.ts'
import { CLIENT_DIRS } from '../tests/support/client-layers.ts'
import { pick } from '../tests/support/fixture.ts'
import { ROOT, rel, sourceFiles } from './lib/repo.ts'

const SRC_FILES = sourceFiles()
const SRC_SET = new Set(SRC_FILES)

/** 相对说明符 → 仓内落点；解析不到时回 `null`（调用方当缺陷报，不静默放过）。 */
function resolveSpecifier(spec: string, importer: string): string | null {
  if (!spec.startsWith('.') || spec.endsWith('.css')) return null
  const base = join(dirname(join(ROOT, importer)), spec)
  const stem = spec.endsWith('.js') ? base.slice(0, -3) : base
  const candidates = spec.endsWith('.js')
    ? [`${stem}.ts`, `${stem}.tsx`, join(stem, 'index.ts'), join(stem, 'index.tsx')]
    : [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]
  const hit = candidates.find((candidate) => existsSync(candidate))
  return hit === undefined ? null : rel(hit)
}

/** `{ A, type B }` → `['A', 'B']`：re-export 与 import 两边同一口径。 */
function namesOf(raw: string): string[] {
  return raw
    .split(',')
    .map((name) => name.trim().replace(/\s+/g, ' '))
    .filter((name) => name !== '')
    .map((name) => (name.startsWith('type ') ? name.slice(5) : name))
}

/** 入口的公开面 = 它 re-export 的名字。 */
function exportedNamesOf(text: string): string[] {
  const names: string[] = []
  for (const match of text.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) names.push(...namesOf(pick(match, 1)))
  return names
}

interface SourceImport {
  readonly names: readonly string[]
  /** 解析后的仓内落点；解析不到（非相对 / CSS）不入图。 */
  readonly target: string
}

/** 每个源码文件只读一次、解析一次；七个模块入口共用这张 import 图（否则每入口重扫全仓）。 */
const IMPORTS_BY_FILE: ReadonlyMap<string, readonly SourceImport[]> = new Map(
  SRC_FILES.map((file) => {
    const text = readFileSync(join(ROOT, file), 'utf8')
    const imports: SourceImport[] = []
    for (const match of text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+(['"])(\.{1,2}\/[^'"]+)\2/g)) {
      const target = resolveSpecifier(pick(match, 3), file)
      if (target !== null) imports.push({ names: namesOf(pick(match, 1)), target })
    }
    return [file, imports] as const
  }),
)

/** 外部（模块目录之外）从该入口 import 过的名字。 */
function importedNamesFrom(entry: string): Set<string> {
  const names = new Set<string>()
  const dir = `${entry.slice(0, entry.lastIndexOf('/'))}/`
  for (const [file, imports] of IMPORTS_BY_FILE) {
    if (file.startsWith(dir) || file === entry) continue
    for (const item of imports) {
      if (item.target !== entry) continue
      for (const name of item.names) names.add(name)
    }
  }
  return names
}

/** 纯判据：入口导出了、外部却一次没 import 的名字。 */
function unusedExports(exported: readonly string[], used: ReadonlySet<string>): string[] {
  return exported.filter((name) => !used.has(name))
}

describe('模块入口没有没人用的公开面', () => {
  it('每个模块入口的每个名字都被模块之外的代码 import 过', () => {
    const problems: string[] = []
    for (const [name, kind] of Object.entries(CLIENT_DIRS)) {
      if (kind !== 'module') continue
      const entry = `src/client/${name}/index.ts`
      if (!SRC_SET.has(entry)) continue // 入口缺失由 check-layers 报，这里不重复。
      const unused = unusedExports(exportedNamesOf(readFileSync(join(ROOT, entry), 'utf8')), importedNamesFrom(entry))
      problems.push(...unused.map((symbol) => `${entry} 的 ${symbol}：外部没有任何 import，删掉或补上消费者`))
    }
    expect(problems, `死公开面：\n${problems.join('\n')}`).toEqual([])
  })

  it('判据认得出「导出了没人用」（正控）', () => {
    expect(unusedExports(['Used', 'Dead'], new Set(['Used']))).toEqual(['Dead'])
    expect(unusedExports(['A', 'B'], new Set(['A', 'B']))).toEqual([])
  })
})

report('check-public-face')
