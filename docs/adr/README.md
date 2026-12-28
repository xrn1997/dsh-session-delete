# 决策索引

现行重要决定及其理由都保留在本目录。按改动面查导读，再按需查编号表。

历史正文和发布日志里的旧号仍指向当时的决定。需要回顾已移除的方案时，用 `git log -1 -p -- "docs/adr/NNNN-*.md"` 在完整历史中查阅已删除的原文。

正文和锚点保留决策当时的记录，现行路径以 `ARCHITECTURE.md` 和代码为准。局部变化见编号表「管什么」列。写作与取代规则见 [`ADR-FORMAT.md`](./ADR-FORMAT.md)。

## 改什么，先读哪几篇

| 要动的地方 | 先读 |
| --- | --- |
| 通道 / 路由 / 鉴权 | [`0003`](./0003-wire-owns-the-online-shape.md)（清册与线上投影）、[`0033`](./0033-connection-fetch-route-and-host-auth.md)（exact Fetch 路由）、[`0053`](./0053-client-channel-single-outcome.md)（落地面只有一种）、[`0090`](./0090-body-gate-at-dispatch.md)（字段闸在分发边界）、[`0032`](./0032-route-deps-slices-are-runtime-facts.md)（读写能力隔离）、[`0004`](./0004-route-table-is-one-record.md)（路由记录） |
| 回收站 / 清册 / 目录搬移 | [`0008`](./0008-trash-independent-of-archive.md)（与归档解耦）、[`0012`](./0012-trash-ledger-owns-reconcile.md)（账本拥有对账）、[`0042`](./0042-storage-record-schema-promises-parse-only.md)（schema 只承诺 parse）、[`0039`](./0039-path-absence-is-enoent-not-read-error.md)（缺席只认 ENOENT / ENOTDIR）、[`0001`](./0001-group-membership-has-one-home.md)（根行与删除范围）、[`0087`](./0087-trash-manifest-batched-chunk-records.md)（清册分块与崩溃恢复）、[`0130`](./0130-dependent-child-includes-side.md)（side 也是组员） |
| 永久删除 / 附件 | [`0027`](./0027-permanent-removal-live-recheck.md)（计划与首笔写前复查）、[`0020`](./0020-attachment-lifecycle.md)（只清独占副本）、[`0131`](./0131-session-owned-attachment-lifecycle.md)（会话语料引用源、普通文件与请求缓存）、[`0021`](./0021-maintenance-settings.md)（孤儿附件清理）、[`0041`](./0041-attachment-recheck-before-delete.md)（执行前复核引用）、[`0040`](./0040-failed-purge-restores-archive-state.md)（失败要把归档态放回）、[`0078`](./0078-dir-measure-race-split-read-vs-write.md)（目录消失时的复核）、[`0089`](./0089-trash-ledger-removal-batch.md)（清册批量摘除） |
| 批量与写链 | [`0013`](./0013-write-settlement-by-action.md)（按 action 收尾）、[`0070`](./0070-batch-scan-and-bounded-concurrency.md)（批级扫描与并发）、[`0083`](./0083-batch-write-corpus-reads.md)（语料读收成批级一次）、[`0085`](./0085-filter-bulk-move-chunked-and-slow-tier.md)（分块与失败停跑）、[`0005`](./0005-member-presence-has-one-home.md)（回滚通告）、[`0088`](./0088-batch-removal-presence-announcements.md)（离场通告）、[`0002`](./0002-batch-and-journal-own-the-request.md)（批次与单次搬移）、[`0069`](./0069-write-progress-channel.md)（写入进度） |
| 归档与检索 | [`0074`](./0074-search-scans-on-demand.md)（按需扫描）、[`0104`](./0104-dual-generation-projection-read.md)（宿主投影接口）、[`0081`](./0081-archive-list-single-pass-cached-rows.md)（归档单趟读取）、[`0091`](./0091-archive-search-resume-by-corpus-identity.md)（续页与语料变更）、[`0064`](./0064-row-reads-follow-output-plan.md)（有界行投影）、[`0058`](./0058-subagent-display-name-is-label.md)（子会话显示名） |
| 浏览器半状态 / 面板 | [`0067`](./0067-scene-installed-instance-only.md)（场景只认安装的那一份）、[`0102`](./0102-feature-first-client-directories.md)（按功能切目录）、[`0099`](./0099-two-track-families-for-panel-tabs.md)（维护面收口主面板）、[`0065`](./0065-panel-tab-single-assembly-line.md)（两档装配）、[`0063`](./0063-read-path-liveness-is-shared.md)（失效与重读） |
| 依赖 / 构建 / 门 | [`0103`](./0103-engineering-gates-and-boundaries.md)（门的分工）、[`0101`](./0101-value-shapes-use-zod.md)（值形状用 zod）、[`0080`](./0080-react-support-follows-two-generations.md)（React 两代）、[`0108`](./0108-support-floor-0-2-2-rc-2.md)（支持地板）、[`0111`](./0111-config-unknown-keys-strip-and-warn.md)（Config 用宿主 schema，未知键激活期宽容） |
| 宿主端口 / 授权 / 热更新 | [`0007`](./0007-host-port-roles-and-corpus-absence.md)（语料缺席）、[`0019`](./0019-presence-capability-split.md)（在场能力）、[`0124`](./0124-agent-tool-permissions.md)（审批与执行范围）、[`0125`](./0125-live-settings.md)（撤权与重注册）、[`0127`](./0127-shared-settings-form.md)（表单冲突）、[`0129`](./0129-agent-tools-drop-workspace-scope.md)（取消工作区范围校验） |
| 宿主 / 配置 / 可见会话 | [`0045`](./0045-patch-row-id-carries-plugin-prefix.md)（配置行身份）、[`0034`](./0034-batch-visible-rows-from-slots.md)（可见行来源）、[`0019`](./0019-presence-capability-split.md)（按 id 恢复通告）、[`0008`](./0008-trash-independent-of-archive.md)（撤销后等摘要重开）、[`0105`](./0105-capability-driven-warm-entry.md)（补暖能力） |
| 检索扫描 / 预览 | [`0096`](./0096-search-scan-port-is-required.md)（扫描端口和回退边界）、[`0128`](./0128-search-scan-and-preview-share-worker.md)（日志与归档事件共用扫描、预览通道） |
| 清单 / 详情 / 多选 | [`0028`](./0028-trash-list-grid-aria.md)（行内操作与键盘）、[`0084`](./0084-archive-list-progressive-rendering.md)（渐进渲染）、[`0029`](./0029-subagent-detail-entry.md)（子会话导航）、[`0057`](./0057-load-older-button-returns.md)（详情补页）、[`0092`](./0092-panel-search-assembly-line.md)（检索还原）、[`0071`](./0071-drag-drop-delete-skips-confirm.md)（拖放与范围勾选）、[`0117`](./0117-search-and-multiselect-coexist.md)（多选范围）、[`0132`](./0132-search-result-multiselect.md)（检索结果按组操作） |

<details>
<summary>完整编号表与局部变化</summary>
<table>
<thead><tr><th>篇</th><th width="90">状态</th><th>管什么</th></tr></thead>
<tbody>
<tr><td><a href="./0001-group-membership-has-one-home.md"><code>0001</code></a></td><td>生效中</td><td>只允许组根收纳子条目。展示、恢复和永久删除共用分组规则，避免误删嵌套组的孙代</td></tr>
<tr><td><a href="./0002-batch-and-journal-own-the-request.md"><code>0002</code></a></td><td>生效中</td><td>批次负责同批幂等与结果，单次搬移记录回滚步骤。并发调度见 <code>0070</code>，清册写入与摘除见 <code>0087</code>、<code>0089</code></td></tr>
<tr><td><a href="./0003-wire-owns-the-online-shape.md"><code>0003</code></a></td><td>生效中</td><td>清册与线上行分开定义，显式选择对外字段，必填键跟随清册接口。值校验见 <code>0101</code>，请求体见 <code>0090</code>，列表字节见 <code>0094</code></td></tr>
<tr><td><a href="./0004-route-table-is-one-record.md"><code>0004</code></a></td><td>生效中</td><td>分发从路由记录读取方法、纯度与处理方式。动作纯度取自共享动作表，依赖裁剪和请求体校验见 <code>0032</code>、<code>0090</code></td></tr>
<tr><td><a href="./0005-member-presence-has-one-home.md"><code>0005</code></a></td><td>生效中</td><td>回滚后按实际搬移结果通告。目录与工作区归属都恢复才发归位。能力拆分见 <code>0019</code>，批量和永久删除通告见 <code>0088</code></td></tr>
<tr><td><a href="./0007-host-port-roles-and-corpus-absence.md"><code>0007</code></a></td><td>生效中</td><td>宿主端口按角色划分，<code>CorpusRead</code> 区分语料缺席与空集合。移入可只处理父会话，孤儿检查必须报错。在场能力按 <code>0019</code> 分离，投影缓存见 <code>0062</code></td></tr>
<tr><td><a href="./0008-trash-independent-of-archive.md"><code>0008</code></a></td><td>生效中</td><td>回收站与归档解耦，移入时摘除活体，恢复走冷 resume。撤销后等摘要可见再重开，用户另选时让位</td></tr>
<tr><td><a href="./0012-trash-ledger-owns-reconcile.md"><code>0012</code></a></td><td>生效中</td><td>清册读只有一个入口：ledger 拥有对账</td></tr>
<tr><td><a href="./0013-write-settlement-by-action.md"><code>0013</code></a></td><td>生效中</td><td>写入收尾按 action 收进 settlement</td></tr>
<tr><td><a href="./0019-presence-capability-split.md"><code>0019</code></a></td><td>生效中</td><td>在场能力独立于宿主端口。恢复通告只传 id 列表，适配器每批读取一次摘要。回滚判据见 <code>0005</code>，语料缺席见 <code>0007</code></td></tr>
<tr><td><a href="./0020-attachment-lifecycle.md"><code>0020</code></a></td><td>生效中</td><td>永久删除只清独占的图片副本；现行附件范围（普通文件、请求缓存）与引用判据按 <code>0131</code> 扩大。删前复核见 <code>0041</code>，独立的孤儿附件清理见 <code>0021</code></td></tr>
<tr><td><a href="./0021-maintenance-settings.md"><code>0021</code></a></td><td>生效中</td><td>维护由用户手动触发。孤儿附件的预览限条数，清理时重新扫描全部对象，不能用旧报告决定删什么；附件范围（普通文件、请求缓存、报告文件名）与引用源按 <code>0131</code> 扩大。入口按 <code>0099</code> 移入维护档</td></tr>
<tr><td><a href="./0025-github-release-artifact-channel.md"><code>0025</code></a></td><td>生效中</td><td>源码装的第二条渠道：GitHub Release 挂预构建 tarball</td></tr>
<tr><td><a href="./0026-trash-detail-dialogue-full.md"><code>0026</code></a></td><td>生效中</td><td>回收站详情按块投影并用游标分页。子会话导航见 <code>0029</code>，四档折叠和简洁档补页见 <code>0057</code></td></tr>
<tr><td><a href="./0027-permanent-removal-live-recheck.md"><code>0027</code></a></td><td>生效中</td><td>永久删除分只读计划和执行器，计划期与首笔写前各查一次活体，防止误删扫描期间恢复活动的会话。测量竞态见 <code>0078</code>，列表与预览见 <code>0094</code>，通告见 <code>0088</code></td></tr>
<tr><td><a href="./0028-trash-list-grid-aria.md"><code>0028</code></a></td><td>生效中</td><td>清单用 ARIA grid 保留行内动作和勾选框的可访问语义，键盘按行导航</td></tr>
<tr><td><a href="./0029-subagent-detail-entry.md"><code>0029</code></a></td><td>生效中</td><td>子会话摘要随父详情返回。单级查看孩子不改变选中行和整组操作范围。从标题下的计数按钮打开子会话侧栏，归档寻址见 <code>0061</code></td></tr>
<tr><td><a href="./0032-route-deps-slices-are-runtime-facts.md"><code>0032</code></a></td><td>生效中</td><td>按路由裁剪实际依赖，读段拿不到文件删除能力和时钟。原配置切片随 <code>/config</code> 移除，见 <code>0125</code></td></tr>
<tr><td><a href="./0033-connection-fetch-route-and-host-auth.md"><code>0033</code></a></td><td>生效中</td><td>通道只走宿主 connection 的 exact Fetch 路由</td></tr>
<tr><td><a href="./0034-batch-visible-rows-from-slots.md"><code>0034</code></a></td><td>生效中</td><td>宿主槽位登记决定哪些行可选。点击和拖动按 DOM 命中行，范围勾选按 DOM 视觉序取段，见 <code>0071</code></td></tr>
<tr><td><a href="./0035-attachment-reads-through-host-attachments.md"><code>0035</code></a></td><td>生效中</td><td>附件读取走宿主 attachments 服务，直接 fs 只留 fallback</td></tr>
<tr><td><a href="./0038-subagent-membership-is-origin.md"><code>0038</code></a></td><td>生效中</td><td>组员判定看 origin 不看 parentSession（普通 fork 不跟随）；<code>side</code> 由 <code>0130</code> 纳入依赖子会话</td></tr>
<tr><td><a href="./0039-path-absence-is-enoent-not-read-error.md"><code>0039</code></a></td><td>生效中</td><td>路径缺席只认 ENOENT / ENOTDIR：<code>FsPort.exists</code> 不再把读错误折成「没有」</td></tr>
<tr><td><a href="./0040-failed-purge-restores-archive-state.md"><code>0040</code></a></td><td>生效中</td><td>永久删除失败时，目录仍在的会话恢复原归档态，已删除的目录不回滚。工作区归属见 <code>0077</code></td></tr>
<tr><td><a href="./0041-attachment-recheck-before-delete.md"><code>0041</code></a></td><td>生效中</td><td>删对象前复核成员、各代日志及文件修订。引用源见 <code>0131</code>，缺少宿主语料能力时保留 JSON 回退</td></tr>
<tr><td><a href="./0042-storage-record-schema-promises-parse-only.md"><code>0042</code></a></td><td>生效中</td><td>清册记录只提供 <code>valueSchema.parse</code>，避免另写一份字段表。线上值已用 zod，见 <code>0101</code></td></tr>
<tr><td><a href="./0045-patch-row-id-carries-plugin-prefix.md"><code>0045</code></a></td><td>生效中</td><td>patch 行 id 带插件前缀，避免 profile 寻址冲突。旧覆盖项须同步改名，升级说明见发布日志</td></tr>
<tr><td><a href="./0046-manifest-public-face-and-private-ledger.md"><code>0046</code></a></td><td>生效中</td><td>清单的公开面只放官方字段，真机代次账本移入私有命名空间</td></tr>
<tr><td><a href="./0048-trash-first-paint-snapshot.md"><code>0048</code></a></td><td>生效中</td><td>面板重挂时先显示上一次成功的清单、选中和详情。重读失败清空，现场由 <code>0067</code> 的场景实例持有</td></tr>
<tr><td><a href="./0053-client-channel-single-outcome.md"><code>0053</code></a></td><td>生效中</td><td>浏览器半的取数通道只有一种落地面</td></tr>
<tr><td><a href="./0057-load-older-button-returns.md"><code>0057</code></a></td><td>生效中</td><td>详情分页由显式动作触发，简洁档按需限次补页。决定 3 的刻度轨已换成文字提问目录，保留按游标跳转</td></tr>
<tr><td><a href="./0058-subagent-display-name-is-label.md"><code>0058</code></a></td><td>生效中</td><td>子会话优先显示委派标签，旧清册保持删除时的快照，在详情读取时补名。归档沿用此规则</td></tr>
<tr><td><a href="./0060-archive-tab-in-trash-panel.md"><code>0060</code></a></td><td>生效中</td><td>回收站面板承载归档档：只读展示 + 显式解除归档 + 删除进回收站</td></tr>
<tr><td><a href="./0061-archive-detail-reads-archived-root-closure.md"><code>0061</code></a></td><td>生效中</td><td>归档详情为什么允许只读已归档根的子会话闭包</td></tr>
<tr><td><a href="./0062-permanent-removal-drops-projection-cache.md"><code>0062</code></a></td><td>生效中</td><td>永久删除同步清理投影缓存，存量由维护档手动清理。<code>0108</code> 移除逐条删除回退</td></tr>
<tr><td><a href="./0063-read-path-liveness-is-shared.md"><code>0063</code></a></td><td>生效中</td><td>修订到达时标记失效，按可见性和需求合并重读。归档详情在重读时才清缓存，避免每次修订都发请求</td></tr>
<tr><td><a href="./0064-row-reads-follow-output-plan.md"><code>0064</code></a></td><td>生效中</td><td>行投影只为输出行做有界并发读取，摘要合计覆盖全部子会话。归档清单的批量读法见 <code>0081</code></td></tr>
<tr><td><a href="./0065-panel-tab-single-assembly-line.md"><code>0065</code></a></td><td>生效中</td><td>回收站和归档共用面板装配，状态各自独立。检索接线见 <code>0092</code>，维护档另走 <code>0099</code></td></tr>
<tr><td><a href="./0067-scene-installed-instance-only.md"><code>0067</code></a></td><td>生效中</td><td>场景只认安装的那一份：不懒建默认实例，测试每例换新</td></tr>
<tr><td><a href="./0069-write-progress-channel.md"><code>0069</code></a></td><td>生效中</td><td><code>/progress</code> 绕过写队列，客户端按动作与 id 交集认领进度。决定 2 的全局状态已改为每个 dispatcher 独立持有</td></tr>
<tr><td><a href="./0070-batch-scan-and-bounded-concurrency.md"><code>0070</code></a></td><td>生效中</td><td>批级扫描和有界并发。共享后代真删一次，首组未删时后组可接手。预裁决与第二波补跑也用于移入和恢复</td></tr>
<tr><td><a href="./0071-drag-drop-delete-skips-confirm.md"><code>0071</code></a></td><td>生效中</td><td>拖放只认已登记的会话，拖动勾选项时移入整个选中集。范围勾选按 DOM 视觉序取段，资格仍由 <code>0034</code> 的登记表决定。确认规则见 <code>0072</code></td></tr>
<tr><td><a href="./0072-trash-move-is-immediate.md"><code>0072</code></a></td><td>生效中</td><td>移入回收站的直接入口统一即执行，取代 <code>0071</code> 的菜单确认。按条件移入仍须预览确认，见 <code>0082</code></td></tr>
<tr><td><a href="./0074-search-scans-on-demand.md"><code>0074</code></a></td><td>生效中</td><td>检索按需扫日志，不建索引。预览只保留目标消息、相邻两条和命中序号，执行通道见 <code>0128</code></td></tr>
<tr><td><a href="./0077-failed-purge-restores-workspace-for-disk-members.md"><code>0077</code></a></td><td>生效中</td><td>永久删除失败时，为没有清册条目且目录仍在的成员补回工作区归属，保留用户的新归属。归档态见 <code>0040</code></td></tr>
<tr><td><a href="./0078-dir-measure-race-split-read-vs-write.md"><code>0078</code></a></td><td>生效中</td><td>递归测量遇到 ENOENT 时，预览可少算，删除前须复核根目录。按 <code>0094</code>，列表读快照，释放量预览才实测</td></tr>
<tr><td><a href="./0080-react-support-follows-two-generations.md"><code>0080</code></a></td><td>生效中</td><td>客户端半的 React 支持面跟着宿主两代走：peer 收 18 / 19、编译面只跟最新那代</td></tr>
<tr><td><a href="./0081-archive-list-single-pass-cached-rows.md"><code>0081</code></a></td><td>生效中</td><td>归档列表与检索首页共用单趟缓存读取，避免逐条重放日志。行投影见 <code>0064</code>，渐进渲染见 <code>0084</code>，宿主接口见 <code>0104</code></td></tr>
<tr><td><a href="./0082-filter-preview-and-manual-maintenance.md"><code>0082</code></a></td><td>生效中</td><td>按条件筛选预览为什么住维护卡、为什么保持纯手动</td></tr>
<tr><td><a href="./0083-batch-write-corpus-reads.md"><code>0083</code></a></td><td>生效中</td><td>批量写路径的语料读为什么收成批级一次（delete 快照 / purge 分候选）</td></tr>
<tr><td><a href="./0084-archive-list-progressive-rendering.md"><code>0084</code></a></td><td>生效中</td><td>清单按组渐进渲染，选中时自动扩窗，兼顾动态行高、键盘导航与整组勾选</td></tr>
<tr><td><a href="./0085-filter-bulk-move-chunked-and-slow-tier.md"><code>0085</code></a></td><td>生效中</td><td>筛选后的批量移入按块串行提交，通道失败即停，分块大小的调整见 <code>0087</code></td></tr>
<tr><td><a href="./0086-cold-title-warm-uses-host-projection-cache.md"><code>0086</code></a></td><td>生效中</td><td>宿主提供冷日志回写时可补暖标题。两代接口差异和入口探测见 <code>0104</code>、<code>0105</code></td></tr>
<tr><td><a href="./0087-trash-manifest-batched-chunk-records.md"><code>0087</code></a></td><td>生效中</td><td>清册批量写入按块落盘，兼容旧单条记录。崩溃后按目录重建尚未落盘的行，部分元数据可能丢失</td></tr>
<tr><td><a href="./0088-batch-removal-presence-announcements.md"><code>0088</code></a></td><td>生效中</td><td>批量移入只在批尾通告可见会话和刚摘除的活体，回滚时撤回待发通告</td></tr>
<tr><td><a href="./0089-trash-ledger-removal-batch.md"><code>0089</code></a></td><td>生效中</td><td>多行永久删除和批量恢复按已落盘批次收尾，恢复只回滚未提交部分。离场事件见 <code>0088</code></td></tr>
<tr><td><a href="./0090-body-gate-at-dispatch.md"><code>0090</code></a></td><td>生效中</td><td>请求体字段闸为什么在分发边界</td></tr>
<tr><td><a href="./0091-archive-search-resume-by-corpus-identity.md"><code>0091</code></a></td><td>生效中</td><td>按归档集顺序续页，增验有序 ID 摘要以识别等量替换，保留游标行核对且不重读所有标题</td></tr>
<tr><td><a href="./0092-panel-search-assembly-line.md"><code>0092</code></a></td><td>生效中</td><td>两档共用检索、跳转和还原点的管理。<code>0117</code> 允许多选时继续检索，<code>0132</code> 统一结果行与多选交互</td></tr>
<tr><td><a href="./0094-trash-list-snapshot-bytes-and-release-preview.md"><code>0094</code></a></td><td>生效中</td><td>列表显示移入时的清册合计，单条确认才实测释放量。仅取代 <code>0027</code> 的列表测量，保留删除前的活体复核</td></tr>
<tr><td><a href="./0096-search-scan-port-is-required.md"><code>0096</code></a></td><td>生效中</td><td>扫描端口必装。<code>0128</code> 收窄决定 4，只有线程池不可用时才同步回退，已取消或单任务失败均不重跑</td></tr>
<tr><td><a href="./0099-two-track-families-for-panel-tabs.md"><code>0099</code></a></td><td>生效中</td><td>维护与可调项收口进主面板「维护」档，取消插件设置页入口；面板分壳 + 内容轨 / 维护面两层</td></tr>
<tr><td><a href="./0101-value-shapes-use-zod.md"><code>0101</code></a></td><td>生效中</td><td>线上值形状改用 zod，不再维护自研 schema DSL</td></tr>
<tr><td><a href="./0102-feature-first-client-directories.md"><code>0102</code></a></td><td>生效中</td><td>浏览器半按功能切目录</td></tr>
<tr><td><a href="./0103-engineering-gates-and-boundaries.md"><code>0103</code></a></td><td>生效中</td><td>工程门：一条 gates 入口，判据按「判什么」分家</td></tr>
<tr><td><a href="./0104-dual-generation-projection-read.md"><code>0104</code></a></td><td>生效中</td><td>投影读取兼容两代宿主，0.3.x 不支持补暖。支持下限见 <code>0108</code></td></tr>
<tr><td><a href="./0105-capability-driven-warm-entry.md"><code>0105</code></a></td><td>生效中</td><td>激活时单独探测补暖能力。明确不支持才隐藏入口，未知时保留入口，不改变 <code>/ping</code> 契约</td></tr>
<tr><td><a href="./0106-styles-owned-by-apply-effect.md"><code>0106</code></a></td><td>生效中</td><td>样式随 <code>apply</code> 的 effect 装卸，避免热更新残留。按 <code>0108</code> 现已支持官方样式通道，旧版兼容限制已解除</td></tr>
<tr><td><a href="./0107-failure-text-codes-over-the-wire.md"><code>0107</code></a></td><td>生效中</td><td>失败文案过线只带码与参数，句子住浏览器半（取代旧通道边界与 0033 决定 3 的固定中文映射）</td></tr>
<tr><td><a href="./0108-support-floor-0-2-2-rc-2.md"><code>0108</code></a></td><td>生效中</td><td>将 DSH 支持地板提高到 0.2.2-rc.2</td></tr>
<tr><td><a href="./0109-session-menu-actions-only.md"><code>0109</code></a></td><td>生效中</td><td>会话菜单只注册数据动作与图标</td></tr>
<tr><td><a href="./0110-config-through-native-schemastery.md"><code>0110</code></a></td><td>生效中</td><td>宿主通过 Schemastery 投影并校验配置，表单与激活校验共用 <code>CONFIG_LIMITS</code>。未知键见 <code>0111</code>，表单读写见 <code>0127</code></td></tr>
<tr><td><a href="./0111-config-unknown-keys-strip-and-warn.md"><code>0111</code></a></td><td>生效中</td><td>激活时剥离未知键并告警，已知值仍严格校验。决定 5 的 <code>/config</code> 写口已移除，见 <code>0125</code></td></tr>
<tr><td><a href="./0117-search-and-multiselect-coexist.md"><code>0117</code></a></td><td>生效中</td><td>检索与多选并存，检索词跨多选保留，已有勾选跨筛选保留；检索时的展示和范围由 <code>0132</code> 取代</td></tr>
<tr><td><a href="./0124-agent-tool-permissions.md"><code>0124</code></a></td><td>生效中</td><td>Agent 逐工具授权，审批与执行共用范围判据；工作区范围校验由 <code>0129</code> 移除。撤权和工具重注册见 <code>0125</code>，表单授权与继承见 <code>0127</code></td></tr>
<tr><td><a href="./0125-live-settings.md"><code>0125</code></a></td><td>生效中</td><td>移除 <code>/config</code>，避免重复校验版本。仅配置叶子可热更新，撤权再开启不复用旧审批，已开始的文件操作不保证回滚。表单冲突见 <code>0127</code></td></tr>
<tr><td><a href="./0127-shared-settings-form.md"><code>0127</code></a></td><td>生效中</td><td>维护页订阅宿主表单，过期数值草稿须明确覆盖，权限须重新选择。取代 <code>0125</code> 的整表冻结，保留执行前复核</td></tr>
<tr><td><a href="./0128-search-scan-and-preview-share-worker.md"><code>0128</code></a></td><td>生效中</td><td>扫描和预览共用 worker 通道，<code>mode</code> 区分操作，<code>raw</code> 与 <code>events</code> 区分来源，两种来源共用命中和预览判据</td></tr>
<tr><td><a href="./0129-agent-tools-drop-workspace-scope.md"><code>0129</code></a></td><td>生效中</td><td>Agent 工具取消工作区范围校验，仍按逐工具授权与确认并保护调用会话；取代 <code>0124</code> 的工作区范围部分</td></tr>
<tr><td><a href="./0130-dependent-child-includes-side.md"><code>0130</code></a></td><td>生效中</td><td>依赖子会话的组员含 <code>origin:'side'</code>，与 subagent 同生命周期；普通 fork / rewind 仍不跟随</td></tr>
<tr><td><a href="./0131-session-owned-attachment-lifecycle.md"><code>0131</code></a></td><td>生效中</td><td>剩余引用源改用会话语料，删除路径清普通文件副本与请求图片缓存，维护档只查漏。第三方存储的排除范围收窄，已核实的外部引用只用于保留对象，见 <a href="../../ARCHITECTURE.md">架构说明</a></td></tr>
<tr><td><a href="./0132-search-result-multiselect.md"><code>0132</code></a></td><td>生效中</td><td>标题、ID 与正文合并为每组一行，按命中阅读、按组操作。多选保留结果，按可见顺序勾选。局部取代 <code>0117</code></td></tr>
</tbody>
</table>
</details>
