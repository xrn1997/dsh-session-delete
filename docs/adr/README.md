# 决策索引

现行重要决定及其理由都保留在本目录。按改动面查导读，再按需查编号表。

历史正文和发布日志里的旧号仍指向当时的决定。需要回顾已移除的方案时，用 `git log -1 -p -- "docs/adr/NNNN-*.md"` 在完整历史中查阅已删除的原文。

正文和锚点保留决策当时的记录，现行路径以 `ARCHITECTURE.md` 和代码为准。局部变化见编号表「管什么」列。写作与取代规则见 [`ADR-FORMAT.md`](./ADR-FORMAT.md)。

## 改什么，先读哪几篇

| 要动的地方 | 先读 |
| --- | --- |
| 通道 / 路由 / 鉴权 | [`0003`](./0003-wire-owns-the-online-shape.md)（清册与线上投影）、[`0033`](./0033-connection-fetch-route-and-host-auth.md)（exact Fetch 路由）、[`0053`](./0053-client-channel-single-outcome.md)（落地面只有一种）、[`0090`](./0090-body-gate-at-dispatch.md)（字段闸在分发边界）、[`0032`](./0032-route-deps-slices-are-runtime-facts.md)（读写能力隔离）、[`0004`](./0004-route-table-is-one-record.md)（路由记录） |
| 回收站 / 清册 / 目录搬移 | [`0008`](./0008-trash-independent-of-archive.md)（与归档解耦）、[`0012`](./0012-trash-ledger-owns-reconcile.md)（账本拥有对账）、[`0042`](./0042-storage-record-schema-promises-parse-only.md)（schema 只承诺 parse）、[`0039`](./0039-path-absence-is-enoent-not-read-error.md)（缺席只认 ENOENT / ENOTDIR）、[`0001`](./0001-group-membership-has-one-home.md)（根行与删除范围）、[`0087`](./0087-trash-manifest-batched-chunk-records.md)（清册分块与崩溃恢复） |
| 永久删除 / 附件 | [`0027`](./0027-permanent-removal-live-recheck.md)（计划与首笔写前复查）、[`0020`](./0020-attachment-lifecycle.md)（只清独占副本）、[`0021`](./0021-maintenance-settings.md)（孤儿附件清理）、[`0041`](./0041-attachment-recheck-before-delete.md)（执行前复核引用）、[`0040`](./0040-failed-purge-restores-archive-state.md)（失败要把归档态放回）、[`0078`](./0078-dir-measure-race-split-read-vs-write.md)（目录消失时的复核）、[`0089`](./0089-trash-ledger-removal-batch.md)（清册批量摘除） |
| 批量与写链 | [`0013`](./0013-write-settlement-by-action.md)（按 action 收尾）、[`0070`](./0070-batch-scan-and-bounded-concurrency.md)（批级扫描与并发）、[`0083`](./0083-batch-write-corpus-reads.md)（语料读收成批级一次）、[`0085`](./0085-filter-bulk-move-chunked-and-slow-tier.md)（分块与失败停跑）、[`0005`](./0005-member-presence-has-one-home.md)（回滚通告）、[`0088`](./0088-batch-removal-presence-announcements.md)（离场通告）、[`0002`](./0002-batch-and-journal-own-the-request.md)（批次与单次搬移）、[`0069`](./0069-write-progress-channel.md)（写入进度） |
| 归档与检索 | [`0074`](./0074-search-scans-on-demand.md)（按需扫描）、[`0104`](./0104-dual-generation-projection-read.md)（宿主投影接口）、[`0081`](./0081-archive-list-single-pass-cached-rows.md)（归档单趟读取）、[`0091`](./0091-archive-search-resume-by-corpus-identity.md)（续页与语料变更）、[`0064`](./0064-row-reads-follow-output-plan.md)（有界行投影）、[`0058`](./0058-subagent-display-name-is-label.md)（子会话显示名） |
| 浏览器半状态 / 面板 | [`0067`](./0067-scene-installed-instance-only.md)（场景只认安装的那一份）、[`0102`](./0102-feature-first-client-directories.md)（按功能切目录）、[`0099`](./0099-two-track-families-for-panel-tabs.md)（维护面收口主面板）、[`0065`](./0065-panel-tab-single-assembly-line.md)（两档装配）、[`0063`](./0063-read-path-liveness-is-shared.md)（失效与重读） |
| 依赖 / 构建 / 门 | [`0103`](./0103-engineering-gates-and-boundaries.md)（门的分工）、[`0101`](./0101-value-shapes-use-zod.md)（值形状用 zod）、[`0080`](./0080-react-support-follows-two-generations.md)（React 两代）、[`0108`](./0108-support-floor-0-2-2-rc-2.md)（支持地板）、[`0111`](./0111-config-unknown-keys-strip-and-warn.md)（Config 用宿主 schema，未知键激活期宽容） |
| 宿主端口 / 授权 / 热更新 | [`0007`](./0007-host-port-roles-and-corpus-absence.md)（语料缺席）、[`0019`](./0019-presence-capability-split.md)（在场能力）、[`0124`](./0124-agent-tool-permissions.md)（审批范围）、[`0125`](./0125-live-settings.md)（撤权与重注册）、[`0127`](./0127-shared-settings-form.md)（表单冲突） |
| 宿主 / 配置 / 可见会话 | [`0045`](./0045-patch-row-id-carries-plugin-prefix.md)（配置行身份）、[`0034`](./0034-batch-visible-rows-from-slots.md)（可见行来源）、[`0019`](./0019-presence-capability-split.md)（按 id 恢复通告）、[`0008`](./0008-trash-independent-of-archive.md)（撤销后等摘要重开）、[`0105`](./0105-capability-driven-warm-entry.md)（补暖能力） |
| 检索扫描 / 预览 | [`0096`](./0096-search-scan-port-is-required.md)（扫描端口和回退边界）、[`0128`](./0128-search-scan-and-preview-share-worker.md)（日志与归档事件共用扫描、预览通道） |
| 清单 / 详情 / 多选 | [`0028`](./0028-trash-list-grid-aria.md)（行内操作与键盘）、[`0084`](./0084-archive-list-progressive-rendering.md)（渐进渲染）、[`0029`](./0029-subagent-detail-entry.md)（子会话导航）、[`0057`](./0057-load-older-button-returns.md)（详情补页）、[`0092`](./0092-panel-search-assembly-line.md)（检索还原）、[`0071`](./0071-drag-drop-delete-skips-confirm.md)（拖放与范围勾选）、[`0117`](./0117-search-and-multiselect-coexist.md)（多选范围） |

<details>
<summary>完整编号表与局部变化</summary>

| 篇 | 状态 | 管什么 |
| --- | --- | --- |
| [`0001`](./0001-group-membership-has-one-home.md) | 生效中 | 只允许组根收纳子条目。展示、恢复和永久删除共用分组规则，避免误删嵌套组的孙代 |
| [`0002`](./0002-batch-and-journal-own-the-request.md) | 生效中 | 批次负责同批幂等与结果，单次搬移记录回滚步骤。并发调度见 `0070`，清册写入与摘除见 `0087`、`0089` |
| [`0003`](./0003-wire-owns-the-online-shape.md) | 生效中 | 清册与线上行分开定义，显式选择对外字段，必填键跟随清册接口。值校验见 `0101`，请求体见 `0090`，列表字节见 `0094` |
| [`0004`](./0004-route-table-is-one-record.md) | 生效中 | 分发从路由记录读取方法、纯度与处理方式。动作纯度取自共享动作表，依赖裁剪和请求体校验见 `0032`、`0090` |
| [`0005`](./0005-member-presence-has-one-home.md) | 生效中 | 回滚后按实际搬移结果通告。目录与工作区归属都恢复才发归位。能力拆分见 `0019`，批量和永久删除通告见 `0088` |
| [`0007`](./0007-host-port-roles-and-corpus-absence.md) | 生效中 | 宿主端口按角色划分，`CorpusRead` 区分语料缺席与空集合。移入可只处理父会话，孤儿检查必须报错。在场能力按 `0019` 分离，投影缓存见 `0062` |
| [`0008`](./0008-trash-independent-of-archive.md) | 生效中 | 回收站与归档解耦，移入时摘除活体，恢复走冷 resume。撤销后等摘要可见再重开，用户另选时让位 |
| [`0012`](./0012-trash-ledger-owns-reconcile.md) | 生效中 | 清册读只有一个入口：ledger 拥有对账 |
| [`0013`](./0013-write-settlement-by-action.md) | 生效中 | 写入收尾按 action 收进 settlement |
| [`0014`](./0014-restore-announcement-by-ids.md) | 生效中 | 恢复通告收成一条按 id 的方法：会话表预取归 adapter |
| [`0018`](./0018-undo-notices-own-the-store.md) | 生效中 | 撤销通知台独立于 Toast 组件 |
| [`0019`](./0019-presence-capability-split.md) | 生效中 | 在场能力独立于宿主端口。恢复通告只传 id 列表，适配器每批读取一次摘要。回滚判据见 `0005`，语料缺席见 `0007` |
| [`0020`](./0020-attachment-lifecycle.md) | 生效中 | 永久删除只清独占的图片副本，删前复核见 `0041`。独立的孤儿附件清理见 `0021` |
| [`0021`](./0021-maintenance-settings.md) | 生效中 | 维护由用户手动触发。孤儿附件的预览限条数，清理时重新扫描全部对象，不能用旧报告决定删什么。入口按 `0099` 移入维护档 |
| [`0025`](./0025-github-release-artifact-channel.md) | 生效中 | 源码装的第二条渠道：GitHub Release 挂预构建 tarball |
| [`0026`](./0026-trash-detail-dialogue-full.md) | 生效中 | 回收站详情按块投影并用游标分页。子会话导航见 `0029`，四档折叠和简洁档补页见 `0057` |
| [`0027`](./0027-permanent-removal-live-recheck.md) | 生效中 | 永久删除分只读计划和执行器，计划期与首笔写前各查一次活体，防止误删扫描期间恢复活动的会话。测量竞态见 `0078`，列表与预览见 `0094`，通告见 `0088` |
| [`0028`](./0028-trash-list-grid-aria.md) | 生效中 | 清单用 ARIA grid 保留行内动作和勾选框的可访问语义，键盘按行导航 |
| [`0029`](./0029-subagent-detail-entry.md) | 生效中 | 子会话摘要随父详情返回。单级查看孩子不改变选中行和整组操作范围。从标题下的计数按钮打开子会话侧栏，归档寻址见 `0061` |
| [`0031`](./0031-read-path-does-not-pay-ledger-attribution.md) | 生效中 | 只读清单不吃账本归属，字节口径仍同源 |
| [`0032`](./0032-route-deps-slices-are-runtime-facts.md) | 生效中 | 按路由裁剪实际依赖，读段拿不到文件删除能力和时钟。原配置切片随 `/config` 移除，见 `0125` |
| [`0033`](./0033-connection-fetch-route-and-host-auth.md) | 生效中 | 通道只走宿主 connection 的 exact Fetch 路由 |
| [`0034`](./0034-batch-visible-rows-from-slots.md) | 生效中 | 宿主槽位登记决定哪些行可选。点击和拖动按 DOM 命中行，范围勾选按 DOM 视觉序取段，见 `0071` |
| [`0035`](./0035-attachment-reads-through-host-attachments.md) | 生效中 | 附件读取走宿主 attachments 服务，直接 fs 只留 fallback |
| [`0036`](./0036-main-view-subscribe-instead-of-poll.md) | 生效中 | 主视图重开等摘要用 snapshot subscribe，不再轮询 |
| [`0038`](./0038-subagent-membership-is-origin.md) | 生效中 | 组员判据是 origin:'subagent'，parentSession 只是谱系记录 |
| [`0039`](./0039-path-absence-is-enoent-not-read-error.md) | 生效中 | 路径缺席只认 ENOENT / ENOTDIR：`FsPort.exists` 不再把读错误折成「没有」 |
| [`0040`](./0040-failed-purge-restores-archive-state.md) | 生效中 | 永久删除失败时，目录仍在的会话恢复原归档态，已删除的目录不回滚。工作区归属见 `0077` |
| [`0041`](./0041-attachment-recheck-before-delete.md) | 生效中 | 附件计划在执行期复核：删对象之前重扫剩余引用 |
| [`0042`](./0042-storage-record-schema-promises-parse-only.md) | 生效中 | 清册记录只提供 `valueSchema.parse`，避免另写一份字段表。线上值已用 zod，见 `0101` |
| [`0044`](./0044-third-party-notices-and-screenshots-shipped.md) | 生效中 | 第三方许可声明与 README 截图随包发布 |
| [`0045`](./0045-patch-row-id-carries-plugin-prefix.md) | 生效中 | patch 行 id 带插件前缀，避免 profile 寻址冲突。旧覆盖项须同步改名，升级说明见发布日志 |
| [`0046`](./0046-manifest-public-face-and-private-ledger.md) | 生效中 | 清单的公开面只放官方字段，真机代次账本移入私有命名空间 |
| [`0048`](./0048-trash-first-paint-snapshot.md) | 生效中 | 面板重挂时先显示上一次成功的清单、选中和详情。重读失败清空，现场由 `0067` 的场景实例持有 |
| [`0049`](./0049-trash-detail-hold.md) | 生效中 | 换条目时保持上一条已就绪的详情 |
| [`0050`](./0050-trash-switch-geometry.md) | 生效中 | 切换不重排版面：预留滚动条槽、回顶与首帧前自动选中 |
| [`0051`](./0051-trash-intent-prefetch.md) | 生效中 | 悬停或聚焦 150ms 后再预取详情 |
| [`0052`](./0052-confirm-dialog-shell.md) | 生效中 | 各张确认框共用一个页脚壳 |
| [`0053`](./0053-client-channel-single-outcome.md) | 生效中 | 浏览器半的取数通道只有一种落地面 |
| [`0056`](./0056-gate-run-discriminated-union.md) | 生效中 | 写闸的落地面用判别联合，不用 `undefined` 兼职「没跑」 |
| [`0057`](./0057-load-older-button-returns.md) | 生效中 | 详情分页由显式动作触发，简洁档按需限次补页。决定 3 的刻度轨已换成文字提问目录，保留按游标跳转 |
| [`0058`](./0058-subagent-display-name-is-label.md) | 生效中 | 子会话优先显示委派标签，旧清册保持删除时的快照，在详情读取时补名。归档沿用此规则 |
| [`0060`](./0060-archive-tab-in-trash-panel.md) | 生效中 | 回收站面板承载归档档：只读展示 + 显式解除归档 + 删除进回收站 |
| [`0061`](./0061-archive-detail-reads-archived-root-closure.md) | 生效中 | 归档详情为什么允许只读已归档根的子会话闭包 |
| [`0062`](./0062-permanent-removal-drops-projection-cache.md) | 生效中 | 永久删除同步清理投影缓存，存量由维护档手动清理。`0108` 移除逐条删除回退 |
| [`0063`](./0063-read-path-liveness-is-shared.md) | 生效中 | 修订到达时标记失效，按可见性和需求合并重读。归档详情在重读时才清缓存，避免每次修订都发请求 |
| [`0064`](./0064-row-reads-follow-output-plan.md) | 生效中 | 行投影只为输出行做有界并发读取，摘要合计覆盖全部子会话。归档清单的批量读法见 `0081` |
| [`0065`](./0065-panel-tab-single-assembly-line.md) | 生效中 | 回收站和归档共用面板装配，状态各自独立。检索接线见 `0092`，维护档另走 `0099` |
| [`0067`](./0067-scene-installed-instance-only.md) | 生效中 | 场景只认安装的那一份：不懒建默认实例，测试每例换新 |
| [`0069`](./0069-write-progress-channel.md) | 生效中 | `/progress` 绕过写队列，客户端按动作与 id 交集认领进度。决定 2 的全局状态已改为每个 dispatcher 独立持有 |
| [`0070`](./0070-batch-scan-and-bounded-concurrency.md) | 生效中 | 批量永久删除的批级扫描与批内并发（预裁决 / 第二波补跑覆盖 delete / restore 调度） |
| [`0071`](./0071-drag-drop-delete-skips-confirm.md) | 生效中 | 拖放只认已登记的会话，拖动勾选项时移入整个选中集。范围勾选按 DOM 视觉序取段，资格仍由 `0034` 的登记表决定。确认规则见 `0072` |
| [`0072`](./0072-trash-move-is-immediate.md) | 生效中 | 移入回收站的直接入口统一即执行，取代 `0071` 的菜单确认。按条件移入仍须预览确认，见 `0082` |
| [`0073`](./0073-directory-move-transient-retry.md) | 生效中 | 会话目录搬移对瞬态占用做有界重试 |
| [`0074`](./0074-search-scans-on-demand.md) | 生效中 | 检索按需扫日志，不建索引。预览只保留目标消息、相邻两条和命中序号，执行通道见 `0128` |
| [`0076`](./0076-list-group-order-follows-workspace.md) | 生效中 | 清单的组间顺序跟工作区顺序，不跟组内事件 |
| [`0077`](./0077-failed-purge-restores-workspace-for-disk-members.md) | 生效中 | 永久删除失败时，为没有清册条目且目录仍在的成员补回工作区归属，保留用户的新归属。归档态见 `0040` |
| [`0078`](./0078-dir-measure-race-split-read-vs-write.md) | 生效中 | 递归测量遇到 ENOENT 时，预览可少算，删除前须复核根目录。按 `0094`，列表读快照，释放量预览才实测 |
| [`0080`](./0080-react-support-follows-two-generations.md) | 生效中 | 客户端半的 React 支持面跟着宿主两代走：peer 收 18 / 19、编译面只跟最新那代 |
| [`0081`](./0081-archive-list-single-pass-cached-rows.md) | 生效中 | 归档列表与检索首页共用单趟缓存读取，避免逐条重放日志。行投影见 `0064`，渐进渲染见 `0084`，宿主接口见 `0104` |
| [`0082`](./0082-filter-preview-and-manual-maintenance.md) | 生效中 | 按条件筛选预览为什么住维护卡、为什么保持纯手动 |
| [`0083`](./0083-batch-write-corpus-reads.md) | 生效中 | 批量写路径的语料读为什么收成批级一次（delete 快照 / purge 分候选） |
| [`0084`](./0084-archive-list-progressive-rendering.md) | 生效中 | 清单按组渐进渲染，选中时自动扩窗，兼顾动态行高、键盘导航与整组勾选 |
| [`0085`](./0085-filter-bulk-move-chunked-and-slow-tier.md) | 生效中 | 筛选后的批量移入按块串行提交，通道失败即停，分块大小的调整见 `0087` |
| [`0086`](./0086-cold-title-warm-uses-host-projection-cache.md) | 生效中 | 宿主提供冷日志回写时可补暖标题。两代接口差异和入口探测见 `0104`、`0105` |
| [`0087`](./0087-trash-manifest-batched-chunk-records.md) | 生效中 | 清册批量写入按块落盘，兼容旧单条记录。崩溃后按目录重建尚未落盘的行，部分元数据可能丢失 |
| [`0088`](./0088-batch-removal-presence-announcements.md) | 生效中 | 批量移入只在批尾通告可见会话和刚摘除的活体，回滚时撤回待发通告 |
| [`0089`](./0089-trash-ledger-removal-batch.md) | 生效中 | 多行永久删除按已落盘的批次收尾，恢复仍逐行写以便回滚。永久删除不重复发送离场事件，见 `0088` |
| [`0090`](./0090-body-gate-at-dispatch.md) | 生效中 | 请求体字段闸为什么在分发边界 |
| [`0091`](./0091-archive-search-resume-by-corpus-identity.md) | 生效中 | 归档检索按归档集顺序续页，复核规模和游标行，避免逐页重读所有标题 |
| [`0092`](./0092-panel-search-assembly-line.md) | 生效中 | 两档共用检索、跳转和还原点的管理。`0117` 允许多选时继续检索，结果切换为过滤后的清单 |
| [`0094`](./0094-trash-list-snapshot-bytes-and-release-preview.md) | 生效中 | 回收站列表显示移入时的清册合计，确认时再实测释放量。仅取代 `0027` 的列表测量，保留删除前的两次活体检查 |
| [`0096`](./0096-search-scan-port-is-required.md) | 生效中 | 扫描端口必装。`0128` 收窄决定 4，只有线程池不可用时才同步回退，已取消或单任务失败均不重跑 |
| [`0099`](./0099-two-track-families-for-panel-tabs.md) | 生效中 | 维护与可调项收口进主面板「维护」档，取消插件设置页入口；面板分壳 + 内容轨 / 维护面两层 |
| [`0101`](./0101-value-shapes-use-zod.md) | 生效中 | 线上值形状改用 zod，不再维护自研 schema DSL |
| [`0102`](./0102-feature-first-client-directories.md) | 生效中 | 浏览器半按功能切目录 |
| [`0103`](./0103-engineering-gates-and-boundaries.md) | 生效中 | 工程门：一条 gates 入口，判据按「判什么」分家 |
| [`0104`](./0104-dual-generation-projection-read.md) | 生效中 | 投影读取兼容两代宿主，0.3.x 不支持补暖。支持下限见 `0108` |
| [`0105`](./0105-capability-driven-warm-entry.md) | 生效中 | 激活时单独探测补暖能力。明确不支持才隐藏入口，未知时保留入口，不改变 `/ping` 契约 |
| [`0106`](./0106-styles-owned-by-apply-effect.md) | 生效中 | 样式随 `apply` 的 effect 装卸，避免热更新残留。按 `0108` 现已支持官方样式通道，旧版兼容限制已解除 |
| [`0107`](./0107-failure-text-codes-over-the-wire.md) | 生效中 | 失败文案过线只带码与参数，句子住浏览器半（取代旧通道边界与 0033 决定 3 的固定中文映射） |
| [`0108`](./0108-support-floor-0-2-2-rc-2.md) | 生效中 | 将 DSH 支持地板提高到 0.2.2-rc.2 |
| [`0109`](./0109-session-menu-actions-only.md) | 生效中 | 会话菜单只注册数据动作与图标 |
| [`0110`](./0110-config-through-native-schemastery.md) | 生效中 | 宿主通过 Schemastery 投影并校验配置，表单与激活校验共用 `CONFIG_LIMITS`。未知键见 `0111`，表单读写见 `0127` |
| [`0111`](./0111-config-unknown-keys-strip-and-warn.md) | 生效中 | 激活时剥离未知键并告警，已知值仍严格校验。决定 5 的 `/config` 写口已移除，见 `0125` |
| [`0113`](./0113-detail-message-copy.md) | 生效中 | 详情每条消息一颗复制：复制 `block.text` 原文、两级写入、三档活区反馈 |
| [`0115`](./0115-detail-block-copy.md) | 生效中 | 详情围栏代码块与工具参数 / 结果各一颗复制：取 hast 原文、去解析器尾换行、按块露出 |
| [`0117`](./0117-search-and-multiselect-coexist.md) | 生效中 | 检索与多选并存，按会话归属过滤清单。工具栏全选只影响可见行，已有勾选跨筛选保留 |
| [`0124`](./0124-agent-tool-permissions.md) | 生效中 | Agent 逐工具授权，审批与执行共用范围判据。撤权和工具重注册见 `0125`，表单授权与继承见 `0127` |
| [`0125`](./0125-live-settings.md) | 生效中 | 移除 `/config`，避免重复校验版本。仅配置叶子可热更新，撤权再开启不复用旧审批，已开始的文件操作不保证回滚。表单冲突见 `0127` |
| [`0127`](./0127-shared-settings-form.md) | 生效中 | 维护页订阅宿主表单，过期数值草稿须明确覆盖，权限须重新选择。取代 `0125` 的整表冻结，保留执行前复核 |
| [`0128`](./0128-search-scan-and-preview-share-worker.md) | 生效中 | 扫描和预览共用 worker 通道，`mode` 区分操作，`raw` 与 `events` 区分来源，两种来源共用命中和预览判据 |

</details>
