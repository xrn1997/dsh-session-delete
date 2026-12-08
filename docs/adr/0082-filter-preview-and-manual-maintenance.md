# 按条件筛选预览为什么住维护卡、为什么保持纯手动

Status: accepted

针对后台插件积累的未进工作区会话，维护卡新增纯手动的「按条件移入回收站」段：先在服务端按 ID 前缀、标题/子代理显示名与来源范围算出全量命中与聚合读数，用户确认后才进入可恢复的批量移入。段只做手动预览，不挂后台定时器。

## 背景

后台记忆/技能插件会产生大量从不进工作区的会话，侧栏看不见、原有「孤儿会话」也不认；只在归档档内筛选又会漏掉未归档部分。把这些会话一次丢进批量写又会撞通道超时。需要一条“先看见命中、再决定处理”的手动入口；定时自动清理则会把可恢复动作变成无人看守的后台写入。

## 决定

1. **筛选源覆盖全量语料而非仅限归档集**：`POST /filter-preview` 从 `cachedSessionRows(undefined)`（缺缓存时回退 `listSessions` 预筛）读取全量会话，叠加 `archivedSessionIds` 与 `workspaceSessionIds` 标记来源归属，支持 ID 前缀（逗号/换行分隔，末尾 `*`）、标题/子代理显示名关键字、仅未归属工作区（界面默认开启）与仅已归档组合过滤，四维全空回 400 拒绝。ID 前缀按两代宿主写法归一匹配（`session-` 前缀）。
2. **先预览命中并显式确认**：这是 ADR-0072「直接入口即执行」的显式例外，例外边界住 ADR-0072。确认框展示项目分布、总数/体积与前 `FILTER_PREVIEW_LIMIT` 条样本；未截断时允许逐条取消勾选，截断时明示将处理全部命中条数；说明可恢复且移入回收站不会立刻释放磁盘空间；含工作区会话时出醒目警告；执行沿用 `delete` 语义、非危险主按钮。
3. **保持纯手动触发，不加定时清理**：延续 ADR-0021 与 ADR-0008，不挂载后台定时器自动清理或自动彻底删除。issue #12 的“可选定时维护”在 ADR-0082 的评审中被否：后台常驻扫描、无人确认的可恢复写入与误删风险不值得；需要批量时由用户显式预览确认。

## 边界

- 只做移入回收站（目录搬移、可恢复、不碰归档态）；彻底删除释放空间仍走回收站面板的显式确认动作（ADR-0008）。
- 不提供内置硬编码前缀黑名单（如把 `mnemon-*` 写死在插件里），条件由用户显式输入并预览确认。
- 分块执行、慢请求档与 Node 批级预取不住本篇：见 ADR-0083 与 ADR-0085。
- 标题筛选对冷行先补暖再匹配（写回是宿主 fail-soft，**不保证已落盘**）；补暖失败的行仍按批面回退，不把没缓存标题当「没有这个标题」（机制见 ADR-0086）。

## 被否方案

- **定时自动维护规则**：违背 ADR-0021 纯手动原则，增加后台常驻扫描开销与误删风险；issue #12 提出过，ADR 评审明确不采纳。
- **只在归档面板内做前缀筛选**：会漏掉未归档也不属于工作区的后台任务会话，无法一次清干净。

锚点：`src/shared/wire.ts`（`ROUTES.filterPreview` / `FilterPreviewWire`）；`src/shared/id-prefix.ts`（`parseIdPrefixes` / `hasUsableIdPrefix`）；`src/verbs/filter-preview.ts`（`FILTER_PREVIEW_LIMIT` / `filterBodyOf` / `runFilterPreview`）；`src/api/route-table.ts`（`ROUTE_TABLE` 的 `filterPreview` 行）；`src/client/settings/filter-move.tsx`（`FilterMoveSection`）；`src/client/settings/maintenance-settings.tsx`（`MaintenanceSettings`）；`tests/filter-preview.test.ts`；`tests/client/settings/filter-move.test.tsx`；ADR-0008；ADR-0021；ADR-0072；ADR-0085
