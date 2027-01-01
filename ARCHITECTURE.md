# 架构

本文件是**结构、依赖方向、不变量与术语**的唯一规则家。它不写：流程与门（`AGENTS.md`）、决策的 why（`docs/adr/`）、用户用法（`README.md`）、路由与值形状的原文（`src/shared/`）。代码与测试是最终真相；与本文冲突时改本文。

本文的边界不是约定：「Node 半与依赖方向」与「浏览器半」两节的分层由 ESLint 的 `boundaries/dependencies` 判，值依赖环由 `dependency-cruiser` 判；客户端目录形态与层序的单源是 `tests/support/client-layers.ts`。

## 1. 双半与契约

```
浏览器半（宿主前端）                    HTTP / JSON                Node 半（宿主进程）
src/client                      ───────────────────▶    src/server
  槽位界面 / 面板 / 详情          exact Fetch 路由           routes / services / adapters
  只有视图与可丢弃投影            插件专属前缀（I6）
             ▲
             └─ 契约：src/shared/routes.ts（段名 / 方法 / 请求体 schema）
                      src/shared/wire.ts（信封 / 失败码 / 响应判形）
                      src/shared/apply-values.ts（zod 值形状）
```

- **通道唯一**：宿主 `connection` 的 exact Fetch 路由，全部段名注册在插件专属前缀下（前缀值住 `src/shared/routes.ts`）；Host / Origin / 浏览器认证归宿主 `/api`。没有自建前缀，没有 fallback。
- **落地面唯一**：请求体不合法 → 400 + 信封；操作失败 → 200 + 失败信封（形状住 `src/shared/wire.ts`）；浏览器半先解信封再看状态，只消费 `RemoteOutcome`。
- **附件字节段**挂同源取数闸（`Sec-Fetch-Site` 与 Host 对齐），拒收回 403 + 失败信封。
- **两半隔离**：唯一相交面是 `src/shared/`（完整规则见 I8）。
- **契约单源**　段名、方法与请求体见 `src/shared/routes.ts`，动作集见 `src/shared/apply-actions.ts`，信封与值形状见 `src/shared/wire.ts`、`src/shared/apply-values.ts`，Agent 回执见 `src/shared/agent-values.ts`，失败文案码见 `src/shared/failure-text.ts`。`apply` 和 `empty` 使用带版本的独立段，跨版写入不得回退到旧段。

## 2. Node 半与依赖方向

```
src/server/index.ts                组合根：装配 deps、注册 exact Fetch 路由与可选 Agent 工具（唯一组合根）
src/server/{config,deps,errors}.ts 横切声明面：配置归一、能力切片、路由错误
src/server/routes/                 段名表、dispatch、字段闸、读模型、连接适配器
src/server/services/               业务域：verbs / search / trash / log / domain
src/server/adapters/ports/         外部边界：宿主端口窄镜像、fs、附件、检索、路径
src/server/adapters/integrations/  第三方索引的只读探测、校验和关联提取
src/shared/                        两端契约（零 Node / DOM 依赖）
```

允许的 import 方向（唯一判据是 `eslint.config.ts`；下表是 `NODE_LAYERS` 的摘要）：

| from | 允许 import |
| --- | --- |
| `server/routes` | routes、verbs、trash、ports、shared |
| `server/services/verbs` | verbs、trash、log、search、ports、domain、shared |
| `server/services/trash` | trash、log、ports、domain、shared |
| `server/services/search` | search、trash、log、ports、domain、shared |
| `server/services/log` | log、ports |
| `server/adapters/ports`、`server/adapters/integrations` | ports、domain、shared |
| `server/services/domain` | 无（零仓内依赖） |
| `shared` | shared |

- **方向只向下**；组合根 `index.ts` 单独按文件类别判单向。横切三件 `config/deps/errors` 可被 routes / verbs / trash 读，自身只读 shared / ports / trash 与彼此（`config` 另读宿主自带的 `@deepseek-ai/schemastery`，ADR-0110）。`services/domain` 零仓内依赖：它一旦 import 谁，说明那条语义该搬去别的层。
- **能力切片**　组合根装配依赖，路由按 `deps.ts` 切片。删除能力与时钟在运行时裁剪，宿主对象按接口收窄。第三方绑定检查默认探测真实文件，虚拟文件系统可注入只读快照。
- **数据根**：`$DSH_HOME`（缺省 `~/.dsh`）；回收站目录与 `sessions/` 的卷约束见 I7。
- **清册**　按 `session-trash/` 目录对账。根目录缺席时保留清册，有落盘或待补记的行时拒绝依赖对账的写入。
- **失败语义**：`ENOENT` / `ENOTDIR` 才算缺席；`EACCES` / `EIO` 等读错误响亮失败、零写入。
- **配置只有一个家**：`src/server/config.ts` 的默认值、归一与 native Schemastery；归一后作为 `CoreDeps.config` 注入；激活期剥离未知键并告警（ADR-0111），已知键非法仍响亮失败。宿主把可调表单的 schema 经 JSON 往返给浏览器重建，volatile 叶子只能用可序列化节点（回调型 `transform` 会让表单停在读取中）。

## 3. 浏览器半

```
src/client/index.tsx    注册入口（通道探测通过后以一张贡献表注册槽位）
src/client/scene.ts     场景 hub：跨槽位现场的实例集合（每个 ClientScene 一份）
src/client/lib/         [库] 文案 / 失败文案 / 格式 / 插件 id / 宿主上下文窄镜像
src/client/api/         [库] HTTP 客户端（唯一落地面 RemoteOutcome，失败文案按 `failure.*` 键本地化）
src/client/ui/          [库] 无业务基础控件 + .css 样式
src/client/state/       [库] 场景内的跨组件状态（zustand vanilla，每场景一份实例）
src/client/features/    [模块] 按功能切片，外部只经 index.ts 进入：
                        write → batch → host → detail / search / settings → trash（唯一汇点）
```

- **层序只向下，同层不横连**：`detail` / `search` / `settings` 同级互不 import；`features/trash`（面板）是唯一汇点。目录形态与层序的单源是 `tests/support/client-layers.ts`；改目录先改它，再同步本表。
- **`module` 形态只经 `index.ts`**：`features/*` 外部只 import 它的 `index.ts`；`library` 目录逐文件可用。
- **场景 hub 唯一**：`scene.ts` 是唯一跨功能 hub，聚合并暴露安装入口；安装状态、默认读取与 Provider 住 `state/scene-context.ts`，未安装即抛错。
- **注册只在一处**：条目注册只在 `index.tsx`；唯一例外是会话菜单数据动作注册与 `contextMenu.icon`，住 `features/host/context-menu-actions.tsx`（ADR-0109）。探测不过时不注册任何入口。
- **系统删除**　`features/host/native-delete.tsx` 核对宿主能力、原确认框归属与注入面，按实时配置用同 id 覆盖 `shell.overlay` 上的 `workspace.session-delete`。普通会话确认走原移入动作，失败不转永久删除。单独删除侧边对话沿用原框。切换时取消待确认请求，原生菜单不可用或未接管时保留独立移入。
- **跨窗口确认**　开关两档都只在有待确认请求时观察目标行。目标从宿主会话列表消失时作废这次确认，避免官方收到 `session/not-found` 后永久隐藏同 ID 的恢复行。已发出的请求不在此保护范围内。
- **宿主隔离**：零 `@deepseek-ai/*` import（含 type-only，I8）；React 由宿主模块表提供，其余 npm 依赖构建期内联。
- **宿主结构契约**：槽位注册与 `contextMenu.icon` 的口径住注册入口的头注；主题 token 以宿主 `Theme.listTokens` 为准，口径住样式头注；会话行键带 `session:` 前缀，侧栏面板行是 `<button>`。宿主换代时逐条核对这些契约。会话内 `dsd_purge` 工具回执经 keyed 槽位 `tool.call.toolview` 注册；直达回收站经场景待导入状态与可选 `layout.selectPanel` 窄桥，服务缺席或抛错时保留复制清单码与手动导入。
- **样式归属**：`src/client/ui/` 的 CSS（布局按 feature 分文件、由 `styles.ts` 按级联顺序汇总）由 `installStyles` 在激活的 `ctx.effect` 里装、摘（ADR-0106）；工厂零副作用。
- **网络边界只有一个 adapter**：组件只消费落地面与场景；首帧快照跨面板挂载保留；写动作按「写身份」认领进度段的 k/N。
- **命中行与孩子打开**：命中行同时带归属组（动作范围）与命中会话（预览 / 打开目标）；视图跟命中会话，动作仍按组。回收站子会话按 id 从清册寻址打开，不依赖父详情摘要；摘要是展示片，条数闸只限展示。归档档未归档孩子仍随父详情摘要。孩子视图仍单级。

## 4. 核心契约（按流程）

只写触发、契约与不变量。段名与动作名的事实源见「双半与契约」一节，步骤细节以测试为准。

**其他会话**。入口探测和展示共用 `src/shared/integration-catalog.ts`。激活与「重新检测」只探测已知位置，`/capabilities` 返回来源键与入口偏好。切入时加载，离开取消请求。维护设置里的 `integrationDisplay` 只控制入口显示。按插件和对话分组，同一 ID 的不同副本分行。筛选后的勾选与确认仍以整段对话为单位，修订变化后须刷新。

- `src/server/adapters/integrations/profiles.ts` 按整个 `DSH_HOME` 判断安装状态。逐个核对 profile 依赖、启用清单与已知包入口，兼顾旧包名和别名。任一处仍安装（含禁用）即保护，证据不足只读，全部查明且都缺席才允许迁移。插件数据残留本身不证明安装。
- `src/server/adapters/integrations/registry.ts` 只在默认位置读取已知索引。数据根本身可以是符号链接或目录联接，根下的索引路径逐层拒绝链接。DS-Bot 按线程、任务和房间成员分别认定，私密归档跨来源隐去。DSH-Bot 主绑定和导入记录可证明归属。每次重导的副本可独立续聊，分别确认迁移。手动绑定的 Agent、dsh-im 选定渠道、工作群、共享或在途记录只提供关联与保护。批注和工作区归档标记不代表所有权。
- AuraBot V2 与 Canvas 以 `chats` 的各模式当前绑定组成一段对话。V2 优先新目录，Canvas 副实例先校验聊天模块归属。仅见于 `bindings` 的旧 ID、主映射 `accountRooms: true` 后的旧人格索引、只见于 `owned-sessions.jsonl` 的创建回执只作标记，不阻止彻底删除。同一会话在别处仍有绑定时按该绑定判定。
- 读取与写入独立。列表只取已缓存的宿主标题和外部日志头，点行才读正文。回收站先按 `entryId` 核实归属。其余由 `src/server/services/trash/integration-detail.ts` 经 `/integration-detail` 核对清单的 `readKey` 与精确会话 ID。每个分发器只保留最近一份清单的定位表。宿主无清册接口时只按索引查会话头。宿主优先回放，回放缺席或未命中时只读同一项目的原日志。外部副本逐份核对文件身份。同 ID 的宿主原件与插件副本由 `readSource` 区分，歧义关联不猜位置。各来源按序提供记录，共用详情折叠、分页和提问目录。
- `src/server/services/verbs/integration-admission.ts` 在移入、恢复、解除归档和永久删除（含清空、孤儿清理）前核对已识别的绑定；绑定保护缓存随分发器实例持有。普通操作逐文件核实，保护不受展示预算限制。仍可能在用的绑定索引读不全时拒绝写入。卸载后普通移入仍不得拆分已知多段对话。第三方整段迁移归 `src/server/services/verbs/integration-migration.ts`，守卫由共享契约判别；写队列内重算版本、对话与精确成员集，清册快照经 `ApplyOptions.rows` 显式交给写路径。已入站和缺失段不重复搬移。迁移后按现有清册 ID 勾选全部独立条目。归属不明、来源不全、位置冲突、共享、依赖或活跃时整段只读。
- `src/server/services/trash/integration-groups.ts` 以对话归属优先，物理副本和清册不能成为拆段入口。仅迁移可核实的原生会话目录，外部目录还须通过 v4 压缩日志头、事件序号、消息结构与恢复目标校验，插件扩展事件的语义仍由宿主回放判定。写前复核日志与安装状态，整批按序搬移并在末段复查。失败时逆序回滚，回迁前复核两端目录身份与原位空缺，无法安全搬回时保留清册行。保留第三方索引、投影与冷附件。跨进程没有共享锁，复核后仍有并发窗口。
- 迁入后每个会话沿用普通清册身份，不伪造父子关系。可定位整组已入站条目时，重读清册逐一核对，再跳到回收站批选，恢复和彻底删除仍由用户确认。
- DS-Bot 分段摘要按索引原始 ID 定位，只显示存在性和大小。所有 profile 都已卸载且整段会话确已缺席时，单组彻底删除回执和「其他」均可提供独立清理预览。`src/server/services/trash/segment-notes.ts` 直读 DS-Bot 候选，复用分发器的绑定快照排除跨来源归属并核对在场事实，在写队列重算归属与文件版本，逐份复核安装、索引、活体和目录，遇变停止。只删独占的普通摘要文件，保留索引、内嵌摘要和未认领文件。
- `src/server/services/trash/external-sessions.ts` 识别轻舟归档和 MJ-CJM 恢复目录内的 v4 会话。外部同 ID 副本保护宿主分支与投影缓存，阻断孤儿清理和永久删除的连带清理，本插件的条目仍可删除。孤儿清理在写入前复核判定孤儿时的外部快照。外部会话只有首帧为单行完整头时才允许迁移，其他可读记录仅供预览。外部日志与 DS-Bot 账本中的明确文件引用只增加附件保护，读不全或扫描期间有变化时放弃本轮对象清理。

**移入回收站（可恢复）**
菜单、批量或拖放 → 整组活体准入 → 组计划 → 摘工作区 → 搬到 `session-trash/` → 写清册 → 摘会话与 agent handle → 通告宿主。移入回执的 `undoRevision` 绑定实际移入的成员和代次，撤销在写队列中逐组核对。I1–I3。

**宿主生命周期边界**　宿主 JSONL 后端的 `reserveDeletion` 遇到已有写句柄会拒绝，源目录缺席时只占用当前进程内的 ID。它能保护原位冷目录，不能覆盖可逆搬移、异地保管与同 ID 恢复。插件写队列只在进程内串行化。移入沿用捕获的 `AgentHandle.dispose()`，不广播 `workspace/session-stop`（会停止任务等活动）或 `workspace/session-deleted`（会清除绑定并触发其他永久清理）。

**恢复（冷 resume）**
目录原地搬回 `sessions/`，通告宿主后重开走冷 resume。新清册行记下目录身份，对账补挂前核对原件，避免把删除中断后同路径重建的会话当作恢复。存量行缺少身份时沿用路径判断。归档位归宿主管理。I1、I2。

**永久删除（不可恢复）**
回收站清单与释放量预览用 `purgeRevision` 标识组内条目代次、成员与实存目录身份。目录无法核实的组保留展示和恢复，禁止彻底删除和整站清空。开框时固定范围，单条另测释放量。换代使旧勾选、确认、详情与预取失效。Agent 审批和清单码也核对组版本。

孤儿报告的组版本覆盖根、父子关系、创建时间、项目和实存目录。永久删除和孤儿清理按 ID 顺序提交组版本，在写队列逐组核对。独立项可按请求字节分批。清空只交回列表的全表版本，开写前有任一组变化就拒绝整单。

清单、预览、Agent 和执行器按完整清册识别有同名宿主副本的分支。首笔写前、摘账后及盘上后代之间复核归属与副本。新版宿主支持时，先用 `sessionPersistence.reserveDeletion` 取得整组盘上成员的写锁并核实日志路径，失败释放已取的锁。各版本逐目录复核活体和身份。盘上后代逆闭包顺序删除，在站孩子按同组日志头从叶到根删除，动孩子前核实组根仍在，组根最后删除。共用后代串行去重。孤儿清理复查父仍缺席、已移出的路径未重建。后来增加的成员不纳入计划。

`src/server/adapters/ports/removal-residue.ts` 用同卷改名将目标移到 `session-trash/` 下的隐藏目录。改名算移出，物理清理完成才计入释放量。中断或占用后的清册对账只重试名称与目录身份相符的插件残留，不跟随链接。已删目录不会复活，未删原件按已有补偿规则回挂。清册仍分块落盘，批次按实际移出的目录去重。

整组成功或失败后统一核实同 ID 的在场会话、各项目目录、条目和外部副本。仅对已确认消失的成员清置顶、投影，并在支持时派发 `workspace/session-deleted`。不派发会停止任务的 `workspace/session-stop`，没有预取归属的 Worktree 由宿主保留。进程中断后只做目录和清册对账，不对可能已复用的 ID 重播事件。附件由批尾按剩余引用复核。I3、I4。

清册有记录或待补记行却看不到回收站根目录时，移入不得重建根，附件清理保留对象。删除附件前复核各代日志和引用源，宿主登记的会话缺少对应日志时补读快照，增量复读后仍不稳定则保留对象。

浏览器通过共享契约的 `ATTACHMENT_SCOPE_HEADER` 声明确认范围。缺此头时只查、清图片副本。仅确认清缓存时跳过附件对象清理。

**归档档**
读宿主归档集与投影；冷行按窗口补读标题；解除归档是显式动作；归档里移入回收站与回收站同一语义。I1。

**检索**
两档共用分页 / 预算 / 游标扫描：回收站读清册目录日志，归档读宿主会话事件流；worker 逐帧解 zstd 并响应取消；标题与会话 id 命中在首页一次给全，正文结果按命中消息合并到会话行。续页核对有序成员摘要，回收站还核对组归属和条目版本。游标失效须重搜，归档内同 ID 的内容修改不在核对范围内。

宿主搜索单独维护索引。直接搬入、搬出或删除 `sessions/` 下的会话目录时，在场能力记录会话 ID，含隐藏的子会话和中断后补完的恢复。写队列等本批操作及回滚落定，再向支持 `session-persistence/flush` 的宿主发送去重后的 ID。改名后物理清理失败也要复查。恢复仅通知宿主能读的会话，避免搜索反复重试损坏或版本过新的日志。

**Agent 权限**（[ADR-0124](docs/adr/0124-agent-tool-permissions.md)）

`src/server/routes/agent-tools.ts` 按当前 profile 的总开关与逐项授权注册独立工具。宿主提供调用身份、取消信号与一次性审批。工具不再按调用会话的工作区限制目标，清单按全部回收站条目分页，与写入一同复用 UI 的 dispatcher，不暴露任意路由、配置、清空或维护动作。

可调项、「其他」入口与权限按条目订阅宿主 `configForms`，保存时按版本一次提交逐字段变更。过期草稿可放弃，数值和入口偏好须明确覆盖，权限须重新选择。`src/server/config.ts` 只标记叶子为 volatile，未知子键不参与授权。插件入口收到 `loader/volatile-update` 后更新工具注册，执行时及审批后复核当前授权。
`src/server/services/verbs/agent-scope.ts` 用原有闭包与清册分组展开成员。审批在写队列外等待，进入队列后复核范围并将同一份成员和清册快照交给写动作。调用者保护覆盖组内成员和永久删除涉及的盘上后代，卸载撤回待审批请求。

`agent.purge` 默认 `deny`，旧值 `ask` 归入 `confirm`。`manual` 仅发码。`confirm` 通过宿主 `userQuestions` 问题卡展示整组成员、时间和大小，经用户确认才执行。此操作独立于 `ApprovalService` 的策略和审计。明确拒绝即停止，关闭、超时、无界面、子代理调用或内容超限时返回带原因的 `manual-required`。

`src/server/routes/agent-write-session.ts` 监听条目离场，签发清单码前只读复核整组成员和目录版本。`src/server/routes/purge-selections.ts` 按分发器保存组摘要。工具已就绪且权限允许时，面板才显示导入入口。导入替换勾选、清检索并切到「仅看已选」，可切回完整清单增选。会话卡可复制清单码或直达核对，部分失效或已有勾选时须手动确认。提交须显式指定条目，导入组还须通过清单码验证。

`dsd_preview` 返回未入站会话的辨识信息，含 `isSeeded`、`archived`、`live` 和独立分支 `independentBranches`。已入站和缺失分别返回 `session-in-trash` 和 `session-missing`。

**维护与可调项（全手动）**
按条件移入（支持 ID 前缀、标题、项目、闲置天数、活动日期范围、日志体积下限与来源范围）/ 孤儿会话 / 孤儿附件（图片、普通文件）与请求图片缓存 / 投影缓存 / 可调项都只在主面板「维护」档手动触发；挂载与切进「维护」档不启动扫描、请求或轮询（切进设置子页时订阅当前值）；清理前先检查并内联预览，确认后才执行。I4。

**单条导出 Markdown**
回收站与归档详情均支持按需导出整本会话日志为 Markdown（仅对话 / 完整记录两档，不受详情分页与单块截断影响；带总字符闸与工具参数/结果闸）；归档导出与归档详情共用同一寻址边界，均为纯读段、零落盘写。

## 5. 不变量（I1–I8）

1. **I1 归档解耦**：移入 / 恢复不碰归档；解除归档不是它们的副作用（旧条目迁移例外见 `src/server/services/verbs/restore-session.ts`）。
2. **I2 活体摘除**：移入必须同时摘 session 与 agent handle；恢复走冷 resume，不靠重启宿主。
3. **I3 附件独占**：永久删除 / 孤儿清理只删 `.dsh` 内独占的图片与普通文件副本（含已核实的 `files` 别名）。剩余引用源读不出就跳过附件对象清理，不阻止删除会话目录。工作区源文件与共享附件保留。删掉独占图片或手动清理请求图片缓存时，该缓存整体失效。
4. **I4 手动维护**：孤儿会话 / 孤儿附件与请求图片缓存 / 孤儿投影缓存只在维护档手动触发；永久删除逐条清理无外部副本的会话缓存；禁止定时维护与轮询。客户端激活时只接入可选设置服务，不发维护请求。
5. **I5 契约单源**：段名 / 方法 / 请求体 schema 只住 `routes.ts`；信封 / 失败码 / 判形只住 `wire.ts`；值形状只住 zod schema；失败文案码只住 `failure-text.ts`。
6. **I6 前缀**：插件自有注册名一律带专属前缀（路由前缀 / 工具名 / locale 命名空间 / 插件 key / DOM 标记 / 服务名）。仅覆盖宿主删除确认框时复用其既有槽位 id。
7. **I7 同卷与产物**：回收站与 `sessions/` 同卷（整目录 rename）；`lib/` 是构建产物且不入库。
8. **I8 两半隔离**：浏览器半不 import 宿主客户端包（type-only 也不留）；两半只在 `src/shared/` 相交；跨插件一律 `import type`（唯一宿主值 import 例外：`config` 的 `@deepseek-ai/schemastery`，ADR-0110）。

## 6. 结构判据（门）

- **分层与层序**：ESLint `boundaries/dependencies` 判；客户端单源 `tests/support/client-layers.ts`，Node 单源 `eslint.config.ts` 的 `NODE_LAYERS`。
- **值依赖无环（含场景与状态模块）**：`dependency-cruiser`（`pnpm check:cycles`）。
- **目录成员、入口公开面、文件规模**：`scripts/check-layers.ts`、`scripts/check-public-face.ts`、`scripts/check-size.ts`。
- **包形与发布面**：`scripts/check-package.ts`。
- **测试布局、命令与真机验证**：见 `AGENTS.md` 的「构建与门」「编码与测试」「真机验证」三节；本文不重复。

## 7. 术语（canonical，含禁用词）

命名新概念先查本节；没有合适词就先在这里加一条（canonical + 禁用同义词），再写代码。

- **移入回收站**：可恢复动作；禁用「删除」「trash」指它。**永久删除**：不可恢复动作；界面文案可说「彻底删除」。
- **条目 / 清册 / 对账**：回收站一行 / 宿主 storage 域内的索引 / 把索引与 `session-trash/` 目录拉平。条目 id = `<UTC 时刻>-<会话目录段>`（`src/server/services/trash/entry.ts` 的 `makeEntryId`），回收站目录名就是它。每次移入或从目录重建都生成独立的清册代次 `generation`，旧行允许缺省。
- **数据根（home）**：`$DSH_HOME`（环境变量，空白视为未设 > `~/.dsh`）；唯一实现 `src/server/adapters/ports/home.ts` 的 `resolveHome`，只镜像宿主解析器的后两级（显式配置级对插件不可得，后果见其头注）。禁用「数据目录」。
- **会话 / 附件 / 附件库 / 附件引用**：宿主持久化的一条对话 / 消息里指向附件库的内容寻址对象 / `$DSH_HOME/attachments/v1` 下的内容寻址对象库（图片与普通文件分目录，布局以宿主为准）/ 会话消息 `content[]` 里指向附件库的 `image`、`file` block，`attachmentId` 是唯一寻址依据。本插件只删独占的图片与普通文件副本（含文件名别名）；删掉图片时请求图片缓存作为纯派生缓存整体失效；工作区源文件不删。
- **剩余引用源**：判断附件是否独占的全部引用面——宿主当前会话语料（含活体会话的只读快照）、`sessions/` 下的各代会话日志与 `session-trash/` 下的条目目录，以及上文登记的外部会话日志与 DS-Bot 消息账本文件引用；这两处根下 `.` 开头的目录是其它程序的日志 / 暂存（如 dsh-go 的 `.dsh-go-lifecycle`），`sessions/` 项目下含 `~deleting-` 的目录是宿主原位永久删除残留，均不算会话语料。宿主没有会话语料读面时回退 `storages/`、`cache/` 下的 JSON 保守扫描（ADR-0131）。
- **组 / 组根 / 会话闭包**：一次移入带进来的父与在册孩子；接得住孩子的只有组根；闭包按 `origin:"subagent" | "side"` 判组员。
- **删除残留**：已从原位改名、尚待物理清理的目录，不作为条目恢复，禁用「孤儿会话」指它。
- **盘上后代 / 无主子会话**：跟着父被移入却没进回收站、仍在 `sessions/` 的后代；语料、回收站（清册行或 `session-trash/` 目录）和已识别外部会话目录中均无父的子会话（维护档「孤儿会话」手动清）。
- **活体 / 活体准入**：宿主内存里 attach 着的会话；写前问活动，任一有就整组拒绝。
- **冷行 / 补暖**：宿主投影缓存里没有当前代记录的派生标记；按游标交宿主单条补暖面。
- **同源取数闸 / 信封 / 落地面**：附件字节段的浏览器同源判据 / `{ok,value|error}` / 浏览器半唯一解包结果。
- **可调项**：profile patch 层给本插件的旋钮；键、默认值与上限见 `src/server/config.ts`。
- **场景 / 写身份 / 首帧快照**：跨槽位现场集合 / 判定进度属于哪一趟写的键 / 跨挂载保留的上一次读数。
- **范围勾选 / 拖放移入回收站**：Shift+点（面板里也含 Shift+↑↓）把锚点到目标整段对齐到锚点的勾选态 / 会话行拖到侧栏入口松手即移入（可恢复，靠撤销横幅兜底）。
- **检索 / 命中 / 命中预览**：按标题、会话 id 与用户&助手正文找会话的只读面 / 一处命中按命中消息算 / 命中消息的前邻-命中-后邻三格窗口。
- **提问目录**：详情右缘的提问导航，一句用户提问一条；宽面板常驻成列，窄面板用详情栏右上角的开关开抽屉。禁用「提问轨」「刻度轨」指它。
- **按条件筛选预览**：维护档里按 id 前缀 / 标题 / 项目 / 闲置天数 / 活动日期范围 / 日志体积下限 / 来源范围先算命中与聚合读数，确认后才分块移入。
- **清单码**　`dsd_purge` 签发的限时、限量选组凭据（`selectionCode`）。可重复读取，成员离站使对应组失效，权限切换或重启使整码失效。仅还原勾选，不授予删除权限。
- **归档档 / 解除归档**：宿主归档集的只读档 / 解除归档是显式写动作（动作名以 `src/shared/apply-actions.ts` 为准）；禁用「恢复」指解除归档。
- **维护档**：主面板手动维护与设置入口（ADR-0099）。
- **端口 / 适配器 / 动词**：宿主能力的本地窄镜像 / 端口在宿主侧的实现边界 / 按写动作切分的业务域（动作名以 `src/shared/apply-actions.ts` 为准）。
