# 栏目化维护面为什么分「壳 + 内容轨 / 维护轨」两层

Status: accepted

回收站与归档之外，按条件移入、孤儿会话、孤儿附件、投影缓存与可调项也统一收口进主面板「维护」档：壳用一张档注册表，内容轨与维护面各自一套契约，不把维护面塞进内容轨的万能适配器；本篇取代 ADR-0021「维护卡住 `plugins.bundle.config`」的落点决定。

## 背景

现有两档共用 `PanelTabAdapter` / `usePanelTab`（ADR-0065/0092），契约假设每一档都有分组、检索、详情、选择与可撤销动作。维护类栏目没有这些：它们是「未检查 → 检查中 → 有报告 / 为空 → 预览 → 清理中」的手动动作，清理还不可撤销（ADR-0021）。若每栏复制 `archive-pane`，四五栏会把同一套扫描、确认、进度与空态抄四五遍；若给现有适配器加 `hasDetail` / `hasSearch` 之类的布尔，类型差异会退化成运行期分支。

## 决定

1. **壳只认一张档注册表**：`trash-panel.tsx` 的 `tracks` 描述 `{ id, label, count, summary, view, deactivate }`；分段按钮、头部摘要与视图都从这张表画，加一档不再改三处三元表达式。
2. **内容轨保持现有契约**：回收站/归档仍有分组、检索、详情、选择与撤销；两档状态各一份，不合并状态机。
3. **维护面另立一族状态机**：没有做成带布尔开关的通用内容轨，而是泛型段状态机（`use-maintenance-section.ts`：懒检查 / 报告 / 预览 / 确认 / 清理 / 进度 / 失败），各段只交读面、行或缩略图投影、文案与清理动作；不强制详情、检索与分组。落地形态是主面板的单个「维护」档 + 左栏分项导航（ADR-0021），不是每段各占一档。
4. **维护轨沿用 `MaintenanceSectionView` 的语义**：打开栏目不自动扫，点检查才扫；读不到说读不到；「已经不在」是中性提示。
5. **迁移即删除，统一收口主面板**：每迁走一段维护卡，就删对应的设置页组件、hook 与测试；迁完后彻底撤销宿主插件详情页 `plugins.bundle.config` 槽位（取代 ADR-0021 的设置页落点决定，仅继承其纯手动与不自动扫原则），并将 ADR-0043 的可调项自绘表单一并迁入「维护」档左栏底部。附件预览复用 `AttachmentStrip`，不新造图片查看器。

## 边界

- 维护轨不接回收站的写座/撤销链：清理孤儿附件不可恢复，确认与进度语义独立。
- 不把维护面做成带布尔开关的通用内容轨；两族共享的是壳、确认/进度件与空态，不是数据契约。
- 「不可见会话」先定义语义（盘上有而宿主语料没有 / 宿主列表过滤掉）再决定是独立读面还是孤儿会话的筛选视图。
- 栏目数量到四以上时另评窄屏形态（横向滚动 / 溢出菜单），不把分段按钮压到不可读。

## 后果

- 维护面迁进主面板后，宿主插件详情页槽位与设置页维护卡一并删除；落地形态是单个「维护」档 + 泛型段状态机，不是四档独立维护轨。
- 加一档仍是往档注册表加一条 + 一份视图，不是第五份 `archive-pane`；「维护」档内的分项是数据与段视图，不复制整车装配线。
- 宿主插件详情页不再有本插件的槽位；维护动作与可调项都只有一个可见入口（主面板的「维护」档），不再两处并存。

## 被否掉的替代

- **每栏复制 `archive-pane`**：四五栏各 400–500 行生产 + 200–300 行测试，净增 2k 以上。
- **给 `PanelTabAdapter` 加能力布尔**：维护轨没有详情/检索，布尔化会把类型差异变成运行期分支。
- **维护卡与栏目长期并存**：双入口、双测试面，迟早漂。
- **维护轨自动扫**：违背 ADR-0021 的手动口径，打开面板就付全量检查成本。

锚点：`src/client/features/trash/trash-panel.tsx` 的 `TrashPanel` / `tracks`；`src/client/features/trash/panel-tab.tsx`；`src/client/features/trash/use-panel-tab.ts` 的 `usePanelTab`；`src/client/features/settings/maintenance-settings.tsx`；`src/client/features/settings/config-settings.tsx`；`src/client/features/settings/use-maintenance.ts`；`src/client/features/settings/use-maintenance-section.ts`；`tests/client/features/trash/trash-panel.test.tsx`；`tests/integration/client/scenario/maintenance.test.tsx`；ADR-0021（落点已被本篇取代）；ADR-0043；ADR-0065；ADR-0092。
