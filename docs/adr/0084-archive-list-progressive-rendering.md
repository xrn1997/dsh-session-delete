# 归档清单为什么组内渐进渲染而不是虚拟滚动

Status: accepted

归档集达到数千条时，一次性把全部行挂进 DOM 会拖死交互。归档清单因此按组内窗口渐进渲染：单组默认只画前 `GROUP_PAGE_SIZE = 100` 行，超出时组尾「显示更多」按批扩窗；检索跳转或选中落到窗口外时自动展开并扩到覆盖该行。

## 决定

1. **组内渐进渲染住 `useListSelection`**：`GROUP_PAGE_SIZE = 100` 截断单个未折叠组的渲染行数；`ordered`（键盘导航与 Shift 范围勾选）与真实 DOM 切片对齐，整组勾选与计数仍覆盖全量。组尾「显示更多」按批扩窗。
2. **自动展开只由选中/跳转触发**：`usePanelTab` 在 `activeId` 落到窗口外时调用 `useListSelection` 的 `revealRow`，展开所在组并把窗口扩到覆盖该行，确保检索跳转与列表选中能落焦。
3. **不做虚拟滚动**：保留 `grid` / `rowgroup` / `row` / `aria-activedescendant` 键盘契约与行内失败提示的动态换行；渐进渲染已足以避免数千行一次性进 DOM（ADR-0028）。

## 边界

- 视图状态（折叠集、渲染窗口、拖出的宽度）不跨会话记住；选中行与详情读数随首帧快照跨面板挂载保留（ADR-0048）。
- 组头三态勾选框覆盖整组（含折叠与未渲染行）；范围勾选只跨可见行。
- 不引入第三方虚拟列表库；不改成固定行高。

## 被否方案

- **一次性挂载全部数千行**：首帧与滚动都会卡死，且行内动态内容无法定高。
- **引入虚拟列表库或自写固定行高虚拟滚动**：会破坏 `grid` / `rowgroup` / `aria-activedescendant` 键盘契约、行内失败提示与动态换行；渐进窗口已解决首帧问题，代价只是多点一次「显示更多」。

锚点：`src/client/panel/use-list-selection.ts`（`GROUP_PAGE_SIZE` / `useListSelection` / `revealRow`）；`src/client/panel/use-panel-tab.ts`（`usePanelTab`）；`src/client/panel/session-list.tsx`（`SessionList`）；`tests/client/panel/use-list-selection.test.tsx`；`tests/client/panel/session-list.test.tsx`；`tests/client/panel/archive-pane.test.tsx`；ADR-0028；ADR-0048；ADR-0081