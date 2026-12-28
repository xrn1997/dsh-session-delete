# 检索结果按会话组展示与操作

Status: accepted

同一会话可能同时命中标题、会话 ID 和多条正文。分区展示时，用户会在多处看到同一个操作对象。ADR-0117 又在多选时切回过滤后的分组清单，导致摘录消失，范围选择也可能偏离用户看到的顺序。

## 决定

1. 每个会话组只显示一行。按标题、会话 ID、正文首次命中的顺序排列，正文续页补入已有行或追加新行。组根决定操作对象，具体命中决定阅读位置。
2. 单击行或用方向键选择，点 ID 或摘录查看具体会话。宽屏在右侧阅读，窄屏单击下钻。有对应正文时预览命中窗口，否则显示会话详情。双击、在结果行按 `Enter` 或选择「在完整详情中打开」会清空检索并保留目标，主动清空则还原进入前的选中。
3. 行内和阅读区使用普通清单的组级动作，沿用原有的忙态、错误提示和确认流程。命中孩子时提示操作范围。
4. 多选保留检索词和结果，隐藏单条操作，暂停命中预览。点行、摘录、勾选框或按 `Enter`、`Space` 勾选整组，双击不打开详情。批量动作走原有页脚与确认流程。
5. 范围选择与全选按当前显示的结果行计算，遵守「仅看已选」。清空检索回到分组清单，已有勾选跨筛选保留，仍计入批量动作。

## 边界与取舍

- 局部取代 ADR-0117 中的过滤清单切换和范围顺序。普通清单仍使用折叠与渲染窗口决定可见行。检索时用结果顺序驱动同一套勾选状态，避免折叠或窗口上限漏选。
- 按命中逐条勾选会让同一组出现多个操作入口，无法表达只恢复或删除一条消息。保留行内定位入口，父子会话各自的相邻命中仍由服务端按会话提供。
- 只合并已返回的结果。检索通道、扫描预算、游标和写后重跑保持原有语义。

锚点：`src/client/features/search/result-rows.ts` 的 `resultRowsOf`；`src/client/features/trash/panel-tab.tsx` 的 `PanelTabShell`；`src/client/features/trash/use-tab-search.ts` 的 `useTabSearch`；`src/client/features/search/search-results.tsx` 的 `SearchResults`；`src/client/features/trash/use-list-selection.ts` 的 `useListSelection`；`tests/client/features/trash/trash-panel-archive-search.test.tsx`；`tests/integration/client/scenario/search-jump.test.tsx`；ADR-0117（局部取代）；ADR-0074；ADR-0092。
