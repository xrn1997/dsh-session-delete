# 浏览器半为什么按层切目录、目录为什么只有模块与库两种形态

Status: superseded by 0102

浏览器半曾经把全部文件平铺在 `src/client` 下，导航靠文件名前缀与主人清单表；文件多到 `ls` 一眼数不清后先失效。决定按**层**切目录（不按功能）、每个目录只许两种形态（模块 / 库），层序由机器门钉住、目录表由文档门对账。

## 背景

- 平铺靠三件替代物撑着：文件名前缀（`use-*`、`trash-*` 那一族…）、`docs/architecture.md` §4.3 的路径主人表、测试与源文件同名的映射。到那时这三件都开始打滑。
- 当时有两个显然的切法。**按功能**切（`trash/` `archive/` `batch/` `write/`…）量过：模块级依赖立刻成环——`write ↔ state`（写链随写更新现场、现场又调写链）、`panel ↔ trash`（档位视图用控制器、控制器又用档位装配线）、`host ↔ batch`（菜单行注册与批量呈现互相取）。**按 kind** 切（`hooks/` `components/` `stores/`）会把每个功能劈成四份，`docs/architecture.md` §4.3 那张「语义 → 文件」表反而读不了。
- 反过来按层切，依赖天然单向：越靠下的层越不认识上层。这是唯一一种「目录形状本身就是约束」的切法。

## 决定

1. **目录 = 层，层序只向下**：`ui` → `core` → `widgets` → `state` → `write` → `batch` → `host` → `detail` / `search` / `settings` → `panel`。值 import 只许指向更低的层；值 import 同层之间不互相 import（两条同层边说不清谁先谁后，真要拉关系就下沉一层）。根目录只剩组合根 `src/client/index.tsx` 与场景 hub `src/client/scene.ts`（hub 与现场模块互相 import 是 ADR-0067 的形态，层序判据对它豁免）。
2. **目录只有两种形态**：**模块**（外部只 import 它的 `index.ts`）与**库**（逐个文件可用）。判据是接口宽度而不是名字：入边窄、有一个自然的组合面（`panel` 的入口只有两颗组件、`settings` 只有一个 `SettingsCards`）就是模块；被大量文件按需取独立符号（`ui` 的控件、`core` 的文案与通道）就是库。
3. **场景现场是库不是模块**：跨槽位现场彼此独立、外部按需取许多符号（工厂、自由函数、订阅 hook）。给它们套一个入口只会得到一个巨型 barrel——那是把名字搬进另一个文件，不是边界。
4. **拆分的边界随语义走，不随目录好看**：删除动作的**请求现场**归 `state/`（与其余现场同形），**动作宿主**归 `write/`（它跑写链）；「一条待移入回收站的会话」这个形状归选中集（`state/batch-selection-store.ts` 的 `PickItem`），写链向下 import 它。一处文件横跨两层时按语义拆开，而不是给它找个「差不多」的层塞进去。
5. **层清单单源**：目录名、形态、层序住 `tests/support/client-layers.ts`；依赖门拿它当判据，文档门拿它给 `docs/architecture.md` §3 的目录表对账。新开目录改一处，两处同时响。

## 边界

- 这只回答**浏览器半内部怎么切**。Node 半的分层（ADR-0007 / ADR-0019 / ADR-0032 那一族）不动，两半之间的契约仍只住 `src/shared/`。
- **不追求「每个功能一个目录」**：`panel/` 就是整块屏幕，内部再切会成环（下面「被否掉的替代」第 5 条），这一整屏的文件留在同一层是有意的。
- 不把大文件当架构问题：`core/copy.ts` 是单份文案数据表、`panel/trash-tab.tsx` 是单视图——文件内聚是另一类工作，切文件不改变层与边界。

## 被否掉的替代

- **按功能切目录**：模块级值依赖成环。快照要取详情账本（`state/trash-snapshot.ts` → 详情账本）；按功能切时账本归 `detail/`，于是 `detail/index → use-trash-detail-reader → trash-snapshot → detail/index` 绕回起点。层序切法把账本下沉到 `core/detail-ledger.ts`，环才断开。
- **按 kind 切**（`hooks/` / `components/` / `stores/`）：功能被劈到四个目录里，主人清单按语义查表时每一行都要跨四个目录找人。
- **继续平铺 + 前缀约定**：前缀是软目录，文件多到 `ls` 一眼数不清后，`ls` 与「新文件该放哪」都退化；而前缀与主人清单是两份会漂的索引。
- **把 `ui/` 与 `state/` 也做成模块**：宽接口套入口只是把符号搬进一个文件，边界没有变窄，反而多一处要同步的出口。
- **继续拆 `panel/`**：内部簇间边是双向的（list→shell、shell→tabs、tabs→shell、data→tabs…），任何切法要么成环，要么把循环 import 藏进子目录。

## 锚点

锚点：`tests/support/client-layers.ts` 的 `CLIENT_DIRS` / `CLIENT_TIERS` / `CLIENT_DIR_ORDER`；`tests/dependency-direction.test.ts` 的客户端分层判据；`docs/architecture.md` §3 的目录表与层序；`src/client/index.tsx`；`src/client/scene.ts`；`src/client/state/delete-action.ts`；`src/client/write/delete-action-host.tsx`；ADR-0066；ADR-0067。
