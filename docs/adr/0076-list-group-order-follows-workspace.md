# ADR-0076 — 清单的组间顺序跟工作区顺序，不跟组内事件

Status: accepted

回收站与归档清单原先按「组内最新一条」给组排序，于是彻底删除组里最新那条、或恢复 / 归档 / 解除归档任何一条，整组都会在清单里换位；宽档在选中行被收走后自动接住新清单第一条，右栏会跟着跳到另一个项目。文件夹是地点、删除与归档是事件，决定改为：组间顺序只跟宿主工作区的持久显示顺序，事件时间只决定组内次序。

## 决定

1. **组间顺序 = 宿主工作区显示顺序。** `workspaceRegistry.list()` 的顺序是宿主持久的手动显示顺序（新工作区前插、重排只经显式动作），经 `HostIdentityPort.projectOrder()` 投影成项目目录名序列，行上以 `projectRank` 这份可选只读数过线。Node 只交这份事实，排序判据仍住浏览器半的 `groupByProject`。
2. **没有序位的组有一个固定去处。** 项目当前不在账本里（未挂账的存量、目录编码撞车）的组排在有顺序的组之后，同桶按 `projectDir` 码点序；「未分组」永远沉底，这是既有语义（`CONTEXT.md` 的「未分组」），不是新例外。
3. **组内仍按事件时间倒序，两档同一条。** 回收站按 `deletedAt`、归档按 `updatedAt`；新条目只在组内置顶，组不上浮。只改回收站会让归档档继续在归档 / 解除归档时换位。
4. **序位缺席不拿 0 冒充。** `projectRank` 缺席 = 这个项目没有当前位置；它随工作区重排而变，所以现算现给、不落清册（落盘会在下一次重排后变成假话）。

## 被否方案

- **按项目名排序**：稳定，但会成为与侧栏对不上的第二套空间顺序，用户得记两次。
- **客户端记住上一次的位置**：只在当前挂载里不跳，刷新 / 重开 / 两个窗口就漂，且没法解释「它为什么在上面」。
- **让 Node 半排序**：视图排序是浏览器半的语义（ADR-0074 的边界）；Node 只交顺序事实，分组与比较仍住一处。
- **序位落清册**：见决定 4。
- **浏览器半直接读 `ctx.workspaces`**：第二条宿主客户端依赖与缺席回退；取数通道已有自己的 exact Fetch 面（ADR-0033）。

## 边界

- 工作区被删 ⇒ 它的组归「未分组」并沉底：既有行为，本次不改。
- 工作区重排 / 新建后，清单要等下一次读才换序：不为排序新增工作区修订订阅。
- 检索结果顺序不变（回收站按清册原序、归档按归档集原序，ADR-0091）。
- 新删除的条目可能不在视野（组在清单下方）：本轮只靠撤销横幅，不做自动滚动 / 高亮。
- **顺序读不出就整档 io**（`registry.list()` 抛错照抛），不静默换一种排法；`projectDir` 的键期望 `workspace.path` 与 session header cwd 是同一套 canonical 拼写（符号链接 / 大小写不一致时该组表现为「无声位」并排进无位桶，不是 0 序位）。

## 后果

- 行类型多一格可选读数（`TrashRowWire` / `ArchiveRowWire`），宿主端口多一条只读方法，两档清单装配共用一张 `projectDir → rank` 表。
- 组间顺序不再提供「最近删除的项目在最上面」这条线索：换来的是清单不会因为一次彻底删除或恢复而重排。

锚点：`src/ports/host-port.ts` 的 `projectOrder`；`src/api/project-ranks.ts` 的 `projectRankTableOf`；`src/api/trash-rows.ts` 的 `toWire`；`src/client/widgets/trash-view.ts` 的 `groupByProject`；`src/client/panel/trash-tab.tsx` 的 `TRASH_TAB_ADAPTER`；`src/client/panel/archive-pane.tsx` 的 `ARCHIVE_TAB_ADAPTER`；`tests/client/widgets/trash-view.test.ts`；`docs/ui-spec.md` §3；`ADR-0074`。
