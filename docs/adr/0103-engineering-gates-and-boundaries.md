# 工程门：一条 gates 入口，判据按「判什么」分家

Status: accepted

编译器严格档位一次开齐、排版只归 biome、lint 管逻辑与 `any`；所有门收成一条 `pnpm gates`，判据再按对象分家：行为归 vitest，架构边界归 ESLint 的 boundaries 规则，值依赖无环 / 入口公开面 / 文件规模归结构脚本，包形与发版正文归包装脚本，只钉字面量的判据不设门。

## 背景

本仓曾经有两套门：tsc 只开 `strict`，没有 ESLint，CI 与发版各自手写一份步骤清单——两份清单必然漂移，而 `tsc` 看不见显式 `any`。另有一组把文档措辞、注释写法与 CSS 骨架当断言对象的元测试：改一句文案要连带改门，而真正的行为回归只有一条用例在跑。

## 决定

1. **编译器档位一次开齐**：`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`erasableSyntaxOnly`、`noFallthroughCasesInSwitch`、`noImplicitOverride`。`engines.node >= 24` 是不可擦除语法的运行前提；`tsc` 管类型形状。
2. **lint 的分工**：ESLint 用类型感知的 `strictTypeChecked` + `react-hooks`；显式 `any`、`any` 扩散、悬浮 Promise、非空断言归它。排版只归 biome——ESLint 一旦管排版，两个工具会互相改对方的结果。
3. **门只有一个入口**：`package.json` 的 `gates`；CI 与发版工作流都只调它，不再各写步骤清单。
4. **判据按「判什么」分家**：
   - 行为 → `pnpm test`（契约、集成、用户场景）；
   - 架构边界（Node 半分层方向、客户端层序与模块入口、两半只在 `src/shared/` 相交）→ ESLint 的 `boundaries/dependencies`；客户端目录与层序的单源住 `tests/support/client-layers.ts`，配置直接引它；
   - ESLint 表达不了的路径形状（每个源文件的层属、客户端目录登记、相对 import 的扩展名）→ `scripts/check-layers.ts`；值依赖无环 → `dependency-cruiser`；入口公开面 → `scripts/check-public-face.ts`；单文件规模棘轮 → `scripts/check-size.ts`；
   - 包形与发布面 → `scripts/check-package.ts`；发版正文 → `scripts/check-release.ts`；
   - 只钉字面量的判据（注释写法、术语表、文档锚点、文案字面量、布局骨架、CSS 规则存在性）**不设门**。
5. **文档门只剩包装面**：README 的兼容窗口 / 真机名单 / 徽章由发版时人工对齐 `package.json`，不设文本门。

## 边界

- 不放松类型与 lint：`tsc --noEmit` 与 eslint 仍是必过项，显式 `any` 仍归 ESLint。
- 分层方向仍是机器门；变的只是判据的形态（从自研 AST 测试换成成熟插件），方向本身没变。
- 不做目录级 lint 降级；`tests/**` 里替身的 `async` 无 `await` 是正确形态，理由写在 `eslint.config.ts` 的块注释里。

## 后果

- 改文案、挪注释、调文档结构不再触发红；红只来自行为、类型、包形、层序。
- 结构判据失败时报「哪一条、哪个文件」，共用 `scripts/lib/check.ts` 的最小运行器；不再占 vitest 的用例时间。

## 被否方案

- **把元测试逐条搬进 scripts**：红从 vitest 挪到 gates，改文案仍要改门，内耗一点没减——只有结构类判据值得搬。
- **全部删掉、不建任何结构门**：目录层序与包形会静默漂移，而这两条恰是重构阶段最贵的回归。
- **一次换掉方向门而不证等价**：方向对，但换门必须先证等价；落地时用正控探针逐条验过红（Node 分层、客户端层序、模块入口、跨半各一条），再删旧判据。
- **`unbound-method` 逐点 disable**：命中集中在同一根因——interface 用方法简写给 TS 隐式 `this`；改声明式为属性声明一次消掉大半。

锚点：`tsconfig.json`；`eslint.config.ts`；`scripts/check-layers.ts`；`scripts/check-package.ts`；`scripts/check-release.ts`；`scripts/lib/check.ts`；`package.json` 的 `scripts.gates`；`tests/support/client-layers.ts`；`tests/integration/server/contract/routes.test.ts`；`tests/integration/client/scenario/trash-flows.test.tsx`。