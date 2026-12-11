# 架构

这份文档只画模块关系与核心数据流。术语择要在文末；用户怎么装用见 `README.md`；构建、门与真机验证见 `AGENTS.md`；为什么这么定见 `docs/adr/`。代码与测试是最终真相，文档与代码冲突时改文档。

## 1. 双半与通道

```
浏览器半（宿主前端）                    HTTP/JSON                Node 半（宿主进程）
src/client                      ───────────────────▶    src/server
  槽位界面 / 面板 / 详情          exact Fetch 路由           routes / services / adapters
  只有视图与可丢弃投影            /api/dsh-session-delete-api/*
             ▲
             └─ 契约：src/shared/routes.ts（段名 / 方法 / 请求体 schema）
                      src/shared/wire.ts（信封 / 失败码 / 响应判形）
                      src/shared/apply-values.ts（zod 值形状）
```

- 通道只有一条：宿主 `connection` 的 exact Fetch 路由，全部段名注册在 `/api/dsh-session-delete-api/*`；Host / Origin / 浏览器认证归宿主 `/api`。没有自建前缀与 fallback。
- 请求体不对 → 400 + 信封；操作失败 → 200 + `{ok:false,error:{code,message,details?}}`。浏览器半先解信封再看状态，落地面只有 `RemoteOutcome` 一种。
- 浏览器半不 import 任何宿主客户端包；React 由宿主模块表提供，其余 npm 依赖构建期内联。
- 附件字节段挂同源取数闸（`Sec-Fetch-Site` / Host 对齐），拒收回 403 + 失败信封。

## 2. Node 半

```
src/server/index.ts                组合根：装配 deps、注册 exact Fetch 路由（唯一组合根）
src/server/{config,deps,errors}.ts 横切声明面：配置归一、能力切片、路由错误
src/server/routes/                 段名表、dispatch、字段闸、读模型、连接适配器
src/server/services/               业务域：verbs（写动作）/ search / trash（条目/清册/详情/附件/缓存）/ log / domain（零仓内依赖）
src/server/adapters/ports/         外部边界：宿主端口窄镜像、fs、附件、检索、路径
src/shared/                        两端契约（零 Node / DOM 依赖）
```

- 依赖方向自上而下只向下：`routes → services/{verbs,search,trash,log} → adapters/ports → shared`；`services/domain` 零仓内依赖（`adapters/ports` 亦可引用它）；无值 import 环。**这张图是判据不是约定**：分层、两半相交与入口单向由 ESLint 的 `boundaries/dependencies` 判，值依赖无环由 `dependency-cruiser` 判，目录成员关系 / 入口公开面 / 文件规模由 `scripts/check-layers.ts`、`scripts/check-public-face.ts`、`scripts/check-size.ts` 判，都在 `pnpm gates` 里。
- `deps.ts` 的 `CoreDeps` 是组合根装一次的能力切片（fs / host / ledger / home / presence / config / searchScan），各动词只拿自己用得到的几格。
- **数据根**：`$DSH_HOME`（缺省 `~/.dsh`）。回收站 `session-trash/` 与 `sessions/` **必须同卷**（整目录 rename）。
- **清册**：宿主 storage 域里的内部索引；外部真相是 `session-trash/` 目录，两者由对账拉平。
- **写路径**：活体准入（有活动就整组拒绝、零副作用）→ 计划（只读）→ 执行器动盘 → 通告宿主。
- **失败语义**：`ENOENT` / `ENOTDIR` 才算缺席；`EACCES` / `EIO` 等读错误响亮失败、零写入。
- **配置只有一个家**：`config.ts` 的默认值、归一与 Standard Schema；归一后作为 `CoreDeps.config` 注入。

## 3. 浏览器半

```
src/client/index.tsx    插件前端注册入口（/ping 探测通过后以一张贡献表注册槽位）
src/client/scene.ts     场景 hub：八份跨槽位现场的可实例化集合（Provider 下发同一实例）
src/client/lib/         [库] 文案 / 格式 / 插件 id / 宿主上下文窄镜像
src/client/api/         [库] HTTP 客户端（唯一落地面 RemoteOutcome，通道错误原文固定中文）
src/client/ui/          [库] 无业务基础控件 + .css 样式
src/client/state/       [库] 场景内的跨组件状态（zustand vanilla，每场景一份实例）
src/client/features/    [模块] 按功能切片，外部只经 index.ts 进入：
                        write → batch → host → detail / search / settings → trash（唯一汇点）
```

- 层序只向下，同层不横连（`detail` / `search` / `settings` 同级互不 import）；`features/trash`（面板）是唯一汇点。客户端目录的形态与层序单源住 `tests/support/client-layers.ts`，`eslint.config.ts` 直接引它生成 boundaries 元素表。
- `scene.ts` 是唯一跨功能 hub：八份现场（两档修订台 / 首帧快照 / 撤销通告 / 主视图 / 宿主行 / 批量勾选 / 删除动作）每场景一份实例，未安装即抛错，不懒建第二份。
- 条目注册只在 `index.tsx`（唯一例外：会话菜单双轨注册与两个 icon key，住 `features/host/context-menu-actions.tsx`）；探测不过时不注册任何入口。
- 网络边界只有一个 adapter（通道错误原文固定中文，不随 locale）；组件只消费落地面与场景。首帧快照跨面板挂载保留；写动作按「写身份」认领 `/progress` 的 k/N。

## 4. 核心数据流

**移入回收站（可恢复）**
菜单 / 批量 / 拖放 → `POST /apply {action:"delete"}` → 活体准入 → 组计划 → 写清册行 + 目录 rename 进
`session-trash/` → 摘 agent handle → 宿主列表通告 → 撤销横幅。撤销 = `restore`。

**恢复（冷 resume）**
`POST /apply {action:"restore"}` → 目录 rename 回 `sessions/` → 冷 resume → 通告 + 重开。归档位是宿主的，
回收站不使用它；`unarchive` 只在归档档显式发生，不是移入 / 恢复的副作用。

**永久删除（不可恢复）**
确认框打开时 `POST /release-preview` 现测将释放字节 → 用户确认 → `purge` / `empty` / `orphan-clean` →
计划（含盘上后代与组）→ 执行器删目录、删这些会话的投影缓存记录、删 `.dsh` 内独占图片副本（共享引用与
源文件不碰）→ 回执。

**归档档**
读宿主归档集与投影（`archive-list` / `archive-detail`）；冷行按窗口 `row-titles` 补读；解除归档是显式
`unarchive`；归档里移入回收站与回收站同一语义（摘活体、可恢复）。

**检索**
`search` / `archive-search` 分页扫描：回收站读清册目录日志，归档读宿主会话事件流；两档共用分页 / 预算 /
游标驱动，worker 逐帧解 zstd 并响应取消；结果按命中消息合并到会话行，标题命中直接开详情。

**维护与可调项（全手动）**
面板「维护」档采用左栏分项导航 + 右侧内联预览工作区 + 底部操作条，承载「按条件移入回收站」（筛选 → 工作区内联勾选 → 底部操作条分块执行）、「孤儿会话」（检查 → 内联分组预览 → 清理）、「孤儿附件」（检查 → 内联缩略图廊 → 清理）、「投影缓存」（孤儿检查/清理 + 按游标补暖）以及底部的「可调项」（点进本项时读一次 `/config`，编辑并保存三只旋钮）。挂载与切进「维护」档均不发请求，没有定时器。

## 5. 不变量（红线）

1. 移入回收站 / 恢复不碰归档；`unarchive` 不是它们的副作用。
2. 移入回收站必须把 session 与 agent handle 一起摘掉；恢复走冷 resume。
3. 附件只随永久删除 / 孤儿清理清 `.dsh` 内独占图片副本；源文件、普通文件、共享引用不碰；剩余引用源
   读不出就跳过整次删除。
4. 孤儿会话、孤儿附件、孤儿投影缓存只在维护面手动触发；永久删除逐条带走被删会话的缓存。
5. 通道的段名 / 方法 / 请求体 schema 只住 `routes.ts`；信封、失败码与判形只住 `wire.ts`；值形状只住 zod schema。
6. 对外注册名一律带插件专属前缀（路由前缀 / locale 命名空间 / 插件 key / DOM 标记 / 服务名）。
7. 回收站与 `sessions/` 同卷；`lib/` 是构建产物且不入库。
8. 浏览器半不 import 宿主客户端包（type-only 也不留）；跨插件一律 `import type`。

## 6. 测试与门

- **分层与布局**：单一 `vitest.config.ts` 通过 `projects` 区分 `node` 与 `client`（jsdom）；`tests/` 与 `src/` 保持目录镜像，跨模块集成与用户场景住 `tests/integration/`，Playwright 浏览器主流程住 `e2e/`（真浏览器 + 内存假远端）。
- **测试重心**：静态检查 → 单元（纯函数 / 解析器 / 状态机）→ 集成（Node 从路由分发入口 + 真临时目录；浏览器端渲染完整 Feature、仅在网络边界拦截请求）→ 回归复现。
- 具体执行命令、工具分工、门入口（`pnpm gates`）与真机验证清单见 `AGENTS.md`。

## 7. 术语（择要）

- **移入回收站 / 永久删除**：可恢复 / 不可恢复两条路；「删除」只活在永久删除里（界面文案可说「彻底删除」）。
- **条目 / 清册 / 对账**：回收站一行；宿主 storage 域内的索引；把索引与 `session-trash/` 目录拉平。条目 id
  = `<UTC 时刻>-<会话目录段>`，回收站目录名就是它。
- **组 / 组根 / 会话闭包**：一次移入带进来的父与在册孩子；接得住孩子的只有组根；闭包按 `origin:"subagent"`
  判组员。
- **盘上后代 / 无主子会话**：跟着父被移入却没进成回收站、仍在 `sessions/` 的后代；父不在语料也不在清册的子会话（只由面板「维护」档「孤儿会话」段手动清）。
- **活体 / 活体准入**：宿主内存里 attach 着的会话；写前问活动，任一有就整组拒绝。
- **冷行 / 补暖**：宿主投影缓存里没有当前代记录的派生标记；按游标把冷行交宿主单条补暖面。
- **同源取数闸 / 信封 / 落地面**：附件字节段的浏览器同源判据；`{ok,value|error}`；浏览器半唯一解包结果。
- **可调项**：宿主 profile patch 层给本插件的三只旋钮（孤儿预览条数 / 附件上限 / JSON 扫描上限）。
- **场景 / 写身份 / 首帧快照**：跨槽位现场集合；判定进度属于哪一趟写的键；跨挂载保留的上一次读数。
- **范围勾选 / 拖放移入回收站**：Shift+点把锚点到目标整段并入勾选；会话行拖到侧栏入口松手即移入（可恢复，
  靠撤销横幅兜底，不弹确认框）。
- **检索 / 命中 / 命中预览**：按标题与用户&助手正文找会话的只读面；一处命中按命中消息算；预览是命中消息的
  前邻 / 命中 / 后邻三格窗口。
- **按条件筛选预览**：面板「维护」档里按 id 前缀 / 标题 / 来源范围先算命中与聚合读数，用户确认后才分块移入回收站。
