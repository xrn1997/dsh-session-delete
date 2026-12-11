/**
 * 目录结构门（`ARCHITECTURE.md` §2 / §3 的机器版）。
 *
 * 分工（ADR-0103）：
 * - 层间方向 / 两半相交 / 入口单向 / 模块入口 → ESLint `boundaries/dependencies`（`eslint.config.ts`）；
 * - 值依赖环 → `dependency-cruiser`（`dependency-cruiser.config.mjs`，`tsPreCompilationDeps:false`）；
 * - 入口公开面 → `scripts/check-public-face.ts`；文件规模 → `scripts/check-size.ts`。
 * 本文件只留路径形状判据：成员关系、客户端目录登记、相对 import 的扩展名写法。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check as it, expect, group as describe, report } from './lib/check.ts'
import { CLIENT_DIRS, CLIENT_TIERS } from '../tests/support/client-layers.ts'
import { collectFiles } from '../tests/support/corpus.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const rel = (abs: string): string => abs.slice(ROOT.length).split(/[\\/]/).join('/')
const SRC_FILES: readonly string[] = collectFiles(join(ROOT, 'src'), /\.(?:ts|tsx)$/)
  .map(rel)
  .sort()
const SRC_SET = new Set(SRC_FILES)

/** `deps` / `config` / `errors` 是横切的声明面，不是一层；`src/server/index.ts` 是组合根，单独判。 */
const CORE_FILES = new Set(['src/server/config.ts', 'src/server/deps.ts', 'src/server/errors.ts'])

/** 目录形状：`src/shared/*` 是契约；`src/server/{routes,services/<域>,adapters/<域>}` 是三层。 */
function nodeLayerOf(file: string): string | undefined {
  if (CORE_FILES.has(file)) return 'core'
  const parts = file.split('/')
  if (parts[0] !== 'src') return undefined
  if (parts[1] === 'shared') return parts.length === 3 ? 'shared' : undefined
  if (parts[1] !== 'server') return undefined
  if (parts.length === 3 && parts[2] === 'index.ts') return 'index'
  if (parts[2] === 'routes' && parts.length === 4) return 'api'
  if ((parts[2] === 'services' || parts[2] === 'adapters') && parts.length >= 5) return parts[3]
  return undefined
}

describe('依赖方向门 · Node 半的成员关系', () => {
  it('Node 半每个源文件都在登记的层里（新顶层目录不许静默漏判）', () => {
    const unmapped = SRC_FILES.filter((file) => !file.startsWith('src/client/') && nodeLayerOf(file) === undefined)
    expect(unmapped, `这些文件没有层属：\n${unmapped.join('\n')}`).toEqual([])
  })
})

/** 客户端根目录只剩组合根与场景 hub；其余文件必须落在某个子目录里。 */
const CLIENT_COMPOSITION_ROOT = 'src/client/index.tsx'
const CLIENT_SCENE_HUB = 'src/client/scene.ts'
const clientDirOf = (file: string): string | undefined => /^src\/client\/(features\/[^/]+|[^/]+)\//.exec(file)?.[1]
const CLIENT_DIR_NAMES = new Set(SRC_FILES.map(clientDirOf).filter((name): name is string => name !== undefined))

describe('依赖方向门 · 客户端目录登记单源', () => {
  it('每个子目录都在 CLIENT_DIRS 登记了形态', () => {
    const unregistered = [...CLIENT_DIR_NAMES].filter((name) => CLIENT_DIRS[name] === undefined)
    expect(unregistered, '先在这里登记形态，再让目录存在').toEqual([])
  })
  it('模块目录的入口文件真实存在', () => {
    for (const [name, kind] of Object.entries(CLIENT_DIRS)) {
      if (kind !== 'module') continue
      expect(SRC_SET.has(`src/client/${name}/index.ts`), `${name} 缺入口 index.ts`).toBe(true)
    }
  })
  it('客户端根目录只剩组合根与场景 hub', () => {
    const roots = SRC_FILES.filter((file) => file.startsWith('src/client/') && clientDirOf(file) === undefined)
    expect(roots).toEqual([CLIENT_COMPOSITION_ROOT, CLIENT_SCENE_HUB])
  })
  it('层清单的每个键都有真实目录，且与 CLIENT_TIERS 一一对应', () => {
    for (const name of Object.keys(CLIENT_DIRS)) {
      expect(CLIENT_DIR_NAMES.has(name), `${name}/ 在 CLIENT_DIRS 里但盘上没有目录`).toBe(true)
    }
    expect(Object.keys(CLIENT_TIERS).sort()).toEqual(Object.keys(CLIENT_DIRS).sort())
  })
})

/** 相对 import 不写 `.ts` / `.tsx`：声明文件会原样带出这个后缀，而包只发 `.d.ts`。 */
const tsExtensionViolation = (specifier: string): string | undefined =>
  /\.tsx?$/.test(specifier) ? `${specifier}：相对 import 不写 .ts/.tsx 扩展名` : undefined

describe('依赖方向门 · 相对 import 的写法', () => {
  it('源码里的相对 import 不带 .ts / .tsx 后缀', () => {
    const problems: string[] = []
    for (const file of SRC_FILES) {
      const text = readFileSync(join(ROOT, file), 'utf8')
      for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.[^'"]+)['"]/g)) {
        const violation = tsExtensionViolation(match[1] ?? '')
        if (violation !== undefined) problems.push(`${file} → ${violation}`)
      }
    }
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('正控：.ts/.tsx 算缺陷，.js 放行', () => {
    expect(tsExtensionViolation('./b.ts')).toContain('不写 .ts/.tsx')
    expect(tsExtensionViolation('./b.tsx')).toContain('不写 .ts/.tsx')
    expect(tsExtensionViolation('./b.js')).toBeUndefined()
  })
})

report('check-layers')
