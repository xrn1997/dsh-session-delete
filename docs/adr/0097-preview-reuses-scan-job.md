# 命中预览为什么复用扫描任务的模式，而不是新开一类 worker 消息

Status: accepted

`/search-preview` 的解码 + 抽取 + 窗口构造也进 worker：任务仍是 `ScanMessage`，`task.previewIndex` 非空即预览模式；worker 与同步回退共用 `readPreview`。

## 背景

检索扫描已经在 worker 里，命中预览却还在主线程整本解日志。预览与扫描解码同一条日志、同一份抽取器，只差落地（命中列表 vs 三格窗口）；为它单开一套消息、端口方法或第二个池，会把同一份取消/超时/熔断生命周期抄第二遍。

## 决定

1. **一个消息形状、两种模式**：`SearchScanTask.previewIndex` 非空即预览；worker 分支调 `readPreview`，回同一个 `scan-result`（`outcome.preview` / `outcome.previewError`）。
2. **一份实现**：窗口构造与整本抽取住 `src/search/preview.ts` 的 `buildPreview` / `readPreview`；worker 与主线程回退调同一函数，结果逐字相同。
3. **失败面显式**：坏下标（用户输入）、超限、读不出分别落 `previewError`，调用方翻成 400 / io 原文；池故障仍是 reject，由调用方回落 `readPreview`。
4. **冒烟覆盖两种模式**：`scripts/verify-worker.ts` 同时验 scan 与 preview，产物坏了不再只影响检索。

## 边界

- 不改扫描的游标、预算与分页语义；`scanOne` 的 task 不带 `previewIndex`。
- 归档预览走宿主事件流、没有日志字节可传；它复用事件任务加 `previewIndex`（ADR-0098），不再走这条日志任务。
- 不新增端口方法：预览与扫描共用 `scan(task)` 的取消/超时/熔断。

## 后果

- 回收站命中预览的解码与窗口构造离开主线程；池故障仍可同步回退。
- 协议只多一个可选字段，池的生命周期代码零改动。
- 任务语义变成“扫描或预览”，`SearchScanPort` 的命名暂时保持（改名会牵动两半与文档，收益只是措辞）。

## 被否掉的替代

- **新开 `preview` 消息与端口方法**：池的取消/超时/排队/熔断要按 job 类型再分一遍，代码净增且两套路径容易漂。
- **第二个预览 worker 池**：多一条线程与一份生命周期，预览频率又不高。
- **预览继续在主线程只改批解**：阻塞变短但没消失；这次的目标就是让它消失。

锚点：`src/search/preview.ts` 的 `buildPreview` / `readPreview`；`src/ports/search-port.ts` 的 `SearchScanTask`；`src/search/worker.ts`；`src/verbs/search.ts` 的 `runSearchPreview`；`scripts/verify-worker.ts`；`tests/search-verb.test.ts`；ADR-0096。
