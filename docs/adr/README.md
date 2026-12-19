# 决策索引

本目录按编号收录全部 ADR：不设篇数上限，也没有归档目录。被取代的篇目不搬走，原地标 `Status: superseded by NNNN`、正文保留原样——它记的是当时的取舍与被否方案，供回查；结论以取代篇为准。

ADR 记的是**决策当时**的位置：篇目里的路径与符号可能已搬走，正文与锚点都不回改（见 `ADR-FORMAT.md`）；现行路径以 `ARCHITECTURE.md`、`AGENTS.md` 与代码为准。

索引负责三件事：每篇的编号、状态与一句话职责（编号表），按改动面从哪读起（导读），以及入口链接。why 正文与被否方案在篇目里，不在这里重复；写作、编号与取代规则见 [`ADR-FORMAT.md`](./ADR-FORMAT.md)。

## 改什么，先读哪几篇

全部篇目是决策账本，不是必读清单。动下面这几块之前先看对应的地基，其余篇目是它们在具体场景上的延伸。

| 要动的地方 | 先读 |
| --- | --- |
| 通道 / 路由 / 鉴权 | [`0033`](./0033-connection-fetch-route-and-host-auth.md)（exact Fetch 路由）、[`0053`](./0053-client-channel-single-outcome.md)（落地面只有一种）、[`0090`](./0090-body-gate-at-dispatch.md)（字段闸在分发边界） |
| 回收站 / 清册 / 目录搬移 | [`0008`](./0008-trash-independent-of-archive.md)（与归档解耦）、[`0012`](./0012-trash-ledger-owns-reconcile.md)（账本拥有对账）、[`0042`](./0042-storage-record-schema-promises-parse-only.md)（schema 只承诺 parse）、[`0039`](./0039-path-absence-is-enoent-not-read-error.md)（缺席只认 ENOENT / ENOTDIR） |
| 永久删除 / 附件 | [`0020`](./0020-attachment-lifecycle.md)（只清独占副本）、[`0041`](./0041-attachment-recheck-before-delete.md)（执行前复核引用）、[`0040`](./0040-failed-purge-restores-archive-state.md)（失败要把归档态放回） |
| 批量与写链 | [`0013`](./0013-write-settlement-by-action.md)（按 action 收尾）、[`0070`](./0070-batch-scan-and-bounded-concurrency.md)（批级扫描与并发）、[`0083`](./0083-batch-write-corpus-reads.md)（语料读收成批级一次） |
| 浏览器半状态 / 面板 | [`0067`](./0067-scene-installed-instance-only.md)（场景只认安装的那一份）、[`0102`](./0102-feature-first-client-directories.md)（按功能切目录）、[`0099`](./0099-two-track-families-for-panel-tabs.md)（维护面收口主面板） |
| 依赖 / 构建 / 门 | [`0103`](./0103-engineering-gates-and-boundaries.md)（门的分工）、[`0101`](./0101-value-shapes-use-zod.md)（值形状用 zod）、[`0080`](./0080-react-support-follows-two-generations.md)（React 两代）、[`0108`](./0108-support-floor-0-2-2-rc-2.md)（支持地板）、[`0111`](./0111-config-unknown-keys-strip-and-warn.md)（Config 用宿主 schema，未知键激活期宽容） |
| 检索扫描 / 预览 | [`0096`](./0096-search-scan-port-is-required.md)（扫描端口和回退边界）、[`0128`](./0128-search-scan-and-preview-share-worker.md)（日志与归档事件共用扫描、预览通道） |

导读只指地基，篇目状态与取代关系以编号表为准。完整的编号表如下。

| 篇 | 状态 | 管什么 |
| --- | --- | --- |
| [`0001`](./0001-group-membership-has-one-home.md) | 生效中 | 组语义只有一个家：`src/server/services/trash/groups.ts` |
| [`0002`](./0002-batch-and-journal-own-the-request.md) | 生效中 | 「这一批」与「一次移动」各有自己的 module |
| [`0003`](./0003-wire-owns-the-online-shape.md) | 被 0068 取代 | 线上形状的家是 `src/shared/wire.ts`，投影显式写一遍 |
| [`0004`](./0004-route-table-is-one-record.md) | 生效中 | 路由表是一条记录，`dispatch` 读它 |
| [`0005`](./0005-member-presence-has-one-home.md) | 被 0019 取代 | 成员离场 / 归位通告收进一个家（现为 `src/server/deps.ts` 的 `CoreDeps.presence`） |
| [`0006`](./0006-permanent-removal-plan.md) | 被 0027 取代 | 永久删除的计划与执行只有一个家：`src/server/services/verbs/permanent-removal.ts` |
| [`0007`](./0007-host-port-roles-and-corpus-absence.md) | 被 0019 取代 | 宿主端口按角色切成三片：身份、在场、语料（缺席显式成 `CorpusRead`） |
| [`0008`](./0008-trash-independent-of-archive.md) | 生效中 | 回收站与归档解耦：删除完整摘除活体，恢复走冷 resume |
| [`0009`](./0009-plugin-prefix-route-instead-of-remote.md) | 被 0033 取代 | 通道走插件专属前缀路由，不挂官方 `remote.<namespace>` |
| [`0010`](./0010-docs-layering-and-history.md) | 被 0011 取代 | 文档分层：当前事实、裁决与历史各归一个家，过程工件不入库 |
| [`0011`](./0011-docs-standard-single-source.md) | 被 0024 取代 | 文档标准单源：核心文件、ADR 格式与文档门清单 |
| [`0012`](./0012-trash-ledger-owns-reconcile.md) | 生效中 | 清册读只有一个入口：ledger 拥有对账 |
| [`0013`](./0013-write-settlement-by-action.md) | 生效中 | 写入收尾按 action 收进 settlement |
| [`0014`](./0014-restore-announcement-by-ids.md) | 生效中 | 恢复通告收成一条按 id 的方法：会话表预取归 adapter |
| [`0015`](./0015-visible-rows-render-as-snapshot.md) | 被 0034 取代 | 宿主可见行的渲染读数走快照订阅，DOM 观察留在适配器 |
| [`0016`](./0016-post-write-rescan-derived-from-outcome.md) | 被 0021 取代 | 写后要不要重扫残留，由这次的写入结果派生 |
| [`0017`](./0017-undo-toast-write-seats-cycle.md) | 被 0018 取代 | 撤销横幅与写入座位之间的 import 环按 init-safe 收下 |
| [`0018`](./0018-undo-notices-own-the-store.md) | 生效中 | 撤销通知台独立于 Toast 组件 |
| [`0019`](./0019-presence-capability-split.md) | 生效中 | 在场能力从宿主端口里拆成 CoreDeps.presence |
| [`0020`](./0020-attachment-lifecycle.md) | 生效中 | 附件只随永久删除清理独占的 .dsh 副本 |
| [`0021`](./0021-maintenance-settings.md) | 被 0099 取代 | 孤儿会话、孤儿附件与孤儿投影缓存只在插件设置页手动检查/清理，共住一张维护卡 |
| [`0022`](./0022-non-loopback-clients-ride-host-identity.md) | 被 0033 取代 | 非回环客户端的门禁对齐宿主：归属自己判，身份承 connection |
| [`0023`](./0023-host-is-the-only-unforgeable-authority.md) | 被 0033 取代 | Host 是唯一不可伪造的归属头：回环 socket 不构成豁免 |
| [`0024`](./0024-doc-standard-and-doc-gates.md) | 被 0100 取代 | 文档标准固定为一套：核心文件清单、界面规格与三件套文档门 |
| [`0025`](./0025-github-release-artifact-channel.md) | 生效中 | 源码装的第二条渠道：GitHub Release 挂预构建 tarball |
| [`0026`](./0026-trash-detail-dialogue-full.md) | 生效中 | 回收站详情改为对话全量：块投影、折叠与游标分页 |
| [`0027`](./0027-permanent-removal-live-recheck.md) | 被 0094 取代 | 永久删除仍是计划 + 执行器，活体准入在计划期与首笔写前各查一次 |
| [`0028`](./0028-trash-list-grid-aria.md) | 生效中 | 清单的 ARIA 模式是 grid，行内动作不进 option |
| [`0029`](./0029-subagent-detail-entry.md) | 被 0055 取代 | 子会话的查看入口住详情不住清单 |
| [`0030`](./0030-strict-compiler-tiers-and-single-gates.md) | 被 0103 取代 | 编译器档位一次开齐，lint 门与发版门收成同一条 gates |
| [`0031`](./0031-read-path-does-not-pay-ledger-attribution.md) | 生效中 | 只读清单不吃账本归属，字节口径仍同源 |
| [`0032`](./0032-route-deps-slices-are-runtime-facts.md) | 生效中 | 路由行声明 deps 切片，读段拿不到删除能力与时钟 |
| [`0033`](./0033-connection-fetch-route-and-host-auth.md) | 生效中 | 通道只走宿主 connection 的 exact Fetch 路由 |
| [`0034`](./0034-batch-visible-rows-from-slots.md) | 生效中 | 批量选择的可见行从 slot 注册读，DOM 只留点击守卫 |
| [`0035`](./0035-attachment-reads-through-host-attachments.md) | 生效中 | 附件读取走宿主 attachments 服务，直接 fs 只留 fallback |
| [`0036`](./0036-main-view-subscribe-instead-of-poll.md) | 生效中 | 主视图重开等摘要用 snapshot subscribe，不再轮询 |
| [`0037`](./0037-options-through-local-standard-schema-config.md) | 被 0110 取代 | 可调项走本地 Standard Schema 的 Config，不引宿主 schema 库 |
| [`0038`](./0038-subagent-membership-is-origin.md) | 生效中 | 组员判据是 origin:'subagent'，parentSession 只是谱系记录 |
| [`0039`](./0039-path-absence-is-enoent-not-read-error.md) | 生效中 | 路径缺席只认 ENOENT / ENOTDIR：`FsPort.exists` 不再把读错误折成「没有」 |
| [`0040`](./0040-failed-purge-restores-archive-state.md) | 生效中 | 失败的永久删除要把归档态放回去（目录仍不回滚） |
| [`0041`](./0041-attachment-recheck-before-delete.md) | 生效中 | 附件计划在执行期复核：删对象之前重扫剩余引用 |
| [`0042`](./0042-storage-record-schema-promises-parse-only.md) | 生效中 | 清册记录 schema 只承诺 `valueSchema.parse` |
| [`0043`](./0043-options-form-through-config-route.md) | 部分被 0125 取代 | 可调项表单走自绘视图 + `/config` 读/写段（落点后随 0099 迁入主面板「维护」档） |
| [`0044`](./0044-third-party-notices-and-screenshots-shipped.md) | 生效中 | 第三方许可声明与 README 截图随包发布 |
| [`0045`](./0045-patch-row-id-carries-plugin-prefix.md) | 生效中 | patch 行 id 带插件专属前缀，接受一次有意的破坏性改名 |
| [`0046`](./0046-manifest-public-face-and-private-ledger.md) | 生效中 | 清单的公开面只放官方字段，真机代次账本移入私有命名空间 |
| [`0047`](./0047-detail-work-step-modes.md) | 被 0054 取代 | 详情的工作步骤为什么抄宿主四档、简洁档为什么联动分页 |
| [`0048`](./0048-trash-first-paint-snapshot.md) | 生效中 | 回收站面板跨挂载先画上一份成功读数 |
| [`0049`](./0049-trash-detail-hold.md) | 生效中 | 换条目时保持上一条已就绪的详情 |
| [`0050`](./0050-trash-switch-geometry.md) | 生效中 | 切换不重排版面：预留滚动条槽、回顶与首帧前自动选中 |
| [`0051`](./0051-trash-intent-prefetch.md) | 生效中 | 悬停或聚焦 150ms 后再预取详情 |
| [`0052`](./0052-confirm-dialog-shell.md) | 生效中 | 各张确认框共用一个页脚壳 |
| [`0053`](./0053-client-channel-single-outcome.md) | 生效中 | 浏览器半的取数通道只有一种落地面 |
| [`0054`](./0054-prompt-rail-replaces-load-older.md) | 被 0057 取代 | 详情的分页按钮为什么换成右缘的提问轨 |
| [`0055`](./0055-subagent-section-collapsed-by-default.md) | 被 0116 取代 | 子会话段默认收起，标题排挂常驻计数徽标 |
| [`0056`](./0056-gate-run-discriminated-union.md) | 生效中 | 写闸的落地面用判别联合，不用 `undefined` 兼职「没跑」 |
| [`0057`](./0057-load-older-button-returns.md) | 生效中 | 「加载更早」为什么回到工具栏、滚到顶为什么不再自动补页（30px 提问轨的形态一条被 0112 取代） |
| [`0058`](./0058-subagent-display-name-is-label.md) | 生效中 | 子会话的回收站显示名按 `subagent` label 起，与工作中同名 |
| [`0059`](./0059-session-menu-registration-exception.md) | 被 0109 取代 | 会话菜单注册为什么从组合根分出去 |
| [`0060`](./0060-archive-tab-in-trash-panel.md) | 生效中 | 回收站面板承载归档档：只读展示 + 显式解除归档 + 删除进回收站 |
| [`0061`](./0061-archive-detail-reads-archived-root-closure.md) | 生效中 | 归档详情为什么允许只读已归档根的子会话闭包 |
| [`0062`](./0062-permanent-removal-drops-projection-cache.md) | 生效中 | 永久删除为什么逐会话带走投影缓存、存量为什么只由维护卡手动清 |
| [`0063`](./0063-read-path-liveness-is-shared.md) | 生效中 | 失效是事实、读是动作：三个读路径共用一条重读生命周期 |
| [`0064`](./0064-row-reads-follow-output-plan.md) | 生效中 | 行读数按输出计划读：批量面 / 逐行面 / 合计三段，逐行读有界 |
| [`0065`](./0065-panel-tab-single-assembly-line.md) | 生效中 | 面板两档共用一条「档」装配线，四格版面只写一份 |
| [`0066`](./0066-client-scene-seam.md) | 被 0067 取代 | 浏览器半的跨槽位现场收成可实例化的场景，默认实例只为兼容兜底 |
| [`0067`](./0067-scene-installed-instance-only.md) | 生效中 | 场景只认安装的那一份：不懒建默认实例，测试每例换新 |
| [`0068`](./0068-value-schema-owns-apply-values.md) | 被 0101 取代 | `/apply` 成功值由本地 schema 声明一次，wire 只派生类型与判形 |
| [`0069`](./0069-write-progress-channel.md) | 生效中 | 写入进度为什么走 `/progress` 纯读段 + 全局一份记录器 |
| [`0070`](./0070-batch-scan-and-bounded-concurrency.md) | 生效中 | 批量永久删除的批级扫描与批内并发（预裁决 / 第二波补跑覆盖 delete / restore 调度） |
| [`0071`](./0071-drag-drop-delete-skips-confirm.md) | 被 0072 取代 | 拖进回收站即删，不弹确认框 |
| [`0072`](./0072-trash-move-is-immediate.md) | 生效中 | 移入回收站的直接入口统一即执行，不弹确认框 |
| [`0073`](./0073-directory-move-transient-retry.md) | 生效中 | 会话目录搬移对瞬态占用做有界重试 |
| [`0074`](./0074-search-scans-on-demand.md) | 生效中 | 检索按需扫日志，不建索引。预览只保留目标消息、相邻两条和命中序号，执行通道见 `0128` |
| [`0075`](./0075-search-state-is-a-panel-view.md) | 被 0117 取代 | 检索态是面板的一个视图，不是新入口 |
| [`0076`](./0076-list-group-order-follows-workspace.md) | 生效中 | 清单的组间顺序跟工作区顺序，不跟组内事件 |
| [`0077`](./0077-failed-purge-restores-workspace-for-disk-members.md) | 生效中 | 失败的永久删除要把盘上成员的工作区归属补回去 |
| [`0078`](./0078-dir-measure-race-split-read-vs-write.md) | 生效中 | 目录测量的 ENOENT 竞态：读路径折叠成「不在」，写计划复核根目录后响亮失败 |
| [`0079`](./0079-browser-half-layers-and-two-dir-forms.md) | 被 0102 取代 | 浏览器半为什么按层切目录、目录为什么只有模块与库两种形态 |
| [`0080`](./0080-react-support-follows-two-generations.md) | 生效中 | 客户端半的 React 支持面跟着宿主两代走：peer 收 18 / 19、编译面只跟最新那代 |
| [`0081`](./0081-archive-list-single-pass-cached-rows.md) | 生效中 | 归档列表与投影读为什么走单趟内存缓存 |
| [`0082`](./0082-filter-preview-and-manual-maintenance.md) | 生效中 | 按条件筛选预览为什么住维护卡、为什么保持纯手动 |
| [`0083`](./0083-batch-write-corpus-reads.md) | 生效中 | 批量写路径的语料读为什么收成批级一次（delete 快照 / purge 分候选） |
| [`0084`](./0084-archive-list-progressive-rendering.md) | 生效中 | 归档清单为什么组内渐进渲染而不是虚拟滚动 |
| [`0085`](./0085-filter-bulk-move-chunked-and-slow-tier.md) | 生效中 | 筛选确认后的批量移入为什么分块执行、为什么走慢请求档 |
| [`0086`](./0086-cold-title-warm-uses-host-projection-cache.md) | 生效中 | 冷标题补暖为什么走宿主的 `sessionProjectionCache.coldSnapshot` |
| [`0087`](./0087-trash-manifest-batched-chunk-records.md) | 生效中 | 回收站清册为什么按批分记录写 |
| [`0088`](./0088-batch-removal-presence-announcements.md) | 生效中 | 批量搬移的离场通告为什么攒批、只发可见会话 |
| [`0089`](./0089-trash-ledger-removal-batch.md) | 生效中 | 清册摘除为什么按批落一次盘 |
| [`0090`](./0090-body-gate-at-dispatch.md) | 生效中 | 请求体字段闸为什么在分发边界 |
| [`0091`](./0091-archive-search-resume-by-corpus-identity.md) | 生效中 | 归档检索续页为什么只验语料身份 |
| [`0092`](./0092-panel-search-assembly-line.md) | 生效中 | 面板检索态为什么收进「档」的装配线 |
| [`0093`](./0093-wire-row-shapes-as-schemas.md) | 被 0101 取代 | 线上行形状为什么用 schema 声明 |
| [`0094`](./0094-trash-list-snapshot-bytes-and-release-preview.md) | 生效中 | 回收站列表为什么只出「移入时合计」，实测字节为什么只在确认时算 |
| [`0095`](./0095-support-floor-0-2-0-rc-2.md) | 被 0108 取代 | 支持地板为什么抬到 0.2.0-rc.2，0.1.x 为什么直接移出支持面 |
| [`0096`](./0096-search-scan-port-is-required.md) | 生效中 | 扫描端口必装。`0128` 收窄决定 4，只有线程池不可用时才同步回退，已取消或单任务失败均不重跑 |
| [`0099`](./0099-two-track-families-for-panel-tabs.md) | 生效中 | 维护与可调项收口进主面板「维护」档，取消插件设置页入口；面板分壳 + 内容轨 / 维护面两层（取代 0021 落点） |
| [`0100`](./0100-gates-live-in-scripts-not-meta-tests.md) | 被 0103 取代 | 门禁分三种家：行为归 vitest、结构与包装归 scripts、只钉字面量的不设门 |
| [`0101`](./0101-value-shapes-use-zod.md) | 生效中 | 线上值形状改用 zod，不再维护自研 schema DSL |
| [`0102`](./0102-feature-first-client-directories.md) | 生效中 | 浏览器半按功能切目录（取代 0079） |
| [`0103`](./0103-engineering-gates-and-boundaries.md) | 生效中 | 工程门：一条 gates 入口，判据按「判什么」分家 |
| [`0104`](./0104-dual-generation-projection-read.md) | 生效中 | 投影读面按两代宿主收口；0.3.x 补暖不可用，窗口盖到 0.4.0 线前 |
| [`0105`](./0105-capability-driven-warm-entry.md) | 生效中 | 补暖入口按宿主能力隐藏：只读 `/capabilities` 探测一次，未知时保持旧行为 |
| [`0106`](./0106-styles-owned-by-apply-effect.md) | 生效中 | 样式由 `apply` 的 effect 装载与摘除；工厂零副作用，不用宿主 `meta().stylesheets` |
| [`0107`](./0107-failure-text-codes-over-the-wire.md) | 生效中 | 失败文案过线只带码与参数，句子住浏览器半（取代 0009 边界与 0033 决定 3 的固定中文映射） |
| [`0108`](./0108-support-floor-0-2-2-rc-2.md) | 生效中 | 将 DSH 支持地板提高到 0.2.2-rc.2（取代 0095） |
| [`0109`](./0109-session-menu-actions-only.md) | 生效中 | 会话菜单只注册数据动作与图标（取代 0059） |
| [`0110`](./0110-config-through-native-schemastery.md) | 部分被 0125 取代 | 可调项 Config 为什么改回 native Schemastery：宿主投影、激活校验与自绘表单各归哪一层（取代 0037；未知键拒绝一条被 0111 反转）（0125 改为逐字段热更新） |
| [`0111`](./0111-config-unknown-keys-strip-and-warn.md) | 部分被 0125 取代 | 激活期剥离未知配置项并告警，已知值仍响亮失败（反转 0110 决定 3 的未知键拒绝）（0125 收窄可写路径） |
| [`0112`](./0112-question-outline-replaces-rail.md) | 部分被 0118 取代 | 详情右缘从 30px 刻度轨换成文字提问目录：宽面板常驻列、窄面板药丸 + 抽屉（取代 0057 决定 3 的轨道形态；气泡与限行一条被 0114 取代） |
| [`0113`](./0113-detail-message-copy.md) | 生效中 | 详情每条消息一颗复制：复制 `block.text` 原文、两级写入、三档活区反馈 |
| [`0114`](./0114-outline-preview-height.md) | 生效中 | 提问目录按预览自然增高（取代 0112 的气泡与限行） |
| [`0115`](./0115-detail-block-copy.md) | 生效中 | 详情围栏代码块与工具参数 / 结果各一颗复制：取 hast 原文、去解析器尾换行、按块露出 |
| [`0116`](./0116-detail-first-screen-prioritizes-body.md) | 部分被 0118、0119、0121 取代 | 详情首屏让给正文：会话信息收进右缘弹层，子会话徽标随元信息行进 sticky 标题区（取代 0055） |
| [`0117`](./0117-search-and-multiselect-coexist.md) | 生效中 | 检索与多选并存：多选态保留检索框，命中收成可勾选清单，勾选跨筛选保留（取代 0075） |
| [`0118`](./0118-list-shelf-and-fixed-detail-controls.md) | 部分被 0119 取代 | 回收站清单收成浅色货架、清单列流式 24%，详情档位与提问目录开关钉在固定槽位（部分取代 0112 / 0116） |
| [`0119`](./0119-layout-fixed-headline-and-timeline-outline.md) | 部分被 0120、0122、0123、0126 取代 | 面板版式：固定标题区、编号提问、时间轴目录、浮出行内动作与维护固定头尾（部分取代 0116 / 0118） |
| [`0120`](./0120-detail-tools-anchor.md) | 生效中 | 视图档位与提问目录开关固定在详情栏右上角，独立于正文居中和标题换行（部分取代 0119） |
| [`0121`](./0121-subagent-list-in-detail-sheet.md) | 生效中 | 子会话列表从正文移到右侧弹层，标题下只留一个带计数的入口（部分取代 0116） |
| [`0122`](./0122-host-search-shortcut.md) | 生效中 | 面板检索快捷键交给宿主注册，默认不绑定 |
| [`0123`](./0123-mobile-touch-layout.md) | 生效中 | 手机触屏版式：行内动作横排、抽屉与弹层按面板顶缘避让宿主顶栏、自绘勾选框（部分取代 0119） |
| [`0124`](./0124-agent-tool-permissions.md) | 生效中 | Agent 逐工具授权，审批与执行共用同一组语义（0125 改为动态注册和宿主版本校验） |
| [`0125`](./0125-live-settings.md) | 被 0127 取代 | 可调项和权限交给宿主设置服务逐字段保存，执行前复核授权 |
| [`0126`](./0126-maintenance-layout.md) | 生效中 | 维护正文随面板伸缩，短值控件独立限宽（部分取代 0119） |
| [`0127`](./0127-shared-settings-form.md) | 生效中 | 维护页订阅宿主表单，按字段复核过期草稿和继承的授权 |
| [`0128`](./0128-search-scan-and-preview-share-worker.md) | 生效中 | 扫描和预览共用 worker 通道，`mode` 区分操作，`raw` 与 `events` 区分来源，两种来源共用命中和预览判据 |
