# 架构与形状

这份文档只回答两件事：**系统分成哪几块、某条语义的主人是谁**。术语在 `CONTEXT.md`；难逆的裁决与被否方案在 `docs/adr/`；用户可见事实在 `README.md`；构建、门与发版在 `docs/development.md`；界面现状在 `docs/ui-spec.md`。代码与测试是最终真相；文档与代码冲突时改文档。

## 设计词

**module**：有 interface 与 implementation 的任何东西。**interface**：调用方要知道的全部（类型、不变量、顺序、错误形状）。**seam**：可以不改这里就换掉行为的位置。**adapter**：满足某个 seam 上 interface 的具体东西。**depth**：interface 上的杠杆；薄 interface 压着一大坨行为 = deep。**leverage**：调用方得到的。**locality**：维护者得到的（改动、bug、验证集中在一处）。

## 1. 双半与通道

```
       浏览器半（宿主前端）                     Node 半（宿主进程）
  src/client 槽位界面 / 面板 / 详情      HTTP/JSON      src/api 路由
  只有视图与可丢弃投影                ──────────▶      src/verbs 删除·恢复·永久删除
                                                        src/trash 清册与附件
                                                        src/log 日志走帧
             ▲
             └── 契约：src/shared/wire.ts（段名 / 请求 / 信封 / 失败码）+ src/shared/apply-values.ts（/apply 成功值）
```

- **通道只有一条**：宿主 `connection` 的 exact Fetch 路由，全部段名注册在 `/api/dsh-session-delete-api/*`；Host / Origin / 浏览器认证归宿主 `/api` bridge（ADR-0033）。没有自建前缀与 fallback；支持面是 web UI 与桌面端。
- **段名只有一张表**（`src/shared/wire.ts` 的 `ROUTES`，每段 `{ path, method, body }`）。二十二段：`/ping`、`/list`、`/detail`、`/empty`、`/orphans`、`/attachment`、`/attachment-orphans`、`/attachment-clean`、`/projection-orphans`、`/projection-clean`、`/archive-list`、`/archive-detail`、`/config`、`/apply`、`/progress`、`/search`、`/archive-search`、`/search-preview`、`/archive-search-preview`、`/filter-preview`、`/row-titles`、`/projection-warm`。检索按语料分行、读面静态声明（回收站两段 `raw`、归档两段 `none`）。
- `/apply` **六个动作**：`delete` / `restore` / `purge` / `count` / `orphan-clean` / `unarchive`；`count` 是纯读，其余五个是写动作。
- **一组 id 进、逐条结果出**：单条就是长度为 1 的批量。
- **状态语义**：请求体不对 → 400 + 信封（字段闸由 `defineRoute` 从段名表派生，分发边界只过一次）；路径/方法不在路由声明内 → 宿主在 handler 之前回 404；401/403 是宿主鉴权；操作失败回 200 + 信封（浏览器半先解信封再看状态）。信封形状 `{ok:true,value}` / `{ok:false,error:{code,message,details?}}`。
- **浏览器半不许 import 任何 `@deepseek-ai/*`**（type-only 也不留）：要用的控件按官方处方抄进 `src/client/ui/*`（类名 `sd-` 前缀、配色走 token）。宿主类型面用本地窄镜像，不装宿主类型包。
- **生效**：浏览器半靠宿主 HMR；Node 半必须重启宿主。

## 2. Node 半的分层与依赖方向

```
domain/   零依赖纯部件（会话闭包、bare 归一、有界并发调度）
  ▲
ports/    端口与宿主窄镜像（HostPort 五角色 / FsPort / Presence / Attachments / agent-handles）
  ▲
trash/ · log/   领域部件（条目、清册与对账、组、附件、投影缓存、日志走帧）
  ▲
verbs/    动词（删除 / 恢复 / 永久删除 / 批量 / 在场 / 维护）
  ▲
api/      路由声明、dispatch、行投影
  ▲
index.ts  组合根：装配 + exact Fetch 注册
```

- **依赖面只有组合根装一次**：`src/deps.ts` 的 `CoreDeps` 是 fs / host / ledger / home / presence / config 六项；各动词只拿自己用得到的切片，路由行声明切片（ADR-0032）。
- **`verbs` 不 import `api`**；`domain` 不 import 仓内模块；`ports` 不反向 import `trash`。**这张图是判据不是约定**：方向与「值 import 才成边」的无环由 `tests/dependency-direction.test.ts` 钉住（判据与例外见本文 §5）。
- **宿主端口按角色切五片**（身份与归属 / 在场通告 / 会话语料 / 投影缓存 / 单条补暖），适配只由 `createHostPort` 提供；动词只拿 `HostCorePort`（含补暖面），在场能力由 `CoreDeps.presence` 给。
- **语料缺席是显式的**：可缺席读面交 `CorpusRead<T> = {available:true,value} | {available:false}`；缺席之后怎么办归调用方。
- **失败措辞是横切词汇**，家在 `src/errors.ts`；码住 `src/shared/wire.ts`。
- **配置只有一个家**：`src/config.ts` 的默认值、归一与本地 Standard Schema；`apply` 归一后作为 `CoreDeps.config` 注入。
- **`/apply` 值形状只声明一次**：`src/shared/apply-values.ts` 三族 schema（清册行 / 聚合回执 / 数字），`src/shared/wire.ts` 的类型与运行期判形都从它派生；`src/shared/value-schema.ts` 是那枚极小 DSL。

## 3. 浏览器半

- **目录分两种形态、一张层序**：**模块**（外部只 import 它的 `index.ts`）与**库**（逐个文件可用）。根目录只剩两个文件：注册处 `src/client/index.tsx` 与场景 hub `src/client/scene.ts`。

  ```
  ui/        抄来的控件库（每条照官方明文，见 src/client/ui/ui.css 头注）        库
  core/      基础层：文案 / 通道 / 取数地址 / 回执 / value store / 账本 / 宿主窄镜像   库
  widgets/   跨模块控件库：附件条、确认框壳、通知、回收站视图词汇                  库
  state/     跨槽位现场的下半：store 与自由函数（场景 seam，ADR-0067）              库
  write/     写链：七个写入座位 + busy 闸 + 进度 + 撤销横幅 + 删除动作宿主       模块
  batch/     批量的呈现件（浮条 / 勾选控件 / 菜单行）                              模块
  host/      宿主接线：条目包装件、会话菜单两行、归档旁路观察、活体窄面             模块
  detail/    详情：壳与块、读路与分页、提问轨、子会话段                           模块
  search/    检索：状态机与四件视图                                              模块
  settings/  设置页：可调项表单 + 维护卡                                         模块
  panel/     面板：骨架、两档装配线、清单 DOM/键盘、选择面、控制器、详情适配器、拖放   模块
  ```

- **层序只向下**：值 import 只许从上层指向下层（上图自上而下即由内到外）；值 import 同层之间不互相 import（两条同层边说不清谁先谁后，真要拉关系就下沉一层）。`src/client/scene.ts` 是唯一 hub：八份现场都在 `state/`，与它互相 import（ADR-0067），注册处只向外装配。**浏览器半只许跨半 import `src/shared/` 的契约**，不碰 Node 半（ADR-0079 记了为什么按层切、为什么不按功能切）。
- **目录登记单源**：目录名 / 形态 / 层序住 `tests/support/client-layers.ts`；`tests/dependency-direction.test.ts` 拿它判方向，本节的目录表由文档门与它对账（加目录、改层序、换形态三处会一起响）。
- **`panel/` 内部不再分目录**：按前缀分四组——骨架（`panel-tab` / `use-panel-tab` / `trash-panel` / `view-switches`）、清单（`session-list` / `trash-nav` / `trash-entry` / `drop-machine` / `trash-drop` / `use-panel-list-*` / `use-list-selection` / `use-panel-selection` / `use-column-resize` / `use-panel-width`）、两档（`trash-tab` / `archive-pane` / `*-detail` / `detail-pane` / `trash-confirm` / `use-panel-child-view`）、数据与接线（`use-*-query` / `use-*-panel-controller` / `use-panel-detail-core` / `use-tab-search`）。内部簇间边是双向的，再切会成环（ADR-0079）。
- **注册处只有一处**：`src/client/index.tsx` 的贡献表 + 一个注册循环；会话菜单两行与两个 icon key 是唯一例外（`src/client/host/context-menu-actions.tsx`，ADR-0059）。槽位只挂官方已声明的；每条贡献经 `src/client/host/guard.tsx` 的 `withErrorBoundary` 包一次（边界本体住 `src/client/ui/ErrorBoundary.tsx`，场景实例在同一层进子树）。
- **通道探测决定入口**：注册前先探 `/ping`，打不通就一个入口都不注册（ADR-0033）；失败原因留 console。
- **场景 seam**：`src/client/scene.ts` 的 `ClientScene` 聚合八份跨槽位现场。注册面在激活期安装一份；各贡献经 `ClientSceneProvider` 读同一实例；未安装即抛错（ADR-0067）。八份现场全在 `src/client/state/*`（含删除动作现场 `src/client/state/delete-action.ts`），仍导出自由函数，委托进程场景的实例。
- **失效 → 重读一条实现**：`src/client/core/use-gated-refresh.ts` 的 `useGatedRefresh` 管修订到达、active / demand 两道门、合并窗与单飞；显式重读可经 `markConsumed` 消费当拍修订，免补发第二趟。**一次清单读的落地**也一条：`src/client/panel/use-panel-list-read.ts` 的 `usePanelListRead`（latest-wins、挂载归属、三态 + 缺席、首帧初值）。
- **档的装配线一条**：`src/client/panel/use-panel-tab.ts` 的 `usePanelTab` 把清单读数 → 分组 → 选择面 → 控制器 → 键盘 → 预取 → 详情帧接成一份，两档差异全交 `PanelTabAdapter` 与本档的 `controller.nav`；四格版面住 `src/client/panel/panel-tab.tsx`；**两台控制器的共有面**（详情读路 / 孩子收口 / 分页守卫 / 预取）住 `src/client/panel/use-panel-detail-core.ts` 的 `usePanelDetailCore`，两档仍各 `{ ...core, ...本档 }`；两档状态仍各一份（ADR-0060 第 4 条、ADR-0065）。
- **检索态的接线一条**：`src/client/panel/use-tab-search.ts` 的 `useTabSearch` 管检索取数、结果行收口、选中与预览、命中跳转、孩子命中链路与还原点（`use-search-view.ts` 的 `SearchRestorePoint`）；两档只交本档不同的事实，面板壳只做还原点的跨卸载持久化（ADR-0092）。
- **孩子视图的收口一条**：`src/client/panel/use-panel-child-view.ts` 的 `usePanelChildView` 管收尾顺序、返回两程与 `DetailNav` 装配；孩子怎么找、主体怎么投影归各档（ADR-0055 单级）。
- **详情读路一条**：`src/client/detail/use-detail-reader.ts` 的 `useDetailReader` 管账本、在飞、失败、保持与分页；右缘提问轨住 `src/client/detail/prompt-rail.tsx` 与 `src/client/detail/use-prompt-rail.ts`。
- **写链一条**：`src/client/write/write-seats.ts` 七个写入座位共用一条 `apply → 解信封 → 回执摘要 → settlement → refresh` 生命周期；闸住 `src/client/write/busy-gate.ts`。
- **维护卡**：状态机住 `src/client/settings/use-maintenance-section.ts`，远程与拼句住 `src/client/settings/use-maintenance.ts`；孤儿三段与按条件移入都只有手动触发（ADR-0021 / ADR-0082）。
- **跨槽位协议**：撤销现场住 `src/client/state/undo-notices.ts`（呈现 `undo-toast.tsx`）；主视图收尾住 `src/client/state/main-view.ts`；首帧快照住 `src/client/state/trash-snapshot.ts`；宿主行登记住 `src/client/state/host-rows.ts`。
- **文案**住 `src/client/core/copy.ts`；渠道错误原文（`core/remote.ts` / `core/receipt.ts`）是固定中文，不随 locale。

## 4. 唯一主人清单

某条语义「该去哪改」的对照表。**这是唯一一份主人清单**；`CONTEXT.md` 只定义词。

### 4.1 契约与通道

| 语义 | 唯一主人 |
| --- | --- |
| 段名 / 请求字段组 / 请求与信封类型 / 失败码 / 信封判形 `isRemoteResult` / 回收站目录名 | `src/shared/wire.ts` |
| `/apply` 动作索引（规范动作序 / 静态纯度 / 慢请求档）与成功值形状 | `src/shared/apply-actions.ts` 的 `APPLY_ACTIONS` / `APPLY_ACTION_INDEX`；值形状住 `src/shared/apply-values.ts` 的 `APPLY_VALUE_SCHEMAS` |
| 值形状 DSL（`check` + `Infer` / `object` / `union` / `arrayOf`） | `src/shared/value-schema.ts` |
| 线上**行形状**的 schema 声明（清单行 / 归档行 / 归档子会话 / 归档列表） | `src/shared/wire-values.ts` |
| 浏览器半取数（信封解析 / 401·403 原文 / 网络失败归一 / 单次往返超时 / 探测） | `src/client/core/remote.ts` 的 `SessionDeleteRemote` |
| 取数地址的挂载点 | `src/client/core/api-base.ts` 的 `apiPath` |
| 写回执的读法与摘要 | `src/client/core/receipt.ts` 的 `summarizeReceipt` |
| 纯度 / 读面 / body 预读 / 字段解析 / 同源取数闸 / deps 切片 | `src/api/route-table.ts` |
| 段名到 exact Fetch 的投影与 wire 机制 | `src/api/connection-route.ts` |
| 失败码措辞与回滚失败合并 | `src/errors.ts` + `src/remote/map-error.ts` |

### 4.2 Node 半

| 语义 | 唯一主人 |
| --- | --- |
| 依赖面（`CoreDeps` 六项与各动词切片） | `src/deps.ts` |
| 宿主身份与归属 / 在场通告 / 会话语料 / 投影缓存与单条补暖五角色 | `src/ports/host-port.ts` |
| agent handle 捕获 / 附件读取窄镜像 / 盘与路径适配 / 数据根 | `src/ports/agent-handles.ts` · `src/ports/attachments-port.ts` · `src/ports/fs-port.ts` · `src/ports/home.ts` |
| 项目目录编码 / 会话目录段编解码 | `src/shared/project-key.ts` · `src/shared/session-path.ts` |
| 条目显示名次序（两半共用） | `src/shared/display-name.ts` 的 `preferredNameOf` |
| ID 前缀筛选规则（解析与可用判据） | `src/shared/id-prefix.ts` 的 `parseIdPrefixes` / `hasUsableIdPrefix` |
| 条目 id / 回收站根路径闸 / 清册读写介质（单条记录 + 批量 chunk 记录 + **双向**批内缓冲：批加与批摘共用一次落盘、已落盘段 id 交回调用方补通告） / 与目录对账 / storage 域绑定 | `src/trash/entry.ts`（`trashDirOf` / `trashRootOf`）· `src/trash/manifest.ts` · `src/trash/ledger.ts` · `src/trash/reconcile.ts` · `src/trash/storage-manifest.ts` |
| 组语义 / 收缩视图 / 会话闭包 | `src/trash/groups.ts` · `src/trash/shrinking-view.ts` · `src/domain/closure.ts` |
| 一批的循环与逐条信封 / 批执行形态（预裁决 → 波次并发 → 第二波补跑） / 同批已带走集 | `src/verbs/batch.ts` · `src/verbs/batch-carried.ts` |
| 清空回收站的批驱动（`/empty` 的驱动序与失败面） | `src/verbs/empty-batch.ts` |
| 写入进度记录与步骤 tick 面 | `src/verbs/write-progress.ts` |
| 成员移动步骤与组回滚 / 离场归位通告 | `src/verbs/member-journal.ts` · `src/verbs/move-group.ts` · `src/verbs/member-presence.ts` |
| 会话目录搬移与瞬态占用重试 | `src/verbs/move-directory.ts` |
| 活体准入判据 | `src/verbs/live-admission.ts` 的 `assertNoLive` |
| 永久删除的计划与执行 / 清册作用域（purge 拿目标） | `src/verbs/permanent-removal.ts` · `src/verbs/trash-scope.ts` |
| 附件内容块、引用扫描（有界并发）、独占计划与复核、孤儿扫描 | `src/trash/attachments.ts` |
| 读一条回收站日志（目录 → 挑代 → 上限 → 整本读，三态结果） | `src/trash/log-read.ts` 的 `readTrashLog` |
| 孤儿投影缓存的判据与清理、逐会话缓存收尾 | `src/trash/projection-cache.ts` |
| 无主子会话扫描与分组 | `src/verbs/orphan-subagents.ts` |
| 按条件筛选预览（标题关键字 / 来源范围与编排） | `src/verbs/filter-preview.ts`；前缀规则住 `src/shared/id-prefix.ts` |
| 会话日志选代与走帧 / 整本读取上限 | `src/log/session-log.ts` · `src/log/zstd-frames.ts` |
| 详情块投影、工具配对、分页与子会话摘要 | `src/trash/detail.ts` · `src/trash/display-name.ts` · `src/trash/subagent-summary.ts` |
| 检索扫描与分页驱动（两档共用一条状态机；首页读语料、续页只验**语料身份**）/ 匹配与开窗纯函数 / 参与检索的文本边界 | `src/verbs/search.ts` · `src/trash/search-text.ts` · `src/trash/search-corpus.ts` |
| 正文文字抽取（用户 / 系统 / 压缩块 / 工具结果与检索语料共用一份；助手块按段建块另有切法） | `src/trash/content-text.ts` 的 `contentText` |
| 检索四段的读面分行（回收站 `raw` / 归档 `none`）与请求面（查询串 / 游标 / 寻址键的语义校验） | `src/api/route-table.ts` 的四个检索行 · `src/api/search.ts` 的 `searchBodyOf` / `searchPreviewBodyOf` |
| 归档单条详情读路 / 归档列表投影 / 清册行投影 / 工作区组序投影 | `src/trash/archive-detail.ts` · `src/api/archive-rows.ts` · `src/api/trash-rows.ts` · `src/api/project-ranks.ts` |
| 行读数装配、单趟缓存折行、冷行补暖引擎（`coldFillProjectionRows` / `COLD_FILL_CONCURRENCY`） | `src/trash/session-rows.ts` |
| 有界并发调度原语（跨层共用：行读数 / 盘上测量 / 批执行 / 检索 / 引用扫描） | `src/domain/map-limit.ts` 的 `mapLimit` |
| 窗口补读与全量补暖两段的请求面 / 游标 / 单请求预算 / 路由行 | `src/api/row-titles.ts` · `src/verbs/projection-warm.ts` · `src/api/route-table.ts` 的 `rowTitles` / `projectionWarm` |
| 附件二进制读取与下载头 | `src/api/attachment.ts` |
| 可调项默认值 / 归一 / Schema / 读写段 | `src/config.ts` · `src/verbs/config.ts` |

### 4.3 浏览器半

| 语义 | 唯一主人 |
| --- | --- |
| 槽位贡献与注册（含会话菜单例外）/ 错误边界包装 | `src/client/index.tsx` · `src/client/host/context-menu-actions.tsx` · `src/client/host/guard.tsx` · `src/client/ui/ErrorBoundary.tsx` |
| 场景与八个现场 | `src/client/scene.ts` |
| 跨槽位现场脚手架（值 store / latest-wins / `useLatest`） | `src/client/core/value-store.ts` |
| 面板骨架与两档互斥 / 档的装配线 / 四格版面 / 两档视图 / 视图开关与排序开关（图标语义；行尾 / 检索框右侧） | `src/client/panel/trash-panel.tsx` · `src/client/panel/use-panel-tab.ts` · `src/client/panel/panel-tab.tsx` · `src/client/panel/trash-tab.tsx` · `src/client/panel/archive-pane.tsx` · `src/client/panel/view-switches.tsx` |
| 清单读生命周期 / 失效节奏 | `src/client/panel/use-panel-list-read.ts` · `src/client/core/use-gated-refresh.ts` |
| 清单分组、平铺与组间顺序 | `src/client/widgets/trash-view.ts` 的 `groupByProject` / `groupByTime` / `groupRows` / `nextListSortMode` |
| 失效通告台（回收站 / 归档各自的修订号） | `src/client/state/trash-store.ts` · `src/client/state/archive-store.ts` |
| 两档控制器 / 共有面（详情读路 · 孩子收口 · 分页守卫 · 预取） | `src/client/panel/use-trash-panel-controller.ts` · `src/client/panel/use-archive-panel-controller.ts` · `src/client/panel/use-panel-detail-core.ts` |
| 检索态（接线 / 状态机 / 选中与预览状态机 / 检索框 / 结果视图 / 命中预览 / 高亮切片） | `src/client/panel/use-tab-search.ts` · `src/client/search/use-search.ts` · `src/client/search/use-search-view.ts` · `src/client/search/search-box.tsx` · `src/client/search/search-results.tsx` · `src/client/search/search-preview.tsx` · `src/client/search/search-text.tsx` |
| 检索跳转落点（命中块对齐 / 更早一页提示 / 补页重试） | `src/client/detail/session-detail.tsx` 的 `DetailJump` 与跳转 effect |
| 孩子视图收口（收尾顺序 / 返回两程 / 导航面） | `src/client/panel/use-panel-child-view.ts` |
| 选中面 / 选择面（含组内渐进渲染窗口）/ 批量选中集与整行点击守卫 | `src/client/panel/use-panel-selection.ts` · `src/client/panel/use-list-selection.ts` · `src/client/state/batch-selection-store.ts` · `src/client/batch/batch-pick.ts` |
| 移入回收站动作 / 批量移入回收站呈现（请求现场 / 动作宿主 / 浮条 / 勾选控件 / 多选与移入回收站两种菜单行） | `src/client/state/delete-action.ts` · `src/client/write/delete-action-host.tsx` · `src/client/batch/batch-bar.tsx` · `src/client/batch/batch-select.tsx` · `src/client/batch/batch-menu-item.tsx` · `src/client/batch/delete-menu-item.tsx` |
| 宿主行可见登记（行组件挂载登记，渲染侧只读快照） | `src/client/state/host-rows.ts` |
| 拖放投放目标 / 拖放判定 / 状态机 | `src/client/panel/trash-entry.tsx` · `src/client/panel/trash-drop.ts` · `src/client/panel/drop-machine.ts` |
| 清单 DOM / 键盘契约 / 顶层浮层名单 | `src/client/panel/session-list.tsx` · `src/client/panel/trash-nav.ts` · `src/client/ui/top-layer.ts` |
| 浮层翻转与夹边数学（Tooltip / 拖放胶囊共用一份） | `src/client/ui/anchor-fit.ts` |
| `inert` 跨代写法（React 18 / 19 共用） | `src/client/ui/inert.ts` 的 `inertProps` |
| 详情壳（状态壳 / 信息表 / 计量行 / 分页工具栏）/ 详情读路 / 详情帧 / 子会话段 | `src/client/detail/session-detail.tsx` · `src/client/detail/use-detail-reader.ts` · `src/client/detail/use-detail-frame.ts` · `src/client/detail/subagent-section.tsx` |
| 详情正文的块视图词汇（哪些块算过程内容 / 连续过程块怎么收组） | `src/client/detail/detail-blocks.ts` |
| 详情正文的块渲染（用户 / 助手 / 折叠块）与工作步骤四档展开 | `src/client/detail/block-render.tsx` |
| 详情版面常量（外壳 / 标题行 / 信息表 / 正文块与折叠头 / 工具行） | `src/client/detail/detail-style.ts` |
| 详情文字与时间读法（时间戳降级 / 活跃跨度 / 块摘要 / 注入来源标签 / 工具状态词） | `src/client/detail/detail-text.ts` |
| 提问轨（画 + 补页落位） | `src/client/detail/prompt-rail.tsx` · `src/client/detail/use-prompt-rail.ts` |
| 首帧快照与详情账本 | `src/client/state/trash-snapshot.ts` · `src/client/core/detail-ledger.ts` |
| 写链 / busy 生命周期 | `src/client/write/write-seats.ts` · `src/client/write/busy-gate.ts` |
| 进度轮询 / 写身份认领 / 进度行 | `src/client/write/use-write-progress.ts` · `src/client/write/write-progress.tsx` |
| 撤销现场与呈现 | `src/client/state/undo-notices.ts` · `src/client/write/undo-toast.tsx` |
| 主视图收尾 / 重开等待 | `src/client/state/main-view.ts` · `src/client/state/pending-open.ts` |
| 维护状态机 / 远程 glue / 呈现 / 按条件筛选批量移入 / 补暖投影缓存 | `src/client/settings/use-maintenance-section.ts` · `src/client/settings/use-maintenance.ts` · `src/client/settings/maintenance-settings.tsx` · `src/client/settings/orphan-maintenance.tsx` · `src/client/settings/orphan-confirm.tsx` · `src/client/settings/filter-move.tsx` · `src/client/settings/use-projection-warm.ts` |
| 归档窗口补读（补丁表只填空格 / 一块在飞 / 同 id 只问一次） | `src/client/panel/archive-titles.ts` · `src/client/panel/use-archive-fill.ts` |
| 可调项表单 | `src/client/settings/config-settings.tsx` |
| 客户端文案 / 抄来的控件与来源表 | `src/client/core/copy.ts` · `src/client/ui/ui.css` |

### 4.4 文档

| 语义 | 唯一主人 |
| --- | --- |
| 现行界面规格 | `docs/ui-spec.md`；像素、断点与文案键的唯一定义在 `src/client/` 与 `tests/client/` |

## 5. seam：可测性怎么落

- **路由层是纯构造器**：`createDispatcher(deps)` 与 `registerConnectionRoutes` 不依赖 Cordis；`tests/api.test.ts` 钉每一段的 method / 形状 / 信封 / 失败码。
- **动词层走记录型世界**：`tests/support/world.ts` 用声明式读数描述盘与宿主，并按发生顺序记调用。
- **领域纯函数直接喂结构**：`src/trash/groups.ts`、`src/trash/reconcile.ts`、`src/trash/entry.ts`、`src/shared/wire.ts` 各有一条不起服务的钉子。
- **宿主端口用本地窄镜像 + 假 adapter**：`tests/host-roles.test.ts`、`tests/ports.test.ts`、`tests/support/fake-deps.ts`。
- **客户端是假 adapter 驱动真实组件**：测试按读者分的依赖束注入，不是渲染快照；场景每例换新（`tests/client/support/setup.ts`）。
- **依赖方向是机器门**：`tests/dependency-direction.test.ts` 把本文 §2 的层间方向、值依赖图无环（`import type` 擦除后不算边；`src/client/scene.ts` 是唯一登记的环——八个现场模块与它互相 import 是场景 seam 的形态，ADR-0067）、本文 §3 的层序与子目录边界、模块入口的公开面收成会红的判据。目录名 / 形态 / 层序单源在 `tests/support/client-layers.ts`，本文 §3 的目录表由文档门与它对账；模块入口导出的每个名字都必须有模块外的消费者。
- **动作索引由矩阵测试双向核对**：`tests/apply-actions-matrix.test.ts` 枚举动作 × 纯度 / 值形 / 慢档 / 回执 / 座位；值形状本身只有 `src/shared/apply-values.ts` 一份。

## 6. 数据与生命周期

- 运行时数据全住数据根（`$DSH_HOME/`，默认 `~/.dsh/`）：会话 `sessions/<项目目录>/<会话目录>/`，回收站 `session-trash/<条目 id>/` 与清册（宿主 storage 域）。**回收站必须与 `sessions/` 同卷**（搬移靠 `rename`）。
- `session-trash/` 是唯一需要手动动的地方：真相读（`list()`）先与目录对账；纯读面与投影缓存清理只读 `raw()`。
- **清册只记文件里真有的事实**；随盘上随时变的数（还剩几个孩子、这次释放多少）现算现给。
- **移入回收站可恢复，永久删除需确认**：移入回收站不自动过期、直接入口即执行（不弹确认框）；维护卡「按条件移入回收站」先预览、确认后分块执行（ADR-0082）。永久删除只有三条路：purge、清空回收站、无主子会话清理，都要二次确认。
- **有成员在跑 ⇒ 整组拒绝、零副作用**（活体准入）；idle 活体允许移入回收站。
- **回收站与归档解耦**（ADR-0008）：移入回收站不调 `archiveSession`；`unarchive` 是用户显式动作（ADR-0060）。工作区账本缺席不是恢复失败，归入未分组；`sessions/<projectDir>` 不在是硬拒绝。
- **维护只走手动**：`/orphans`、`/attachment-orphans`、`/projection-orphans` 与各自的 clean 段都只由插件设置页维护卡发起（ADR-0021）。
- **会话日志是多帧 zstd**：只读版本号最大的那代，绝不拼代。
- **附件库在 `$DSH_HOME/attachments/v1`**：永久删除只清被删会话独占的图片副本；共享副本与源文件保留；删前复核（ADR-0041）。
