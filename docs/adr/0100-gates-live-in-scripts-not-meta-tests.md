# ADR-0100 — 门禁分三种家：行为归 vitest、结构与包装归 scripts、只钉字面量的不设门

Status: superseded by 0103

元测试把文档与措辞当断言对象，改一句文案要连带改门，而真正的行为回归只有一条用例在跑；决定按「判什么」把判据分家，凡只在文本上成立的判据一律不进门。

## 背景

文档门原本是一组 vitest 用例：注释高度、术语表、文档锚点、活链、文案字面量、布局骨架、行数与 EOL。它们共同的毛病是判据落在**文本**上——`docs-liveness` 的用例数随文档篇数增长，改一句措辞要让两条用例一起红；`comment-altitude` 钉注释写法，等于把「为什么」的写法本身变成门；`layout-css` 拿正则断言样式表里某一行为存在，等价于把 CSS 当快照。

与此同时，真正该有安全网的地方只有一条用例：删一条会话、再去回收站恢复。改一处删除路径，红的是文案门，不红的是行为。

## 决定

1. **行为判据归 `pnpm test`**：Node 半从路由分发入口起调用，浏览器半渲染整个 Feature，只在网络边界拦请求。契约与主流程各先落一条（`tests/contract/routes.test.ts`、`tests/client/scenario/trash-flows.test.tsx`），再按业务域补。
2. **仓库级结构判据归 `pnpm gates` 里的成熟工具与 `scripts/check-*.ts`**：分层方向与客户端层序 / 模块入口由 ESLint 的 `boundaries/dependencies`（`eslint.config.ts`）执行；值依赖图、两半相交、入口公开面与规模归 `scripts/check-layers.ts`，包形与发布面归 `check-package`，发版正文归 `check-release`。它们判的是文件之间的真实形状，失败时报「哪一条、哪个文件」，共用 `scripts/lib/check.ts` 的最小运行器，不再占 vitest 的用例时间。
3. **只钉字面量的判据不设门**：注释写法、术语表、文档锚点、文案字面量、布局骨架、CSS 规则的存在性全部删掉。CSS 那一条单独交代——它断言的是声明文本，没有运行时组件可断言，留着的维护成本高于它挡住的回退；界面保真改由 `docs/development.md` 的「界面保真复核门」手工比对官方明文承担，真机验证仍是必过项。
4. **文档门只剩包装面**：`check-package` 仍钉发布面的事实——`package.json` 与实测代次两向一致、`locale` 的 `meta.detail` 与截图进发布清单、包形与出口。README 里「兼容窗口 / 真机名单 / 徽章」三句不再自动校验，发版时对照 `package.json` 人工对齐。

## 边界

- 不放松类型与 lint：`tsc --noEmit` 与 eslint 仍是必过项，显式 `any` 仍归 ESLint 管。
- 分层方向仍是机器门。判据的**形态**已从自研 AST 测试换成成熟工具：分层方向与客户端层序 / 模块入口住 `eslint.config.ts` 的 `boundaries/dependencies`；`scripts/check-layers.ts` 只留它表达不了的值依赖图、两半相交、公开面与规模。
- `docs/ui-spec.md` 仍是界面的现状主人，不因为删了 CSS 字面量门就取消。

## 后果

- 改文案、挪注释、调文档结构不再触发红；红只来自行为、类型、包形、层序。
- README 的窗口 / 名单 / 徽章三句靠发版时人工对齐，漂了没有红——换来的是改一句措辞不必连带改门。
- CSS 规则的回退没有自动门兜底：动 `src/client/ui/*` 之后必须走界面保真复核与真机验证。

## 被否方案

- **把元测试逐条搬进 scripts**：把红从 vitest 挪到 gates，改文案仍要改门，内耗一点没减——只有结构类判据值得搬。
- **全部删掉、不建任何结构门**：目录层序与包形会静默漂移，而这两条恰是重构阶段最贵的回归。
- **在同一批里换掉方向门**：方向对，但换门要先证等价，不能与「减负」混成一批；后来作为独立一步落地（配置与判据分工见决定 2）。

锚点：`eslint.config.ts`；`scripts/check-layers.ts`；`scripts/check-package.ts`；`scripts/check-release.ts`；`scripts/lib/check.ts`；`tests/contract/routes.test.ts`；`tests/client/scenario/trash-flows.test.tsx`；`package.json` 的 `scripts.gates`；`docs/development.md` 的「门（自动）」与「界面保真复核门」。