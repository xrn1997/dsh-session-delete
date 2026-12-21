import { readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'tsdown'

/** 包名以 `package.json` 的 `name` 为准：客户端条目的 `__ModuleLoader__.load({ id })` 必须与它逐字
 *  相同（scoped 包写全名），所以这里读文件；入口名 / 客户端条目名 / 插件 key 三处字面量由
 *  `scripts/check-package.ts` 钉住同值。 */
const PKG_NAME = (JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { name: string }).name

/** 浏览器半允许表 = **本插件真正 require 的宿主冻结平台模块**（宿主外壳里 `staticModules` 的实参，
 *  在隔离数据根上实测过；那份原文不住本仓，来历留在 git 历史）。
 *
 *  **2026-10-02 收窄**：上一版是那张表的全部 9 个键（含 `@deepseek-ai/dsh-client-ui-primitives` 与
 *  `-ui-slots` / `-store` / `-dockkit` / `@deepseek-ai/cordis`）。现在本插件**不再 require 任何
 * 宿主客户端包**（控件与图标已按官方处方固化成 `src/client/ui/*`，见那里的头注），所以允许表收到
 *  只剩 React 家族三个键。
 *
 *  **为什么收窄而不是留着**：这张表是**纯度门的白名单**。留着 `-ui-primitives` 就等于给"再 import
 *  它一次"留着口子，而那条路正是我们这次要拆掉的（它随宿主换代而变、不经类型检查，一个抛错的组件
 *  会把整个槽位条目打空）。**白名单只列在用的**，多出来的每一条都是纯度门的一次豁免。
 *
 *  三个键都是各代宿主的交集：React 的**模块身份**必须与外壳自己那份同一（否则 hooks 在两个 React
 *  实例间崩），所以它只能由冻结表解答，不能 inline。 */
export const PLATFORM_MODULES = ['react', 'react/jsx-runtime', 'react-dom']

const isPlatformModule = (spec: string): boolean => PLATFORM_MODULES.includes(spec)

/**
 * `.css` → 「一段字符串」的构建插件（只有浏览器半挂它）。
 *
 * 为什么要它：本插件的控件样式住在 `src/client/ui/ui.css`（可读、可 review 的真 CSS），而浏览器半
 * 的产物是**单文件 CJS 闭包工厂**，没有 CSS 资产通道——样式文本跟着 bundle 走，由 `apply` 的 effect
 * 在运行时挂成 `<style>` 并负责摘除（见 `src/client/ui/styles.ts` 头注；为什么不用宿主的
 * `meta().stylesheets` 也住那里）。这个插件就是把文件内容变成 `export default "<文本>"` 的那一步，
 * `ui/styles.ts` 导入它即可。
 *
 * **为什么走"改 id"而不是直接 `load`**：tsdown 自带一道 `tsdown:css-guard`（`transform`，`order:'post'`，
 * 按 id 正则 `/\.(css|less|…)$/` 命中即抛「请装 @tsdown/css」）。`transform` 永远排在 `load` 之后，
 * 所以光在 `load` 里返回 JS 文本挡不住它——**必须让这个模块的 id 不再以 `.css` 结尾**。
 * 于是 `resolveId` 把它改写成 `<绝对路径>?dsh-css-text`，`load` 认这个后缀。
 * 本仓不引新依赖（`@tsdown/css` 不在依赖里，也不会进），这道 guard 对我们是纯噪音。
 *
 * **只对 `.css` 生效**，且 Node 半那条配置不挂它 ⇒ 哪天有人在 `src/server/index.ts` 里 import 了 `.css`，
 * 构建期会**响亮失败**（这正是想要的：样式只属于浏览器半）。
 *
 * **换行在这里归一成 LF**：CSS 是被当**字符串**抄进产物的，构建机工作树的换行会跟着进包。
 * `.gitattributes` 的 `eol=lf` 只约束 git 检出，管不到检出后被本机工具改回 CRLF 的工作树文件
 * （git 读入时归一，所以 `git status` 一直干净，这条漂移在提交面隐形）。审计实测过一次：同一 tag 的
 * npm 包与 GitHub Release 资产，`lib/client.js` 差 482 字节，全部来自一份 CSS 的真实 CRLF。
 * 两条发布渠道要能复现到字节，所以归一落在这一步——它是换行进产物的唯一入口。
 */
const CSS_TEXT_SUFFIX = '?dsh-css-text'

/** CSS 原文 → 产物里那句模块体。归一换行与去注释 / 压空白是这一步契约的一部分，不是顺手的美化：
 *  产物是单文件 CJS，四份 CSS 原样内联时注释与缩进占了几十 KB；只做对 CSS 语义零影响的文本压缩
 *  （字符串里原样保留，状态机跳过注释与字符串），源码仍是可读可 review 的 .css。 */
export function cssTextModule(content: string): string {
  return `export default ${JSON.stringify(minifyCssText(content.replace(/\r\n/g, '\n')))}`
}

/** 去注释 + 空白折叠（CSS 字符串与 url 引号内容原样保留；折叠后的空白在 CSS 语法里等价）。 */
export function minifyCssText(css: string): string {
  let out = ''
  let i = 0
  const n = css.length
  while (i < n) {
    const ch = css[i] as string
    if (ch === '/' && css[i + 1] === '*') {
      i += 2
      while (i < n && !(css[i] === '*' && css[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      out += ch
      i += 1
      while (i < n) {
        const c = css[i] as string
        out += c
        i += 1
        if (c === '\\' && i < n) {
          out += css[i] as string
          i += 1
          continue
        }
        if (c === quote) break
      }
      continue
    }
    if (/\s/u.test(ch)) {
      while (i < n && /\s/u.test(css[i] as string)) i += 1
      out += ' '
      continue
    }
    out += ch
    i += 1
  }
  return out.trim()
}

const cssTextPlugin = {
  name: 'dsh-session-delete-css-text',
  resolveId(id: string, importer: string | undefined): string | null {
    if (!id.endsWith('.css') || importer === undefined) return null
    const file = id.startsWith('.') ? resolve(dirname(importer), id) : id
    return `${file}${CSS_TEXT_SUFFIX}`
  },
  load(id: string): string | null {
    if (!id.endsWith(CSS_TEXT_SUFFIX)) return null
    const path = id.slice(0, -CSS_TEXT_SUFFIX.length)
    return cssTextModule(readFileSync(path.startsWith('file:') ? fileURLToPath(path) : path, 'utf8'))
  },
}

const NODE_BUILTINS = new Set([...builtinModules, ...builtinModules.map((id) => `node:${id}`)])

/*
 * `vfile`（`unified` → `remark-parse` → `react-markdown` 的传递依赖）用 package.json 的 `imports`
 * 把三个内部请求分流成 Node/浏览器两套实现：
 *
 * ```json
 * "#minpath": { "node": "./lib/minpath.js", "default": "./lib/minpath.browser.js" }
 * ```
 *
 * 这里**没有**再写一个把 `#min*` 接到 `.browser.js` 的插件：那套 workaround 是 cjs 被强制按 Node
 * 解析的时期的产物（当时 `node` 那一支会赢，`lib/minpath.js` 里的 `node:path` 撞纯度门）。浏览器半的
 * `platform` 在 `inputOptions` 里正名之后，条件表本身就会落到 `default`（实测去掉插件后产物逐字节
 * 相同），所以落点只有一个家：解析器条件。纯度门仍是兜底——真落回 Node 实现就构建期红。
 */

const NODE_ENV = process.env.NODE_ENV ?? 'production'

/**
 * 构建期纯度门：浏览器半 bundle 里每个 `require` 都必须由平台模块表解答（Global Constraints）。
 * - **Node 内建闯进浏览器 bundle**：浏览器 CJS 没有模块加载器，放行 = 运行时 ReferenceError ⇒ throw。
 * - **平台表之外的 `@deepseek-ai/*` 值 import**：跨插件值 import 是生态红线，且运行时 require 落空 ⇒ throw。
 * - 其余 npm 依赖由下面 client 半的 `alwaysBundle` inline 进 bundle，不产生 require ⇒ 不拦。
 *
 * type-only import 已被擦除，到不了这道门（跨插件类型面按本仓规约走本地窄镜像）。
 * 这个函数与 `scripts/check-package.ts` 里的用例共用：门本身就是被测试钉住的行为。
 */
export function gateClientImport(source: string): null {
  if (NODE_BUILTINS.has(source)) {
    throw new Error(
      `client bundle purity: Node 内建 "${source}" 不能进浏览器 bundle——选依赖的 browser 导出或提供浏览器实现`,
    )
  }
  if (source.startsWith('@deepseek-ai/') && !isPlatformModule(source)) {
    throw new Error(
      `client bundle purity: "${source}" 不在平台模块表——跨插件值 import 被禁；跨插件协作走 cordis 服务（type-only import 不受此门限制）`,
    )
  }
  return null
}

export default defineConfig([
  {
    // Node 半：ESM node，`@deepseek-ai/*` 留 import（真实安装里由宿主提供），npm 依赖 inline
    entry: { index: 'src/server/index.ts' },
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    // 声明由 `tsc -p tsconfig.build.json` 出到 `lib/types/`（官方包形不变式；tsdown 那份落在
    // `lib/index.d.ts`，正是官方点名不要的"陈旧的根声明文件"）。`build` 脚本里 tsc 排在 tsdown 之后，
    // 因为下面这个 `clean` 会先把整个 `lib/` 抹掉。
    dts: false,
    clean: true,
    // 不产 map：`files` 是精确清单、不收 map；留着 `//# sourceMappingURL` 只会让装包后的 devtools 去请求一个不存在的文件。
    sourcemap: false,
    deps: {
      // 归属已由 neverBundle/alwaysBundle 全量表定，onlyBundle 关闭其白名单过滤并消掉构建期 hint
      onlyBundle: false,
      neverBundle: (s) => s.startsWith('@deepseek-ai/'),
      alwaysBundle: (s) => !s.startsWith('@deepseek-ai/'),
    },
  },
  {
    // 检索 worker 的第二个入口：**单独一份配置但 `clean: false`**。同一份配置的多入口会让 rolldown
    // 把共享模块拆成带哈希的 chunk（`lib/scan-*.js`）——那既进不了 `files` 的精确清单，也让产物名不稳定。
    // 这里自带一份 scan / 抽取代码（体积换稳定），`lib/index.js` 与 `lib/client.js` 都不受影响。
    entry: { 'search-worker': 'src/server/services/search/worker.ts' },
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    sourcemap: false,
    deps: {
      onlyBundle: false,
      neverBundle: (s) => s.startsWith('@deepseek-ai/'),
      alwaysBundle: (s) => !s.startsWith('@deepseek-ai/'),
    },
  },
  {
    // 浏览器半：CJS 单文件闭合工厂（官方 `./client` 导出的三段式 banner/intro/footer 契约）
    entry: { client: 'src/client/index.tsx' },
    outDir: 'lib',
    format: ['cjs'],
    platform: 'browser',
    // 显式定 target：不写的话 tsdown 会从 `engines.node`（`>=24`）推出 Node 目标——
    // 给浏览器 bundle 挂 Node 目标的语义是错的。这半只跑在宿主外壳的 Chromium 里。
    target: 'es2022',
    dts: false, // dts 会把 banner/footer 包进 .d.cts 弄坏解析
    // 同 Node 半：map 不进包，产物里也不留指向它的 sourceMappingURL。
    sourcemap: false,
    clean: false, // Node 半已 clean；两段配置同写 lib/
    deps: {
      onlyBundle: false, // 归属已由下面两个谓词全量表定
      neverBundle: isPlatformModule, // 模块表能答的 require 留给注入的 require
      alwaysBundle: (s) => !isPlatformModule(s), // 其余全 inline（npm 依赖）
    },
    define: {
      // 四键缺一，inline 的 node 习惯依赖在浏览器 boot 抛 ReferenceError
      'process.env': '{}',
      'process.env.NODE_ENV': JSON.stringify(NODE_ENV),
      'import.meta.env.MODE': JSON.stringify(NODE_ENV),
      'import.meta.env': JSON.stringify({ MODE: NODE_ENV }),
      // browser CJS 无模块加载器——杜绝 stray 引用解析到 Node loader
      'import.meta.resolve': 'undefined',
    },
    // CJS 输出会让部分传递依赖解析到它们的 Node 入口——浏览器条件导出必须权威。
    //
    // `platform` 在 inputOptions 里**再点名一次**是 tsdown ≥0.23 的要求：cjs 格式的输入选项被
    // 强制按 `platform: 'node'` 解析（顶层 `platform: 'browser'` 对 cjs 不生效，只对 esm/iife 生效），
    // 构建期会为此打一条 WARN。这一半的产物是跑在宿主外壳 Chromium 里的 CJS 工厂，必须按浏览器条件
    // 解析（`mainFields` / `browser` 字段与 `vfile` 那类 `imports` 分流都受影响）；写在
    // `inputOptions` 里是用户层，会覆盖 tsdown 给 cjs 的 node 兜底，也顺手消掉那条 WARN。
    inputOptions: {
      platform: 'browser',
      resolve: { conditionNames: ['browser', 'import', 'require', 'default'] },
    },
    plugins: [
      cssTextPlugin,
      {
        name: 'dsh-session-delete-client-purity',
        resolveId: gateClientImport,
      },
    ],
    outputOptions: {
      entryFileNames: 'client.js',
      // `dsh.client` 包 `./client` 导出必须用的闭合工厂；id = package.json 的 name（scoped 包写全名）
      banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PKG_NAME)}, factory: (require) => {`,
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      footer: 'return module.exports; } });',
    },
  },
])
