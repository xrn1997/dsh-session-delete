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
import { fileURLToPath } from 'node:url'
import { check as it, expect, group as describe, report } from './lib/check.ts'
import { CLIENT_DIRS } from '../tests/support/client-layers.ts'
import { pick } from '../tests/support/fixture.ts'
import { collectFiles } from '../tests/support/corpus.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const rel = (abs: string): string => abs.slice(ROOT.length).split(/[\\/]/).join('/')
const SRC_FILES: readonly string[] = collectFiles(join(ROOT, 'src'), /\.(?:ts|tsx)$/)
  .map(rel)
  .sort()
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

/** 入口的公开面 = 它 re-export 的名字。 */
function exportedNamesOf(text: string): string[] {
  const names: string[] = []
  for (const match of text.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const raw of pick(match, 1).split(',')) {
      const name = raw.trim().replace(/\s+/g, ' ')
      if (name !== '') names.push(name.startsWith('type ') ? name.slice(5) : name)
    }
  }
  return names
}

/** 外部（模块目录之外）从该入口 import 过的名字。 */
function importedNamesFrom(entry: string): Set<string> {
  const names = new Set<string>()
  const dir = `${entry.slice(0, entry.lastIndexOf('/'))}/`
  for (const file of SRC_FILES) {
    if (file.startsWith(dir) || file === entry) continue
    const text = readFileSync(join(ROOT, file), 'utf8')
    for (const match of text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+(['"])(\.{1,2}\/[^'"]+)\2/g)) {
      if (resolveSpecifier(pick(match, 3), file) !== entry) continue
      for (const raw of pick(match, 1).split(',')) {
        const name = raw.trim().replace(/\s+/g, ' ')
        if (name !== '') names.add(name.startsWith('type ') ? name.slice(5) : name)
      }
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
