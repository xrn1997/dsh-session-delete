# ADR-0102 — 浏览器半按功能切目录（取代 0079）

Status: accepted

浏览器半的目录从「按层」改成「按功能」：`features/<名>/` 装该功能的组件、局部 hook、局部状态与辅助函数，共用件下沉到 `lib / api / ui / state`。层序判据没有取消，只是从「层」挪到「功能 + 共用层」这本账上。

## 背景

ADR-0079 把浏览器半按层切（`ui / core / widgets / state / write / batch / host / detail / search / settings / panel`），理由是层序可以机器判、接口宽度决定形态。那条裁决在当时是对的：文件平铺到 `ls` 数不清，按层切把「谁能 import 谁」变成可判据的图。

它的代价在任何一次功能改动上都会显形。改「归档档的批量解除」要同时开 `panel/archive-pane.tsx`、`panel/use-archive-panel-controller.ts`、`state/batch-selection-store.ts`、`write/write-seats.ts`、`core/receipt.ts` —— 五个目录，而它们之间只靠文件名前缀（`archive-*`、`use-archive-*`）暗示归属。前缀是隐式命名空间：新文件该进哪一层、名字该带哪个前缀，全靠猜。

## 决定

1. **按功能归堆**：`features/{trash,detail,search,settings,write,batch,host}/`。一个功能的组件、局部 hook、局部状态、辅助函数住在同一个目录里。
2. **共用件下沉**，不属于任何功能：`lib/`（文案、插件 id、上下文、格式化、预取小件）、`api/`（取数通道与回执）、`ui/`（抄来的控件 + 跨功能控件）、`state/`（八份跨槽位现场与脚手架）。
3. **层序判据保留**：`features/*` 之间仍有一条单向顺序（写链 → 批量 → 宿主 → 详情 / 检索 / 设置 → 面板），与共用层一起登记在 `tests/support/client-layers.ts` 的 `CLIENT_TIERS`；层序、同层不横连与「模块只经 `index.ts`」由 ESLint 的 `boundaries/dependencies` 判，`scripts/check-layers.ts` 只判目录成员关系与相对 import 写法。
4. **两种形态不变**：模块（外部只 import 它的 `index.ts`）与库（逐个文件可用），仍按接口宽度定。
5. **文件名不再带功能前缀**：目录已经表达了功能，`features/trash/archive-pane.tsx` 不需要叫 `panel-archive-pane.tsx`。

## 边界

- 不是按 kind 切：不建 `components/` `hooks/` `utils/` —— 那只是把按层切换个名字，功能改动照样要跨目录。
- 共用件的判据是「谁都在用，且不属于任何一个功能」；只有一两个调用点的东西留在功能目录里，不下沉。
- `scene.ts` 仍是唯一 hub，八份现场仍住 `state/`（ADR-0067 不动）。

## 后果

- 改一个功能只看一个目录；新文件归属不用猜。
- 共用层变厚（`lib` / `api` / `ui` / `state` 四层），跨功能的东西必须在那里找到唯一的家——这比散在十个功能目录里好，但需要在 review 时守住「别把功能私有件塞进共用层」。
- 层门从「目录=层」改成「`features/<名>` 也是键」，判据表因此多了七行，判法没变。

## 被否方案

- **保持按层**：功能改动跨 5–6 个目录，文件名前缀当命名空间用。
- **按 kind 切**（components / hooks / utils）：同一功能被撕到三个目录，改一个交互要开三处。
- **共用件塞进某个 feature**：`lib/copy.ts` 被所有功能用，塞进任何一个都制造反向依赖。

锚点：`tests/support/client-layers.ts` 的 `CLIENT_DIRS` / `CLIENT_TIERS`；`scripts/check-layers.ts` 的 `clientDirOf`；`eslint.config.ts` 的 boundaries 元素表；`src/client/features/trash/trash-panel.tsx`；`src/client/api/remote.ts`；`src/client/lib/copy.ts`；`src/client/state/value-store.ts`；`ARCHITECTURE.md` §3；ADR-0079（已被本篇取代）。