/**
 * 依赖方向门（`docs/architecture.md` §2 / §3 / §5 的机器版）：层间方向、值依赖图无环、客户端分层与子目录边界、入口公开面。
 *
 * **为什么是测试而不是 ESLint 规则**：判据要解析**相对路径的落点**——同一句 `../copy.js` 从
 * `src/client/settings/` 出发和从客户端根出发落到不同的文件，按目录定层只能在落点上判；
 * ESLint 核心的 `no-restricted-imports` 只匹配说明符字符串，装不上这条判据。本仓其它的结构门
 * （`tests/skeleton.test.ts`、`tests/docs-liveness.test.ts`）也都是测试，走法一致。
 *
 * 四条判据各防一种失效：
 * 1. **层间方向**：`verbs` 里 import 到 `api`、`ports` 里 import 到 `trash`，都是调用方倒挂——编译过、
 *    单测过，只有依赖图坏了；坏了之后改一层的语义要连带改上层。下表按 `src/` 顶层目录登记，比
 *    `docs/architecture.md` §2 的图多列 `shared/` 契约、`remote/` 与横切的 `config` / `deps` / `errors`。
 * 2. **值依赖图无环**：`import type` 会被擦除，不算边；剩下的值边成环就是运行期初始化顺序问题
 *    （模块求值到一半被反过来引用，症状是 `undefined`）。唯一登记的 hub 是 `src/client/scene.ts`：
 *    八个现场模块与它互相 import 是场景 seam 的形态（ADR-0067），不是事故。
 * 3. **客户端分层与子目录边界**：值 import 只许向下、同层不横连；模块外部只许 import 它的 `index.ts`，
 *    库逐个文件可用。目录名 / 形态 / 层序住在 `tests/support/client-layers.ts`，与 `docs/architecture.md` §3 的目录表对账。
 * 4. **入口公开面**：模块入口导出的名字必须真有模块之外的消费者；没人用的公开面就是「顺手导出的仓库」，
 *    它会把接口一点点撑大，而没人会因此受益。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { CLIENT_DIRS, CLIENT_TIERS } from './support/client-layers.js'
import { pick } from './support/fixture.js'
import { collectFiles } from './support/corpus.js'

/** `tests/` 的上一级就是仓根；`fileURLToPath` 自带尾分隔符，`rel` 切片才对得齐。 */
const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 判据一律用仓内 POSIX 写法（Windows 那条腿的 `sep` 在这里换成 `/`），与文档门同一口径。 */
function rel(abs: string): string {
  return abs.slice(ROOT.length).split(sep).join('/')
}

const SRC_FILES: readonly string[] = collectFiles(join(ROOT, 'src'), /\.(?:ts|tsx)$/).map(rel).sort()

const SRC_SET = new Set(SRC_FILES)

interface Edge {
  readonly from: string
  readonly to: string
  /** `import type` / 全 type 具名导入 / `export type from`：擦除后不留边。 */
  readonly typeOnly: boolean
}

/** 相对说明符 → 仓内落点。解析不到时返回 `null`，由调用方当缺陷报（不静默放过）。 */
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

/** `import type {…}` 与「具名导入全是 type」都算擦除；默认导入、副作用导入、混入一个值都算值边。 */
function isTypeOnlyImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause
  if (clause === undefined) return false
  // TS 5.9 起 `ImportClause.isTypeOnly` 改叫 `phaseModifier`（`type` 关键字是那一档）；`defer` 仍是值边。
  const phase = clause.phaseModifier
  if (phase === ts.SyntaxKind.TypeKeyword) return true
  if (phase !== undefined) return false
  if (clause.name !== undefined) return false
  const bindings = clause.namedBindings
  if (bindings === undefined || !ts.isNamedImports(bindings)) return false
  return bindings.elements.length > 0 && bindings.elements.every((element) => element.isTypeOnly)
}

/** `export type {…} from` 与「具名导出全是 type」都算擦除；`export *` 或混入一个值算值边。 */
function isTypeOnlyExport(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true
  const clause = node.exportClause
  if (clause === undefined || !ts.isNamedExports(clause)) return false
  return clause.elements.length > 0 && clause.elements.every((element) => element.isTypeOnly)
}

/**
 * `src/` 的相对 import 不写 `.ts` / `.tsx` 扩展名。该路径会被声明文件**原样**带出（`tsconfig.json`
 * 为脚本开的 `allowImportingTsExtensions` 让 tsc 不拦），而包只发 `lib/types` 下的 `.d.ts`。
 * 正控直接喂合成输入，不必造文件。
 */
function specifierViolation(file: string, specifier: string): string | undefined {
  return /\.tsx?$/.test(specifier)
    ? `${file} → ${specifier}：相对 import 不写 .ts/.tsx 扩展名（交回去掉扩展名的写法）`
    : undefined
}

function edgesOf(file: string): { readonly edges: readonly Edge[]; readonly broken: readonly string[] } {
  const text = readFileSync(join(ROOT, file), 'utf8')
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const edges: Edge[] = []
  const broken: string[] = []

  const add = (specifier: string, typeOnly: boolean): void => {
    // 仓外依赖（react / node:fs / 宿主窄镜像）不归本门：纯度门与 tests/skeleton.test.ts 各管一条。
    if (!specifier.startsWith('.') || specifier.endsWith('.css')) return
    const violation = specifierViolation(file, specifier)
    if (violation !== undefined) {
      broken.push(violation)
      return
    }
    const target = resolveSpecifier(specifier, file)
    if (target === null) broken.push(`${file} → ${specifier}：相对 import 落不到仓内文件`)
    else if (SRC_SET.has(target)) edges.push({ from: file, to: target, typeOnly })
  }

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      add(node.moduleSpecifier.text, isTypeOnlyImport(node))
    } else if (
      ts.isExportDeclaration(node)
      && node.moduleSpecifier !== undefined
      && ts.isStringLiteral(node.moduleSpecifier)
    ) {
      add(node.moduleSpecifier.text, isTypeOnlyExport(node))
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments
      if (argument !== undefined && ts.isStringLiteral(argument)) add(argument.text, false)
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(source, visit)
  return { edges, broken }
}

const ANALYSES = SRC_FILES.map((file) => ({ file, ...edgesOf(file) }))
const EDGES: readonly Edge[] = ANALYSES.flatMap((analysis) => analysis.edges)
const UNRESOLVED: readonly string[] = ANALYSES.flatMap((analysis) => analysis.broken)

/* ------------------------------------------------------------------ *
 * 判据 1：Node 半的层间方向
 * ------------------------------------------------------------------ */

/** `deps` / `config` / `errors` 是横切的声明面，不是一层；`src/index.ts` 是组合根，单独判。 */
const CORE_FILES = new Set(['src/config.ts', 'src/deps.ts', 'src/errors.ts'])

/**
 * 每一层允许 import 的层。**空集不是笔误**：`domain/` 是零依赖部件（闭包、bare 归一、有界并发调度），
 * 它一旦开始 import 谁，就说明那条语义该搬去别的层。
 */
const NODE_LAYERS: Record<string, readonly string[]> = {
  shared: ['shared'],
  domain: [],
  remote: ['shared'],
  ports: ['ports', 'domain', 'shared'],
  log: ['log', 'ports'],
  trash: ['trash', 'log', 'ports', 'domain', 'shared', 'core'],
  verbs: ['verbs', 'trash', 'log', 'ports', 'domain', 'shared', 'remote', 'core'],
  api: ['api', 'verbs', 'trash', 'ports', 'shared', 'remote', 'core'],
  core: ['core', 'ports', 'shared', 'trash'],
}

function nodeLayerOf(file: string): string | undefined {
  if (CORE_FILES.has(file)) return 'core'
  const parts = file.split('/')
  if (parts.length === 2) return file === 'src/index.ts' ? 'index' : undefined
  const top = parts[1]
  if (top === undefined || NODE_LAYERS[top] === undefined) return undefined
  return top
}

/** 一句可读的违例；合规时 `undefined`。正控直接喂合成输入，不必造文件。 */
function nodeLayerViolation(from: string, to: string): string | undefined {
  const fromLayer = nodeLayerOf(from)
  const toLayer = nodeLayerOf(to)
  if (fromLayer === undefined || toLayer === undefined) return undefined
  if (from === 'src/index.ts') return undefined
  if (to === 'src/index.ts') return `${from} → ${to}：组合根被仓内代码 import（只许单向装配）`
  const allowed = NODE_LAYERS[fromLayer]
  if (allowed === undefined || allowed.includes(toLayer)) return undefined
  return `${from} → ${to}：${fromLayer} 不许 import ${toLayer}（docs/architecture.md §2 的依赖方向）`
}

describe('依赖方向门 · Node 半的层间方向', () => {
  it('每一条跨层 import 都在登记的层间方向上（`docs/architecture.md` §2 的扩展版）', () => {
    const problems = EDGES
      .map((edge) => nodeLayerViolation(edge.from, edge.to))
      .filter((problem): problem is string => problem !== undefined)
    expect(problems, `倒挂：\n${problems.join('\n')}`).toEqual([])
  })

  it('Node 半每个源文件都在登记的层里（新顶层目录不许静默漏判）', () => {
    const unmapped = SRC_FILES.filter((file) => !file.startsWith('src/client/') && nodeLayerOf(file) === undefined)
    expect(unmapped, `这些文件没有层属：\n${unmapped.join('\n')}`).toEqual([])
  })

  it('Node 半不 import 浏览器半（两半只在 src/shared/ 的契约上相交）', () => {
    const problems = EDGES
      .filter((edge) => !edge.from.startsWith('src/client/') && edge.to.startsWith('src/client/'))
      .map((edge) => `${edge.from} → ${edge.to}：Node 半不许 import 浏览器半`)
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('正控：倒挂与合规矩各认得出', () => {
    expect(nodeLayerViolation('src/api/dispatch.ts', 'src/ports/fs-port.ts')).toBeUndefined()
    expect(nodeLayerViolation('src/api/dispatch.ts', 'src/verbs/batch.ts')).toBeUndefined()
    expect(nodeLayerViolation('src/verbs/batch.ts', 'src/api/dispatch.ts')).toContain('verbs 不许 import api')
    expect(nodeLayerViolation('src/ports/fs-port.ts', 'src/trash/entry.ts')).toContain('ports 不许 import trash')
    expect(nodeLayerViolation('src/domain/closure.ts', 'src/shared/wire.ts')).toContain('domain 不许 import shared')
    expect(nodeLayerViolation('src/verbs/batch.ts', 'src/index.ts')).toContain('组合根被仓内代码 import')
  })
})

/* ------------------------------------------------------------------ *
 * 判据 2：值依赖图无环（scene hub 除外）
 * ------------------------------------------------------------------ */

/** 场景 seam 是唯一登记的环：八份现场与 hub 互相 import（ADR-0067）；别的层读 hub 不算这条环。 */
const CLIENT_SCENE_HUB = 'src/client/scene.ts'
const CLIENT_STATE_DIR = 'src/client/state/'

/** 只有 hub ↔ `state/` 八份现场这一族边免环；hub 与别的层之间成环仍是事故。 */
function isSceneHubEdge(edge: Edge): boolean {
  return (edge.from === CLIENT_SCENE_HUB && edge.to.startsWith(CLIENT_STATE_DIR))
    || (edge.to === CLIENT_SCENE_HUB && edge.from.startsWith(CLIENT_STATE_DIR))
}

function cyclesOf(edges: readonly Edge[]): string[][] {
  const adjacency = new Map<string, string[]>()
  for (const edge of edges) {
    if (edge.typeOnly || isSceneHubEdge(edge)) continue
    const list = adjacency.get(edge.from)
    if (list === undefined) adjacency.set(edge.from, [edge.to])
    else list.push(edge.to)
  }
  const color = new Map<string, 'visiting' | 'done'>()
  const stack: string[] = []
  const cycles: string[][] = []
  const walk = (node: string): void => {
    color.set(node, 'visiting')
    stack.push(node)
    for (const next of adjacency.get(node) ?? []) {
      const state = color.get(next)
      if (state === undefined) walk(next)
      else if (state === 'visiting') {
        const start = stack.indexOf(next)
        if (start !== -1) cycles.push([...stack.slice(start), next])
      }
    }
    stack.pop()
    color.set(node, 'done')
  }
  for (const node of [...adjacency.keys()]) if (!color.has(node)) walk(node)
  return cycles
}

describe('依赖方向门 · 值依赖图无环', () => {
  it('相对 import 全部落得到仓内文件、也不写 .ts 扩展名（写错路径不许靠下一道门兜）', () => {
    expect([...UNRESOLVED]).toEqual([])
  })

  it('正控：`.ts` / `.tsx` 说明符算缺陷，`.js` 与仓外依赖放行', () => {
    // 合成输入用 `fixture/` 前缀：文档门会把 `src/…` 这类点名当成真路径去查，夹具不冒充仓内文件。
    expect(specifierViolation('fixture/a.ts', './b.ts')).toContain('不写 .ts/.tsx 扩展名')
    expect(specifierViolation('fixture/a.tsx', './ui/button.tsx')).toContain('不写 .ts/.tsx 扩展名')
    expect(specifierViolation('fixture/a.ts', './b.js')).toBeUndefined()
    expect(specifierViolation('fixture/a.ts', '../client/scene.js')).toBeUndefined()
  })

  it('值 import 的环只在 scene hub 上出现', () => {
    const cycles = cyclesOf(EDGES).map((cycle) => cycle.join(' → '))
    expect(cycles, `值环：\n${cycles.join('\n')}`).toEqual([])
  })

  it('正控：`export { type X } from` 也按 type 边（只认 `isTypeOnly` 会记成值边）', () => {
    const parse = (text: string): ts.SourceFile => ts.createSourceFile('fixture.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const onlyType = parse("export { type A } from './a.js'").statements[0]
    expect(onlyType !== undefined && ts.isExportDeclaration(onlyType) && isTypeOnlyExport(onlyType)).toBe(true)
    const mixed = parse("export { type A, B } from './a.js'").statements[0]
    expect(mixed !== undefined && ts.isExportDeclaration(mixed) && isTypeOnlyExport(mixed)).toBe(false)
    const star = parse("export * from './a.js'").statements[0]
    expect(star !== undefined && ts.isExportDeclaration(star) && isTypeOnlyExport(star)).toBe(false)
  })

  it('正控：值环与「只剩 type 边」分得清', () => {
    const valueCycle: Edge[] = [
      { from: 'src/shared/wire.ts', to: 'src/shared/apply-values.ts', typeOnly: false },
      { from: 'src/shared/apply-values.ts', to: 'src/shared/wire.ts', typeOnly: false },
    ]
    expect(cyclesOf(valueCycle)).toHaveLength(1)
    const typeCycle: Edge[] = [
      { from: 'src/shared/apply-values.ts', to: 'src/shared/wire.ts', typeOnly: true },
      { from: 'src/shared/wire.ts', to: 'src/shared/apply-values.ts', typeOnly: false },
    ]
    expect(cyclesOf(typeCycle)).toEqual([])
    const hubCycle: Edge[] = [
      { from: CLIENT_SCENE_HUB, to: 'src/client/state/trash-store.ts', typeOnly: false },
      { from: 'src/client/state/trash-store.ts', to: CLIENT_SCENE_HUB, typeOnly: false },
    ]
    expect(cyclesOf(hubCycle)).toEqual([])
    // hub 与 state/ 之外成环不在豁免里：同一个形状换成 core/ 就必须红。
    const nonHubCycle: Edge[] = [
      { from: CLIENT_SCENE_HUB, to: 'src/client/core/value-store.ts', typeOnly: false },
      { from: 'src/client/core/value-store.ts', to: CLIENT_SCENE_HUB, typeOnly: false },
    ]
    expect(cyclesOf(nonHubCycle)).toHaveLength(1)
  })
})

/* ------------------------------------------------------------------ *
 * 判据 3：客户端的分层与子目录边界
 * ------------------------------------------------------------------ */

/**
 * 子目录两种形态：
 * - `module`：一个入口（`index.ts`），外部只许 import 入口；目录内部随便互相 import。
 * - `library`：宽接口、逐个文件可用（抄来的控件、基础层、跨槽位现场都是这样被按需取的）。
 *
 * 两种形态都要服从**层序**：值 import 只许向下（`docs/architecture.md` §3 讲为什么）。
 */
/** 组合根与场景 hub 住在子目录之外，层序判据对它们单独判（见 `clientRootViolation`）。 */
const CLIENT_COMPOSITION_ROOT = 'src/client/index.tsx'

/** 浏览器半唯一允许的仓内跨半 import：只碰契约（`src/shared`），不碰 Node 半。 */
const CLIENT_CONTRACT_DIR = 'src/shared/'

function clientDirOf(file: string): string | undefined {
  const match = /^src\/client\/([^/]+)\//.exec(file)
  return match === null ? undefined : match[1]
}

const CLIENT_DIR_NAMES = new Set(
  SRC_FILES.map(clientDirOf).filter((name): name is string => name !== undefined),
)

/**
 * 根文件的两条判据：组合根只许装配模块入口 / 库文件与契约，**不许直达模块内部**；
 * 场景 hub 只许连 `state/` 的八份现场（ADR-0067）。别的层读 hub 走它的公开访问器，不是把它当上一层。
 */
function clientRootViolation(edge: Edge, dirs: Record<string, 'module' | 'library'> = CLIENT_DIRS): string | undefined {
  if (edge.from === CLIENT_COMPOSITION_ROOT) {
    if (!edge.to.startsWith('src/client/')) {
      if (edge.to.startsWith(CLIENT_CONTRACT_DIR)) return undefined
      return `${edge.from} → ${edge.to}：注册处只许 import 契约（src/shared/），不许碰 Node 半`
    }
    const toDir = clientDirOf(edge.to)
    if (toDir === undefined) {
      return `${edge.from} → ${edge.to}：客户端根目录不是可装配的家（模块入口与库文件之外）`
    }
    if (dirs[toDir] === 'module' && edge.to !== `src/client/${toDir}/index.ts`) {
      return `${edge.from} → ${edge.to}：模块目录只许经 src/client/${toDir}/index.ts 进入`
    }
    return undefined
  }
  // 场景 hub：只连 state/ 的八份现场。
  if (edge.to.startsWith(CLIENT_STATE_DIR)) return undefined
  return `${edge.from} → ${edge.to}：场景 hub 只许连 src/client/state/ 的八份现场（ADR-0067）`
}

/** 一句可读的越界；合规时 `undefined`。 */
function clientDirViolation(edge: Edge, dirs: Record<string, 'module' | 'library'> = CLIENT_DIRS): string | undefined {
  // 其余层都可以读场景 hub（同一实例的访问器）：它不是一层，不参与层序。
  if (edge.to === CLIENT_SCENE_HUB) return undefined
  if (edge.from === CLIENT_COMPOSITION_ROOT || edge.from === CLIENT_SCENE_HUB) {
    return clientRootViolation(edge, dirs)
  }
  const fromDir = clientDirOf(edge.from)
  const toDir = clientDirOf(edge.to)
  if (fromDir === toDir) return undefined
  if (!edge.to.startsWith('src/client/')) {
    if (edge.to.startsWith(CLIENT_CONTRACT_DIR)) return undefined
    return `${edge.from} → ${edge.to}：浏览器半只许 import 契约（src/shared/），不许碰 Node 半`
  }
  // 模块目录只许经入口：type-only 也是对该模块的依赖，不因擦除而放宽。
  if (toDir !== undefined && dirs[toDir] === 'module' && edge.to !== `src/client/${toDir}/index.ts`) {
    return `${edge.from} → ${edge.to}：模块目录只许经 src/client/${toDir}/index.ts 进入`
  }
  // type-only 擦除后不留运行期依赖：客户端内部的跨层类型形状靠它（跨半已在上面判掉）。
  if (edge.typeOnly) return undefined
  const fromRule = fromDir === undefined ? undefined : dirs[fromDir]
  if (fromDir !== undefined && fromRule === undefined) return undefined // 未登记目录另有判据报
  const fromTier = fromDir === undefined ? undefined : CLIENT_TIERS[fromDir]
  const toTier = toDir === undefined ? undefined : CLIENT_TIERS[toDir]
  if (toDir === undefined || toTier === undefined) {
    return `${edge.from} → ${edge.to}：客户端根目录不是可 import 的家（入口 / hub 之外）`
  }
  if (fromTier === undefined || toTier >= fromTier) {
    return `${edge.from} → ${edge.to}：${fromDir} 不许 import ${toDir}（层序只向下，见 docs/architecture.md §3）`
  }
  return undefined
}
describe('依赖方向门 · 客户端分层与子目录边界', () => {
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
    // 多出来的根文件没有层属（`clientDirOf` 为 undefined），层序/形态两道判据都会静默放过它的出边。
    const roots = SRC_FILES.filter((file) => file.startsWith('src/client/') && clientDirOf(file) === undefined)
    expect(roots).toEqual([CLIENT_COMPOSITION_ROOT, CLIENT_SCENE_HUB])
  })

  it('层清单的每个键都有真实目录，且与 CLIENT_TIERS 一一对应', () => {
    for (const name of Object.keys(CLIENT_DIRS)) {
      expect(CLIENT_DIR_NAMES.has(name), `${name}/ 在 CLIENT_DIRS 里但盘上没有目录`).toBe(true)
    }
    // 两表各写一份键集会漂：形态表有、层序表漏时，所有指进该目录的边都会被误红。
    expect(Object.keys(CLIENT_TIERS).sort()).toEqual(Object.keys(CLIENT_DIRS).sort())
  })

  it('值 import 只向下：层序之外的方向、同层横连、模块内部直达都红', () => {
    const problems = EDGES.map((edge) => clientDirViolation(edge))
      .filter((problem): problem is string => problem !== undefined)
    expect(problems, `越界：\n${problems.join('\n')}`).toEqual([])
  })

  it('正控：向下、同目录、type-only、根文件与契约各放行；向上、同层、内部直达各认得出', () => {
    const edge = (from: string, to: string, typeOnly = false): Edge => ({ from, to, typeOnly })
    // 放行
    expect(clientDirViolation(edge('src/client/panel/trash-panel.tsx', 'src/client/state/trash-store.ts'))).toBeUndefined()
    expect(clientDirViolation(edge('src/client/core/copy.ts', 'src/client/ui/format.ts'))).toBeUndefined()
    expect(clientDirViolation(edge('src/client/detail/session-detail.tsx', 'src/client/detail/detail-blocks.ts'))).toBeUndefined()
    expect(clientDirViolation(edge('src/client/state/main-view.ts', 'src/shared/wire.ts'))).toBeUndefined()
    expect(clientDirViolation(edge('src/client/state/batch-selection-store.ts', 'src/client/write/index.ts', true))).toBeUndefined()
    expect(clientDirViolation(edge('src/client/index.tsx', 'src/client/panel/index.ts'))).toBeUndefined()
    expect(clientDirViolation(edge('src/client/index.tsx', 'src/client/ui/format.ts'))).toBeUndefined()
    expect(clientDirViolation(edge('src/client/scene.ts', 'src/client/state/trash-store.ts'))).toBeUndefined()
    // 红
    expect(clientDirViolation(edge('src/client/ui/Button.tsx', 'src/client/core/copy.ts'))).toContain('层序只向下')
    expect(clientDirViolation(edge('src/client/state/main-view.ts', 'src/client/write/index.ts'))).toContain('层序只向下')
    expect(clientDirViolation(edge('src/client/detail/session-detail.tsx', 'src/client/search/index.ts'))).toContain('层序只向下')
    expect(clientDirViolation(edge('src/client/host/guard.tsx', 'src/client/settings/index.ts'))).toContain('层序只向下')
    expect(clientDirViolation(edge('src/client/host/guard.tsx', 'src/client/panel/trash-panel.tsx'))).toContain('模块目录只许经')
    expect(clientDirViolation(edge('src/client/index.tsx', 'src/client/panel/trash-tab.tsx'))).toContain('模块目录只许经 src/client/panel/index.ts 进入')
    expect(clientDirViolation(edge('src/client/state/main-view.ts', 'src/client/detail/block-render.tsx', true))).toContain('模块目录只许经')
    expect(clientDirViolation(edge('src/client/settings/config-settings.tsx', 'src/client/write/write-seats.ts'))).toContain('只许经 src/client/write/index.ts 进入')
    expect(clientDirViolation(edge('src/client/scene.ts', 'src/client/panel/index.ts'))).toContain('场景 hub 只许连')
    expect(clientDirViolation(edge('src/client/state/main-view.ts', 'src/trash/entry.ts'))).toContain('只许 import 契约')
    expect(clientDirViolation(edge('src/client/state/main-view.ts', 'src/trash/entry.ts', true))).toContain('只许 import 契约')
  })
})

/* ------------------------------------------------------------------ *
 * 判据 4：模块入口的公开面必须有人用
 * ------------------------------------------------------------------ */

/** 入口的公开面 = 它 re-export 的名字；没人 import 的名字就是「顺手导出的仓库」。 */
function exportedNamesOf(text: string): string[] {
  const names: string[] = []
  for (const match of text.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const raw of pick(match, 1).split(',')) {
      const name = raw.trim().replace(/\s+/g, ' ')
      if (name === '') continue
      names.push(name.startsWith('type ') ? name.slice(5) : name)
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
        if (name === '') continue
        names.add(name.startsWith('type ') ? name.slice(5) : name)
      }
    }
  }
  return names
}

/** 纯判据：入口导出了、外部却一次没 import 的名字。 */
function unusedExports(exported: readonly string[], used: ReadonlySet<string>): string[] {
  return exported.filter((name) => !used.has(name))
}

describe('依赖方向门 · 模块入口没有没人用的公开面', () => {
  it('每个模块入口的每个名字都被模块之外的代码 import 过', () => {
    const problems: string[] = []
    for (const [name, kind] of Object.entries(CLIENT_DIRS)) {
      if (kind !== 'module') continue
      const entry = `src/client/${name}/index.ts`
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

/* ------------------------------------------------------------------ *
 * 入口只许被宿主/测试 import
 * ------------------------------------------------------------------ */

describe('依赖方向门 · 入口单向', () => {
  it('组合根与浏览器入口不被仓内代码 import', () => {
    const problems = EDGES
      .filter((edge) => edge.to === 'src/client/index.tsx')
      .map((edge) => `${edge.from} → src/client/index.tsx：入口只许宿主/测试 import`)
    expect(problems, problems.join('\n')).toEqual([])
  })
})
