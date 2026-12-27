#!/usr/bin/env node
/**
 * 打包门：`pnpm pack:dry` 的执行体；`--tarball <path>` 时校验发版 tarball（release.yml 调这一支）。
 *
 * 判据只有一份：期望树从 `package.json` 的 `files` 展开（目录整棵、glob 按段），再叠上挂载面
 * （`main` / `types` / `icon` / `exports` / patch）点名的路径；与包内实际文件**双向对账**——少一件红，
 * 多一件也红。默认支另查 `lib/` 构建树覆盖、产物语法、Node 半模块面与两个入口的消费端类型。
 *
 * 为什么不是一行 `npm pack --dry-run`：它只证明"能产出 tarball"，不证明包里的树与 `files` 对得上，
 * 也不证明产物能加载。漏一件的后果是用户装到断入口的包（客户端条目激活失败会拖死宿主进程）。
 *
 * 换行判据在 `scripts/eol-check.ts`：包里的文本与两支 bundle 不许带 CR。它守的是「同一 tag 两条
 * 发布渠道应当可复现到字节」——检出形态不在提交面上，只能从包门口头查。
 */
import { execFileSync, execSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { checkEndings } from './eol-check.ts'
import { globToRegExp } from './lib/glob.ts'
import { isNativeConfig } from './lib/native-config.ts'

/** 本脚本读到的 `package.json` 面：`files` 与四条挂载面。 */
interface PackageFacts {
  name: string
  peerDependencies: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
  files?: string[]
  main?: string
  types?: string
  icon?: string
  exports?: unknown
  dsh?: { bundle?: { patch?: string } }
}

/** `npm pack --json` 单条清单元数据。 */
interface PackResult {
  files?: { path: string }[]
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const posix = (path: string): string => path.replaceAll('\\', '/')
/** 打包输入里永远不该被期望树展开的目录。 */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist'])

function fail(messages: readonly string[]): never {
  for (const message of messages) console.error(message)
  console.error(`\n打包门失败：${messages.length} 处不一致`)
  process.exit(1)
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIP_DIRS.has(entry.name)) return []
    const path = join(dir, entry.name)
    return entry.isDirectory() ? walk(path) : [posix(relative(ROOT, path))]
  })
}

/** 期望的包内树：`files` 是唯一清单，挂载面按出口路径再叠一道。 */
function expectedFiles(pkg: PackageFacts): Set<string> {
  const expected = new Set(['package.json'])
  for (const raw of pkg.files ?? []) {
    const entry = raw.replace(/^\.\//, '')
    const segments = entry.split('/')
    const firstGlob = segments.findIndex((segment) => /[*?]/.test(segment))
    if (firstGlob === -1) {
      if (!existsSync(join(ROOT, entry))) {
        fail([`files 点名的路径不存在：${entry}`])
      }
      if (statSync(join(ROOT, entry)).isDirectory()) for (const file of walk(join(ROOT, entry))) expected.add(file)
      else expected.add(entry)
      continue
    }
    const base = segments.slice(0, firstGlob).join('/') || '.'
    if (!existsSync(join(ROOT, base))) continue
    const pattern = globToRegExp(entry)
    for (const file of walk(join(ROOT, base))) if (pattern.test(file)) expected.add(file)
  }
  const surface: string[] = []
  const collect = (value: unknown): void => {
    if (typeof value === 'string') {
      if (!value.includes('*')) surface.push(value.replace(/^\.\//, ''))
    } else if (value !== null && typeof value === 'object') {
      for (const item of Object.values(value)) collect(item)
    }
  }
  for (const value of [pkg.main, pkg.types, pkg.icon, pkg.exports, pkg.dsh?.bundle?.patch]) collect(value)
  for (const path of surface) expected.add(path)
  return expected
}

/** 双向对账 + sourcemap 兜底。 */
function compare(expected: ReadonlySet<string>, actual: ReadonlySet<string>): void {
  const missing = [...expected].filter((path) => !actual.has(path)).sort()
  const undeclared = [...actual].filter((path) => !expected.has(path)).sort()
  const notices: string[] = []
  for (const path of missing) notices.push(`包里缺：${path}（files 或构建产物没覆盖到）`)
  for (const path of undeclared) notices.push(`包里多：${path}（契约没有点名，不该进用户机器）`)
  for (const path of actual) if (path.endsWith('.map')) notices.push(`包里混进 sourcemap：${path}`)
  if (notices.length > 0) fail(notices)
}

/** npm ≤ 11 的 `--json` 回数组；npm 12 起回「包名 → 清单」的对象。两种形状都认，门不跟着 npm 版本红。 */
function pickPackResult(parsed: unknown): PackResult {
  if (Array.isArray(parsed)) return (parsed[0] as PackResult | undefined) ?? {}
  if (parsed !== null && typeof parsed === 'object') {
    const first = Object.values(parsed)[0]
    if (first !== null && typeof first === 'object') return first as PackResult
  }
  return {}
}

function npmPackJson(): unknown {
  try {
    return JSON.parse(execSync('npm pack --dry-run --ignore-scripts --json --silent', { cwd: ROOT, encoding: 'utf8' }))
  } catch (error) {
    fail([`npm pack --dry-run 失败：${error instanceof Error ? error.message : String(error)}`])
  }
}

/** 从仓外按包名消费两个出口。只给已声明的必需 peer，避免本仓的开发依赖和 skipLibCheck 掩盖声明泄漏。 */
function declarationProblems(pkg: PackageFacts): string[] {
  const project = mkdtempSync(join(tmpdir(), 'dsh-session-delete-consumer-'))
  try {
    const installed = join(project, 'node_modules', pkg.name)
    mkdirSync(installed, { recursive: true })
    copyFileSync(join(ROOT, 'package.json'), join(installed, 'package.json'))
    cpSync(join(ROOT, 'lib/types'), join(installed, 'lib/types'), { recursive: true })
    const consumer = join(project, 'consumer.mts')
    writeFileSync(
      consumer,
      [
        `import { Config, apply } from '${pkg.name}'`,
        `import { apply as applyClient } from '${pkg.name}/client'`,
        'export const plugin = { Config, apply, applyClient }',
      ].join('\n'),
    )
    const options: ts.CompilerOptions = {
      noEmit: true,
      strict: true,
      skipLibCheck: false,
      types: [],
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
    }
    const paths: Record<string, string[]> = {}
    for (const peer of Object.keys(pkg.peerDependencies)) {
      if (pkg.peerDependenciesMeta?.[peer]?.optional === true) continue
      const resolved = ts.resolveModuleName(peer, join(ROOT, 'consumer.mts'), options, ts.sys).resolvedModule
      if (resolved !== undefined) paths[peer] = [resolved.resolvedFileName]
    }
    const program = ts.createProgram([consumer], { ...options, paths })
    return ts.getPreEmitDiagnostics(program).map((issue) =>
      ts.formatDiagnostic(issue, {
        getCanonicalFileName: (path) => path,
        getCurrentDirectory: () => project,
        getNewLine: () => '\n',
      }),
    )
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
}

/** 产物冒烟的前半：`import lib/index.js`，加载失败即红。 */
async function loadPluginModule(path: string): Promise<Record<string, unknown>> {
  try {
    return (await import(pathToFileURL(path).href)) as Record<string, unknown>
  } catch (error) {
    fail([`${posix(relative(ROOT, path))} 加载失败：${error instanceof Error ? error.message : String(error)}`])
  }
}

/**
 * tarball 里的文件行（`tar -tzf`）。读不出来走本门统一的失败口径——发版工作流只调这一支，
 * 让它吐一坨 `execFileSync` 的调用栈，现场看不出是"包没产出来"还是"tar 不认这个路径"。
 */
function tarballEntries(tarball: string): string[] {
  try {
    // `tar` 在 Windows 上按 CRLF 出行，Linux runner 是 LF；包内路径两者都不带 `\r`。
    return execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' }).split(/\r?\n/)
  } catch (error) {
    fail([
      `读不出 tarball 清单：${tarball}（tar -tzf 失败：${error instanceof Error ? error.message : String(error)}）`,
    ])
  }
}

const [mode, argument] = process.argv.slice(2)
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as PackageFacts
const expected = expectedFiles(pkg)

if (mode === '--tarball') {
  if (argument === undefined) fail(['--tarball 需要一个 tarball 路径'])
  const actual = new Set(
    tarballEntries(argument)
      .filter((line) => line.startsWith('package/') && !line.endsWith('/'))
      .map((line) => line.slice('package/'.length)),
  )
  compare(expected, actual)
  console.log(`打包门通过（tarball）：${actual.size} 个文件与 files 双向一致。`)
} else {
  // 构建目录单独再查一遍：`npm pack` 只装 `files` 里匹配到的文件，「构建多出一个产物而 files 忘了加」
  // 会在包对账里两边都消失、照样绿。判据只能从盘上取。
  const buildRoot = join(ROOT, 'lib')
  if (existsSync(buildRoot)) {
    const unlisted = walk(buildRoot).filter((file) => !expected.has(file))
    if (unlisted.length > 0) {
      fail(unlisted.map((file) => `构建产物不在 files 里：${file}（构建多出文件就要同步 package.json 的 files）`))
    }
  }

  const result = pickPackResult(npmPackJson())
  const actual = new Set((result.files ?? []).map((file) => posix(file.path)))
  compare(expected, actual)
  const declarations = declarationProblems(pkg)
  if (declarations.length > 0) fail(declarations)

  // 换行判据只走默认支：发版工作流是 gates（含这一格）→ pack → `--tarball`，同一份检出已经查过，
  // tarball 支再解一遍包不增加判据，只多烧一次 CI。
  const endings = checkEndings(
    (path) => {
      try {
        return readFileSync(join(ROOT, path), 'latin1')
      } catch {
        return undefined
      }
    },
    [...actual],
  )
  if (endings.length > 0) fail(endings)

  for (const path of ['lib/index.js', 'lib/client.js']) {
    try {
      execFileSync('node', ['--check', join(ROOT, path)], { stdio: 'pipe' })
    } catch (error) {
      fail([`${path} 不能通过语法检查：${error instanceof Error ? error.message : String(error)}`])
    }
  }
  const plugin = await loadPluginModule(join(ROOT, 'lib/index.js'))
  // 产物必须把宿主自带的 schemastery 留成外部 import：一旦被 inline 进 lib/index.js，用户机器上
  // 就会用插件自带的那份（与该代宿主不同源）——宿主投影与激活校验都可能认错 schema 身份（ADR-0110）。
  const nodeBundle = readFileSync(join(ROOT, 'lib/index.js'), 'utf8')
  if (!/from\s+["']@deepseek-ai\/schemastery["']/.test(nodeBundle)) {
    fail(['lib/index.js 把 @deepseek-ai/schemastery 内联了：宿主运行时库必须留外部 import（ADR-0110）'])
  }
  const name = plugin['name']
  const inject = plugin['inject']
  const config = plugin['Config']
  const moduleFace: readonly (readonly [string, boolean])[] = [
    ['name', typeof name === 'string' && name.length > 0],
    ['apply', typeof plugin['apply'] === 'function'],
    ['inject', Array.isArray(inject)],
    // 产物面要与包形门用同一把尺：native 标记在构建后仍成立，宿主才肯投影字段（ADR-0110）。
    ['Config', isNativeConfig(config)],
  ]
  const broken = moduleFace.filter(([, ok]) => !ok).map(([key]) => `lib/index.js 没有导出可用的 ${key}`)
  if (broken.length > 0) fail(broken)

  console.log(`打包门通过：${actual.size} 个文件与 files 双向一致；两个入口的声明和 Node 模块面可用。`)
}
