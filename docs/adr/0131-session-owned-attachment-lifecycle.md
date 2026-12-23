# 用会话语料证明附件独占，并清理普通文件与请求图片缓存

Status: accepted

旧的附件清理只认独占图片，并把 `storages` / `cache` 下任意 JSON 里的哈希都当剩余引用；普通文件副本与请求图片缓存一直留下，而缓存 JSON 自己无人清理，可能把图片永久钉住。本决定把删除路径的引用源收回到会话本身，清理独占的普通文件副本，并在删除图片时失效请求图片缓存；维护档只负责查漏。它取代 ADR-0020 中“只清图片、不碰普通文件”和“把 storages/cache JSON 当剩余引用”的部分，也取代 ADR-0021 中附件清理只覆盖图片、报告不带文件名和把任意 JSON 当引用源的口径，以及 ADR-0041 中把 storages/cache JSON 列入复核源、不清理 file-objects / cache 的口径；独占原则、手动维护与执行期复核本身保留。

## 决定

1. **剩余引用以会话语料为准。** 引用面包括宿主 `sessionQuery.listSessions()` 标为活体的会话快照、`sessions/` 日志与 `session-trash/` 目录。活体会话用 `readSession` 补齐内存里尚未落盘的事件。宿主没有会话语料读面时才回退旧的 `storages/`、`cache/` JSON 保守扫描——那是兼容兜底，不是正常判据。理由：任意派生缓存都可能残留旧哈希，而清理它的责任不在本插件；继续把它当权威引用等于让一个没人清的目录永久决定对象死活。
2. **普通文件副本与图片按同一独占规则清理。** 普通文件对象在 `file-objects/`，文件名别名在 `files/<2hex>/<sha>/<name>`；别名是与对象共享 inode 的硬链接，只删对象不删别名不会释放空间。引用集按 `image` / `file` 分桶：同一个 sha256 可以同时存在于两个 store，不能拿裸 id 当唯一键。只删被删会话引用、且剩余引用源不再引用的对象；工作区源文件、共享引用不碰。
3. **请求图片缓存整体失效。** `cache/attachments/request-images` 的最终文件由宿主 `request-image-v6/v7` 的 descriptor 哈希命名，没有反向索引；只清最终文件名、不碰写入中的 `.tmp` 与目录。只要有图片对象被真正删除，就把整棵最终缓存失效（纯性能代价，可重建）；维护档清理孤儿附件时也清。理由：按附件精确清需要复制宿主的 descriptor / 策略 / 版本内部实现，跨支持窗口不稳定。
4. **自动清理留在删除路径，维护档只查漏。** 不做隔离区 / 两阶段删除，也不把常规清理交给维护档：删除动作的附件尾只做一次最新引用复核后删对象与别名，请求缓存失效是删除尾的副作用。维护档扫描孤儿图片、普通文件（含只剩别名）与请求缓存，用于崩溃、失败、读不出引用源与历史遗留的查漏。
5. **并发边界。** 写请求由路由到达序链串行，本插件是唯一删除者；宿主对同一份内容寻址对象的并发写入仍有一个“扫描后、删除前”的窄窗口，当前用执行前复核压低并从轻接受，不引入额外状态机。宿主连接契约的约束仍按 ADR-0033；附件库布局按支持窗口内的宿主实现探测，未知布局不猜。

## 边界

- 扫描磁盘日志前后各列一次活体会话，取并集读快照，覆盖扫描中退出并落盘的会话。活体身份缺失、快照不可读时跳过附件对象清理。
- 别名用设备号和文件编号核实硬链接，只剩别名或宿主复用同内容文件时校验摘要。拒绝重定向的库内路径、未核实的别名与前缀不匹配的缓存文件。
- 浏览器按确认框声明清理范围。旧页面未声明时只处理图片对象。只确认缓存的维护请求不会清理检查后新增的孤儿附件。
- 删除图片后缓存清理失败的原因随首个实际删图组返回，清空回收站也保留该原因。共用缓存不计入会话独占附件的释放量。
- 第三方插件自己的存储与缓存不归本插件：未接入宿主生命周期的数据不会被本插件当成权威引用，也不会替它清理。
- 工作区源文件、用户导出的副本不在删除范围；附件库内只认 `objects/`、`file-objects/`、`files/` 的规范形状。
- 宿主内部的其他派生索引由其自身保持一致性；本插件不绕过宿主存储域去改任意 `storages/` 记录。
- 未在支持窗口源码里确认的缓存目录（如 issue 提到的 `cache/v1`）按未知布局跳过，不猜形状；`cache/attachments/request-images` 是已确认的那一份。
- 插件的会话回收站模型仍以支持窗口内的会话目录（默认 JSONL 持久化）为前提；非目录型持久化 provider 不在本决定范围，`listSessions` 的活体标记只用于补齐未落盘引用。
- 仅剩 `files` 别名且宿主 `attachments` 读面不可用时，直读兜底仍只认 `file-objects`；别名文件的预览 / 下载依赖支持窗口内的宿主读面（报告仍会列出并清理该别名）。

## 被否掉的替代

- **要求宿主提供删除 API**：删除功能就是本插件的职责；宿主已有只读会话语料与文件布局，插件足以自己执行，不把功能价值外包给宿主。
- **两阶段隔离区**：先移到临时区、复查、再删能进一步收窄并发写窗口，但会引入临时状态、崩溃恢复与启动补扫；按当前风险不接受。
- **把附件清理整体交给维护档**：用户期望自动清理，维护档只应查漏；这样会让每次删除都多一个必须手动完成的步骤。
- **按附件精确清请求图片缓存**：没有反向索引，且变换版本跨宿主代次不同；整体失效可重建缓存是更稳的口径。
- **继续把任意 storages/cache JSON 当剩余引用**：这些写入方不由本插件清，保留这条会让独占判断永远回不到“无引用”。

## 后果

- 附件扫描需要读宿主活体语料快照；这个读面缺席时保留旧 JSON 保守扫描，删除会多保留而不是误删。
- 普通文件清理会连 `files/` 别名一起删；文件名别名目录读不出时按该对象不可读处理，整轮引用证明失败则跳过。
- 维护档“孤儿附件”段分开显示孤儿附件（图片、普通文件）与请求图片缓存（仅图片变体，不含普通文件）；普通文件报告项带首个文件名别名，供预览与下载；清理时请求缓存一并失效，回执计数并入同一份读数。
- 请求缓存读不出不再折成 0：报告失败，清理把读不出的条目计入失败；引用源读不出时缓存清理仍会尝试，失败会以跳过原因上屏。
- 附件引用扫描现在同时处理图片与普通文件，日志 / 事件提取函数不再只返回一个 id 集合。
- 支持窗口不变：只依赖宿主既有的 `listSessions` / `readSession` 只读面与附件库文件布局，不要求宿主新增删除接口。

锚点：`src/server/services/trash/attachment-scan.ts`（`remainingRefsFailClosed`、`liveSessionAttachmentRefs`）；`src/server/adapters/ports/host-adapter.ts`（`listSessions` 的 `live`）；`src/server/services/trash/attachment-store.ts`（`listFileAliasPaths`、`probeAttachmentObject`）；`src/server/services/trash/attachment-removal.ts`（`planBatchAttachmentRemoval`、`executeAttachmentRemoval`）；`src/server/services/trash/attachment-cache.ts`（`clearRequestImageCache`）；`src/server/services/trash/attachment-orphans.ts`（`scanOrphanAttachments`、`cleanOrphanAttachments`）；`src/server/routes/attachment.ts`（`reportAttachmentOrphans`）；`tests/server/services/trash/attachments.test.ts`；`tests/integration/server/attachments.test.ts`；ADR-0020；ADR-0021；ADR-0041；ADR-0033。
