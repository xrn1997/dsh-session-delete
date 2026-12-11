/**
 * 值依赖环门（`dependency-cruiser` 的 `no-circular`）：真仓扫描 + 正负控夹具。
 *
 * 规则住 `dependency-cruiser.config.mjs`（`tsPreCompilationDeps: false` 排除 type-only 边）。
 * 正负控用仓内 `.task-scratch/` 的临时夹具（gitignored）：值环必须红，type-only 环必须放行——
 * 这样规则哪天被放宽、或 `tsPreCompilationDeps` 被改回 true，门会自己先红。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cruise } from 'dependency-cruiser'
import { createJiti } from 'jiti'
import { check as it, expect, group as describe, report } from './lib/check.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRATCH = join(ROOT, '.task-scratch')
const config = (await createJiti(import.meta.url).import<{ forbidden: unknown[] }>(
  '../dependency-cruiser.config.mjs',
)) as { forbidden: unknown[] }

const CRUISE_OPTIONS = {
  validate: true,
  ruleSet: { forbidden: config.forbidden },
  tsPreCompilationDeps: false,
  tsConfig: { fileName: 'tsconfig.json' },
  exclude: { path: '^(lib|node_modules|tests|scripts|e2e)/' },
  doNotFollow: { path: 'node_modules' },
} as const

async function violationsIn(dir: string): Promise<number> {
  const result = await cruise([dir], CRUISE_OPTIONS as never)
  if (typeof result.output === 'string') throw new Error(`dependency-cruiser 输出不是结构化结果：${result.output}`)
  return result.output.summary.violations.length
}

async function fixture(bText: string): Promise<number> {
  await mkdir(SCRATCH, { recursive: true })
  const dir = await mkdtemp(join(SCRATCH, 'cycle-probe-'))
  try {
    await writeFile(join(dir, 'a.ts'), "import { b } from './b.js'\nexport const a = b + 1\n")
    await writeFile(join(dir, 'b.ts'), bText)
    return await violationsIn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('值依赖环门', () => {
  it('真仓：`src/` 没有值 import 环（scene hub ↔ state 是登记 seam）', async () => {
    const violations = await violationsIn('src')
    expect(violations, `值环 ${violations} 处`).toBe(0)
  })

  it('正控：两文件互相 value import ⇒ 报一处环', async () => {
    expect(await fixture("import { a } from './a.js'\nexport const b = a + 1\n")).toBe(1)
  })

  it('负控：只互相 type import ⇒ 擦除后不算环', async () => {
    expect(await fixture("import type { A } from './a.js'\nexport type B = A\nexport const b = 1\n")).toBe(0)
  })
})

report('check-cycles')
