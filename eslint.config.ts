import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import boundaries from 'eslint-plugin-boundaries'
import { CLIENT_DIRS, CLIENT_TIERS } from './tests/support/client-layers.ts'

/**
 * 本仓的机器门。
 *
 * 分工：`tsc` 管类型形状与可赋值性（`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、
 * `erasableSyntaxOnly` 这些档位现在都在 tsconfig 里），ESLint 管 tsc 看不见的一类——
 * 显式 `any`、从边界渗进来的 `any`、悬浮 Promise、非空断言；**架构边界**（分层依赖、客户端层序与
 * 模块入口）也在这里，由 `eslint-plugin-boundaries` 的成熟规则执行（ADR-0103：边界归成熟插件，不维护自研 AST 门）。
 * 所以要用**类型感知**规则集：`no-unsafe-*` 拿不到类型信息就没有意义（姊妹仓 dsh-novel 的教训：那边
 * 把这条归属写成「由 tsc 档位管」，而 tsc 从不拒绝显式 `any`）。
 *
 * `react-hooks` 两条是 error：浏览器半的槽位注册与写回结算靠依赖数组正确，deps 写错是
 * 「界面停在旧值」这类最难复现的缺陷。存量豁免按 `eslint-disable` + 理由逐条落，生产代码不开目录级
 * 降级；唯一的目录级例外是 `tests/**` 的 `require-await`，理由写在那一块里。
 *
 * 不写格式类规则：排版归 `biome`（`pnpm format:check`），ESLint 只立逻辑与类型缺陷。
 */

/* ------------------------------------------------------------------ *
 * 架构边界（boundaries 插件）
 *
 * 这里只登记「谁是谁」与「谁许 import 谁」；判定与报错由 `boundaries/dependencies` /
 * `boundaries/entry-point` 两条成熟规则做。判据的事实源：
 *   - 浏览器半的目录 / 形态 / 层序住 `tests/support/client-layers.ts`（唯一机器源，本文件直接 import）；
 *   - Node 半的层名与允许方向住下面的 `NODE_LAYERS`（原 `scripts/check-layers.ts` 的表搬来）。
 *
 * 为什么不用 ESLint 核心的 `no-restricted-imports`：那条规则只匹配说明符字符串，判不了
 * 「同一句相对 import 从不同目录出发落到不同层」；boundaries 会解析落点再判。
 * ------------------------------------------------------------------ */

/** 浏览器半的目录形态来自登记单源：`module` 外部只许 import 它的 `index.ts`，`library` 逐个文件可用。 */
const CLIENT_DIR_NAMES = Object.keys(CLIENT_DIRS)
const CLIENT_TYPES = CLIENT_DIR_NAMES.map((dir) => `client/${dir}`)
const CLIENT_MODULE_TYPES = CLIENT_DIR_NAMES.filter((dir) => CLIENT_DIRS[dir] === 'module').map(
  (dir) => `client/${dir}`,
)

/**
 * Node 半的层与允许 import 的方向（旧名沿用拆目录之前的名字）。
 *
 * **空集不是笔误**：`domain/` 是零依赖部件（闭包、bare 归一、有界并发调度），它一旦开始 import 谁，
 * 就说明那条语义该搬去别的层。`core`（`config` / `deps` / `errors` 与组合根 `index.ts`）是横切的
 * 声明面：这里把顶层三件登记成 `server-core`，组合根单独按文件类别判单向；客户端不许碰到它们，
 * 因此「两半只在契约上相交」不必再靠自研边表。
 */
const NODE_LAYERS: Readonly<Record<string, readonly string[]>> = {
  'server-routes': ['server-routes', 'server-verbs', 'server-trash', 'server-ports', 'shared'],
  'server-verbs': [
    'server-verbs',
    'server-trash',
    'server-log',
    'server-search',
    'server-ports',
    'server-services-domain',
    'shared',
  ],
  'server-trash': ['server-trash', 'server-log', 'server-ports', 'server-services-domain', 'shared'],
  'server-search': ['server-search', 'server-trash', 'server-log', 'server-ports', 'server-services-domain', 'shared'],
  'server-log': ['server-log', 'server-ports'],
  'server-ports': ['server-ports', 'server-services-domain', 'shared'],
  'server-services-domain': [],
  shared: ['shared'],
}

/** 元素表：目录 → 类型。`client-root` 放在最后当兜底（根目录只剩注册处与场景 hub）。 */
const ELEMENT_TYPES = [
  { type: 'shared', pattern: 'src/shared', partialMatch: false },
  { type: 'server-routes', pattern: 'src/server/routes', partialMatch: false },
  { type: 'server-services-domain', pattern: 'src/server/services/domain', partialMatch: false },
  { type: 'server-log', pattern: 'src/server/services/log', partialMatch: false },
  { type: 'server-trash', pattern: 'src/server/services/trash', partialMatch: false },
  { type: 'server-search', pattern: 'src/server/services/search', partialMatch: false },
  { type: 'server-verbs', pattern: 'src/server/services/verbs', partialMatch: false },
  { type: 'server-ports', pattern: 'src/server/adapters/ports', partialMatch: false },
  { type: 'server-ports', pattern: 'src/server/adapters/integrations', partialMatch: false },
  ...CLIENT_DIR_NAMES.map((dir) => ({
    type: `client/${dir}`,
    pattern: `src/client/${dir}`,
    partialMatch: false,
  })),
  { type: 'client-root', pattern: 'src/client', partialMatch: false },
]

/** 根文件不按目录分型：注册处是组合根、`scene.ts` 是场景 hub，两者的出边各自有独立判据。 */
const FILE_TYPES = [
  { pattern: 'src/client/index.tsx', category: 'composition-root' },
  { pattern: 'src/server/index.ts', category: 'server-entry' },
  { pattern: 'src/server/config.ts', category: 'server-core' },
  { pattern: 'src/server/deps.ts', category: 'server-core' },
  { pattern: 'src/server/errors.ts', category: 'server-core' },
  { pattern: 'src/client/scene.ts', category: 'scene-hub' },
]

/** Node 半的层类型（供组合根与「两半相交」判据用）。 */
const SERVER_TYPES = [
  'server-routes',
  'server-verbs',
  'server-trash',
  'server-search',
  'server-log',
  'server-ports',
  'server-core',
  'server-services-domain',
  'shared',
]

/** 模块目录（`CLIENT_DIRS` 里登记为 module 的那些）：外部只许经它的 `index.ts` 进入。 */
const moduleEntryPolicy = {
  disallow: { to: { element: { types: CLIENT_MODULE_TYPES, fileInternalPath: '!index.ts' } } },
  message: '模块目录只许经它的 index.ts 进入，不许直达内部文件',
}

/**
 * 层序只向下；`client-root`（场景 hub）是同一实例的访问器，不入层序、各层都可读。
 * 值 import 受层序约束；客户端内部的 type-only 不产生运行期边，放行（跨半与模块入口仍受约束）。
 */
const clientValuePolicies = CLIENT_DIR_NAMES.map((dir) => {
  const tier = CLIENT_TIERS[dir] ?? 0
  const lower = CLIENT_DIR_NAMES.filter((other) => (CLIENT_TIERS[other] ?? 0) < tier).map((other) => `client/${other}`)
  return {
    dependency: { kind: 'value' as const },
    from: { element: { type: `client/${dir}` } },
    allow: { to: { element: { types: [...lower, 'client-root', 'shared'] } } },
  }
})

const DEPENDENCY_POLICIES = [
  // 两个组合根都不被仓内代码 import：入口单向。
  { disallow: { to: { file: { categories: 'composition-root' } } } },
  { disallow: { to: { file: { categories: 'server-entry' } } } },
  moduleEntryPolicy,
  // 场景 hub：只连 `state/` 的现场模块与 shared，不碰别的层。
  {
    from: { file: { categories: 'scene-hub' } },
    allow: { to: { element: { types: ['client/state', 'shared'] } } },
  },
  // 浏览器注册处：装配各层与契约；不碰 Node 半（模块内部由上面的模块入口判据拦）。
  {
    from: { file: { categories: 'composition-root' } },
    allow: { to: { element: { types: [...CLIENT_TYPES, 'client-root', 'shared'] } } },
  },
  // Node 组合根：只装配 Node 半与契约；不碰浏览器半。
  {
    from: { file: { categories: 'server-entry' } },
    allow: { to: { element: { types: SERVER_TYPES } } },
  },
  {
    from: { file: { categories: 'server-entry' } },
    allow: { to: { file: { categories: 'server-core' } } },
  },
  // Node 顶层三件（config / deps / errors）是横切声明面：Node 各层可读，浏览器半没有对应 allow。
  {
    from: { element: { types: ['server-routes', 'server-verbs', 'server-trash'] } },
    allow: { to: { file: { categories: 'server-core' } } },
  },
  {
    from: { file: { categories: 'server-core' } },
    allow: { to: { element: { types: ['shared', 'server-ports', 'server-trash'] } } },
  },
  {
    from: { file: { categories: 'server-core' } },
    allow: { to: { file: { categories: 'server-core' } } },
  },
  ...Object.entries(NODE_LAYERS).map(([from, allowed]) => ({
    from: { element: { type: from } },
    allow: { to: { element: { types: [...allowed] } } },
  })),
  ...clientValuePolicies,
  // 客户端内部的 type-only 不产生运行期依赖，层序豁免；跨半与模块内部直达已在前面判掉。
  {
    dependency: { kind: 'type' as const },
    from: { element: { types: CLIENT_TYPES } },
    allow: { to: { element: { types: [...CLIENT_TYPES, 'client-root', 'shared'] } } },
  },
]

export default tseslint.config(
  {
    ignores: [
      'lib/**',
      'node_modules/**',
      '.qoder/**',
      'docs/**',
      // Playwright 启动时会重建输出目录，并发 lint 不能遍历这些瞬态产物。
      'test-results/**',
      'playwright-report/**',
      'blob-report/**',
      // 本机过程工件与隔离工作区（见 .gitignore）：不是仓库事实，也不是类型感知语料的输入。
      // 少了这几条，按 AGENTS.md 的约定把采样脚本放进 .superpowers/.task-scratch 会让 `eslint .` 在
      // 规则加载阶段直接崩，`pnpm gates` 红；.worktrees/ 与 .agents/ 则会把整棵第二工作树当源码扫。
      '.superpowers/**',
      '.task-scratch/**',
      '.seed-scratch/**',
      // `.tmp/` 是本机过程工件（见 .gitignore）；其中的采样脚本不能进类型感知语料。
      '.tmp/**',
      '.worktrees/**',
      '.agents/**',
      '.dsh-vision-toolkit/**',
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    files: ['src/server/**/*.ts', 'tests/**/*.{ts,tsx}', 'e2e/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['src/client/**/*.{ts,tsx}', 'tests/client/**/*.{ts,tsx}', 'e2e/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
  },
  { files: ['src/**/*.{ts,tsx}'], rules: { '@typescript-eslint/switch-exhaustiveness-check': 'error' } },
  {
    files: ['src/client/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        { selector: 'JSXAttribute[name.name="inert"]', message: '请使用 inertProps 兼容两代 React。' },
      ],
    },
  },
  {
    files: ['src/client/**/*.{ts,tsx}'],
    ignores: ['src/client/api/**'],
    rules: { 'no-restricted-globals': ['error', { name: 'fetch', message: '网络调用统一放在 api/。' }] },
  },
  {
    files: ['src/client/features/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/scene.js', '**/scene-context.js'],
              importNames: ['getDefaultClientScene'],
              message: '组件通过 useClientScene 读取当前场景。',
            },
          ],
        },
      ],
    },
  },

  {
    files: ['src/**/*.{ts,tsx}', 'tests/**/*.{ts,tsx}', 'e2e/**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',

      // 点名写出这两条：已由 strictTypeChecked 隐含打开，写出来是为了让「本仓的门」
      // 在配置里现查得到，而不是靠读者记住某个预设集包含哪些规则。
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',

      // 数字插值是本仓既有写法（错误信息里带字节数、偏移、id）。strict 档默认关掉它，
      // 代价是把正当读数改成 String(x) 噪音。
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],

      // 本仓已用 `_path` / `_a` 这类下划线占位表示「形状要、值不用」；只放行参数位的下划线名字，
      // 变量与导入仍按原规则报（否则「忘了用」会被误导成故意）。
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],

      // 关掉：它挡的是「箭头简写顺手返回了 void」这类可读性问题，不挡任何缺陷类
      // （实测本仓 101 处，改法一律是给简写加大括号）。按基线第 1 节判据——
      // 只改写法、不改变缺陷类的规则没有资格占门。
      '@typescript-eslint/no-confusing-void-expression': 'off',
      '@typescript-eslint/no-meaningless-void-operator': 'off',
    },
  },

  {
    // 架构边界只判 `src/`：测试与脚本可以按需要钉内部文件（原脚本也从不判它们）。
    files: ['src/**/*.{ts,tsx}'],
    plugins: { boundaries },
    settings: {
      'boundaries/root-path': import.meta.dirname,
      'boundaries/elements': ELEMENT_TYPES,
      'boundaries/files': FILE_TYPES,
      // 相对说明符一律带 `.js` 后缀、落点是 `.ts`：交给 TypeScript 解析器，否则插件把本地依赖当外部略过。
      'import/resolver': { typescript: { project: './tsconfig.json' } },
    },
    rules: {
      'boundaries/dependencies': [
        'error',
        {
          default: 'disallow',
          // `src/server/` 顶层文件（config / deps / errors / index）不是元素：它们的成员关系、
          // 组合根单向与「两半只在契约上相交」已经由上面的元素 / 文件类别判据覆盖。
          checkUnknownLocals: false,
          policies: DEPENDENCY_POLICIES,
        },
      ],
    },
  },

  {
    // 配置入口与一次性脚本不参与包发布，也不承载运行时不变量。它们**都在 tsc 的 program 内**
    // （`pnpm typecheck` 管形状：argv 的 `string | undefined`、`JSON.parse` 出来的包清单都在那里收口），
    // 但 ESLint 的类型感知层对它们收益低于成本：`no-unsafe-*` 要求给包清单、`npm pack --json` 的
    // 未知形状再写一整套断言，而它们不被应用代码 import、也不落进产物。所以这一层只跑非类型规则。
    // 与 `tests/**` 那条目录级例外的区别：那边是「测试替身的正确形态」，这里是「一次性脚本的收益成本比」。
    files: [
      'tsdown.config.ts',
      'vitest.config.ts',
      'eslint.config.ts',
      'dependency-cruiser.config.ts',
      'playwright.config.ts',
      'playwright.screenshots.config.ts',
      'e2e/harness/vite.config.ts',
      'scripts/**/*.ts',
    ],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: { globals: { ...globals.node } },
  },

  {
    // 测试替身里 `vi.fn(async (…) => …)` 的 `async` 就是为了回一个 Promise，
    // 体内没有 await 是正确形态。生产代码保持这条在线。
    files: ['tests/**/*.{ts,tsx}', 'e2e/**/*.{ts,tsx}'],
    rules: { '@typescript-eslint/require-await': 'off' },
  },
)
