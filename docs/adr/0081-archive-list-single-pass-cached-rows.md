# 归档列表与投影读为什么走单趟内存缓存

Status: accepted

宿主目录达到上万条会话、归档集达到数千条时，`/archive-list`、`/archive-search` 与归档子会话投影会反复扫全量持久化列表，并对每条冷会话整本解压重放日志，极易撞上 30 秒通道超时。`HostCorpusPort` 因此提供 `cachedSessionRows(ids, policy)`：一次 `sessionPersistence.list()` + 同步 `sessions.list()` + 内存投影缓存，零逐条日志重放；归档列表改走 120s 慢请求档。

## 背景

一次真机归档超时（issue #12）暴露出四层叠加瓶颈：`readTitleSnapshots` 对每条冷会话整本解压重放；`assembleArchiveRows` 把全量读头执行了四遍；归档检索与归档详情子会话段共用同一慢读面；客户端又挂在普通 30s 超时档。根因不是某一次调用慢，而是每个读面都在为一格读数重扫全量语料。

## 决定

1. **单趟缓存投影读住 `HostCorpusPort.cachedSessionRows(ids, policy)`**：
   - `sessionQuery.listSessions` 缺席回 `{ status: 'corpus-missing' }`；`sessionProjectionCache` 缺席回 `{ status: 'cache-missing' }`，交调用方回退既有路径（兼容旧宿主）。
   - 持久化列表与活体列表均在场时，只调一次 `sessionPersistence.list()` 与一次同步 `sessions.list()` 拿 header 与 `sizeBytes`，零 `listSessions`、零 `readTitleSnapshots`、零逐条 `stat`。
   - 活体会话优先读 `sessionProjections.snapshot(live, ...)`；冷会话读内存缓存 `sessionProjectionCache.cachedSnapshot(header, ...)`。标题与 label 共用一次 `['title','subagent']` 读；可选 `sessionListMetadata` 单独读、单独降级。单条缓存异常只降级该行。
   - 行形装配与最后活动只有一份：`cachedRowToFact` / `activityOf` / `cachedRowOf` 住 `src/trash/session-rows.ts`，缓存路径与旧宿主回退共同使用。
2. **三处读面接入快路径**：`assembleArchiveRows`、`archiveCellsOf` 与 `readArchiveSubagents` 优先消费 `cachedSessionRows`；时间与事实映射统一走 `session-rows.ts`。
3. **归档列表与归档检索走慢请求档**：`createHttpRemote.archiveList` 与归档检索段使用 `SLOW_REQUEST_TIMEOUT_MS`（120s）。
4. **不做分页**：本决定用一次全量轻投影替代服务端分页/按需加载。分页会丢掉跨工作区全局排序、总字节合计与全量标题命中，且每页切回仍要重跑扫盘（被否方案）。

## 边界

- 不建第二份标题或大小索引：事实源仍是宿主 `sessionProjectionCache`；缓存未命中的冷会话可表现为空标题或缺提问时间，不为此在列表加载时重放全量日志。
- `cachedSessionRows` 的行不带 `parentSession`，不取代 `subagentMembersOf` 的闭包读；写路径的后代闭包与行预取另走 `batchSessionSnapshot`（ADR-0083）。
- 子会话段不拿 `createdAt` 冒充最后活动：只有 `prompt` 来源的 `updatedAt` 进子会话行，缓存与回退同形（旧口径）。
- 最后活动统一为 `max(lastPromptAt, createdAt)`（`activityOf`）：创建时间晚于最后提问时以创建为准，来源标 `created`；缓存与回退共用这一条口径。
- 前端渐进渲染不住本篇：归档清单的渲染窗口与自动展开见 ADR-0084。

## 被否方案

- **仅在 `/archive-list` 加服务端分页**：会丢失客户端跨工作区全局排序、`totalBytes` / `missingSizeCount` 合计与全量标题命中，且每页切回仍要重跑数千次全盘扫；保留全量轻投影并把单次读压到单趟内存查找，语义与交互零退化。
- **把 `readTitleSnapshots` 的并发或批大小调大**：瓶颈是整本 zstd 解压重放与多次扫盘，调并发仍会撞超时且打爆磁盘 I/O。
- **引入虚拟列表库或自写固定行高虚拟滚动**：见 ADR-0084。

锚点：`src/ports/host-port.ts`（`HostCorpusPort.cachedSessionRows` / `CachedSessionRow` / `CachedSessionRowsRead`）；`src/trash/session-rows.ts`（`activityOf` / `cachedRowToFact` / `cachedRowOf`）；`src/api/archive-rows.ts`（`assembleArchiveRows`）；`src/verbs/search.ts`（`archiveCellsOf`）；`src/trash/archive-detail.ts`（`readArchiveSubagents`）；`src/client/core/remote.ts`（`createHttpRemote` 的 `archiveList`）；`tests/host-roles.test.ts`；`tests/archive-rows.test.ts`；`tests/archive-detail.test.ts`；`tests/search-archive.test.ts`；`tests/session-rows.test.ts`；ADR-0064；ADR-0083；ADR-0084