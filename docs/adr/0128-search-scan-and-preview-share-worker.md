# 回收站与归档的扫描、预览共用一条 worker 通道

Status: accepted

归档检索要逐个事件抽取正文，回收站命中预览只显示相邻几条消息，却也要遍历日志才能找全命中序号。两者留在主线程都会阻塞其他请求，因此四种任务共用 `SearchScanPort.scan`、线程池和消息协议。本篇合并并取代 ADR-0097、ADR-0098。

## 决定

- **来源决定输入。** 主线程读取回收站的压缩日志（`raw`），或经宿主 `readSession` 读取归档事件（`events`）。归档只传抽取器需要的消息与命令事件，避免复制大块工具结果。worker 负责日志解码、正文抽取和结果构造。
- **模式决定输出。** `mode: 'scan'` 按游标和页限收集命中。两种来源共用抽取器、正文预算和命中构造，消息序号、续页位置与超限判据保持一致。`mode: 'preview'` 只保留目标、前后各一条消息及全部命中序号。`previewIndex` 只定位消息，零也是有效下标。
- **共用消息，区分失败原因。** 两种模式都发 `ScanMessage`，由 `scan-result` 带回结果。预览下标未命中本次查询时返回 400，超限和读失败分别报告原因。任务交给 worker 后，归档访问范围、分页和游标校验仍由主线程负责。

## 为什么共用线程池

为预览或归档另开端口和消息会重复实现排队、取消、超时与熔断，分开构造命中还可能让预览指向另一条消息。另建预览池会为低频操作多占一条线程。只在主线程分批解码仍会占用事件循环。

归档事件跨线程需要一次结构化克隆。事件本身已有结构，先转 JSON 再传只会多一次编解码。正文随任务传递，取消位单独共享，让主线程可以在扫描期间通知 worker 停止。

## 回退边界

仅在线程池不可用时回退到主线程，调用与 worker 相同的扫描或预览函数。已取消的任务不重跑。单任务超时、崩溃或无法克隆时，只隔离该任务。扫描跳过该会话，预览报告读失败。把同一任务交回主线程可能冻结事件循环或耗尽内存。扫描端口仍须在装配时提供，见 ADR-0096。

锚点：`src/server/adapters/ports/search-port.ts` 的 `SearchScanTask` 与 `SearchScanOutcome`；`src/server/services/search/worker.ts` 的 `previewOutcome`；`src/server/services/search/scan.ts` 的 `ScanMessage` 与 `createCollector`；`src/server/services/search/preview.ts` 的 `createPreviewCollector`；`src/server/services/verbs/search.ts` 的 `messageEventsOf`、`scanArchiveOne` 与 `tryWorkerPreview`；`src/server/services/search/pool.ts` 的 `createSearchWorkerPool`；`scripts/verify-worker.ts` 的 `main`；ADR-0074；ADR-0096。
