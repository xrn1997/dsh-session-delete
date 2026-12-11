# 归档检索为什么把事件流当任务载荷，而不是另开一条 worker 通道

Status: accepted

归档检索也进 worker：`ScanEventsTask` 带宿主事件流，池与 `ScanMessage` 原样复用；事件任务的抽取与命中构造和日志任务共用同一个 collector。

## 背景

回收站检索读日志字节，归档检索读宿主 `readSession` 的事件流。过去只有前者进 worker，后者在主线程逐事件抽取。为归档另开消息/端口/池，会把已经验证过的取消、超时、排队、熔断生命周期再写一遍，并让两条路径的命中构造各长一份。

## 决定

1. **任务按载荷分两种**：`ScanRawTask`（日志字节）与 `ScanEventsTask`（事件流），共用 `SearchScanTaskBase`；`ScanMessage` 仍是同一条消息。
2. **命中构造一份**：`scan.ts` 的 `createCollector` 同时服务 `scanRaw` 与 `scanEvents`；两条路的 `hits` / `lastHitIndex` / `too-large` 口径逐字相同。
3. **归档侧只换执行位置**：`scanArchiveOne` 先发事件任务，池故障回落同一条 `scanEvents`；归档预览用同一类任务加 `previewIndex`，复用 `readEventsPreview`。宿主读取仍在主线程（I/O），CPU 抽取离线程。
4. **冒烟覆盖三类**：`scripts/verify-worker.ts` 验日志扫描、取消位、预览三格、归档事件流。

## 边界

- 事件流是结构化克隆，不共享内存；单条事件的数据体与日志正文同受字符闸约束。
- 不改归档检索的语料身份、游标与分页；`readSession` 仍是唯一读面。
- 事件任务同时承载归档扫描与归档预览；两者共用一次结构化克隆的载荷边界。

## 后果

- 归档检索的抽取与命中构造离开主线程；池故障仍可同步回退。
- 协议只多一个任务分支，池的生命周期代码零改动。
- 事件流跨线程有一次结构化克隆成本；相比逐事件抽取的 CPU，实测仍是净赚（基线脚本可复跑）。

## 被否掉的替代

- **另开 archive 端口/消息/池**：生命周期代码翻倍，两条命中构造容易漂。
- **把事件流序列化成 JSON 再传**：多一次编解码，且 `data` 里本来就有结构化对象。
- **归档检索继续主线程**：这正是这次要消掉的阻塞。

锚点：`src/ports/search-port.ts` 的 `ScanEventsTask`；`src/search/scan.ts` 的 `createCollector` / `scanEvents`；`src/search/worker.ts`；`src/verbs/search.ts` 的 `scanArchiveOne`；`scripts/verify-worker.ts`；`tests/search-verb.test.ts`；ADR-0097。
