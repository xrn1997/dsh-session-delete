# 清册摘除为什么按批落一次盘

Status: accepted

一次 `/empty` 清 N 行，原来逐行 `ledger.remove`：每次 remove 都重建定位表并重写所在 chunk；清几百行就是几百次全量读与几百次 chunk 写。决定：`ManifestBatch` 扩成双向（加 / 删共用一段缓冲与一次落盘），多行计划走批、单行仍逐行写；**恢复不动**——journal 的每一步要能单独失败与回滚。

## 背景

ADR-0087 只做了加侧：批量搬移把整段缓冲写成一条 chunk 记录。删侧停在逐行——`executeRemoval` 对 `plan.trash` 每行调 `ledger.remove`，而 `ManifestPort.remove` 只是 `removeMany([id])` 的包装，每次都要 `readAll` 重建「id → 所在记录」并重写命中的 chunk。`/empty` 的 plan 含全部行，于是 N 行 = N 次全量读 + 至多 N 次 chunk 重写（单个 chunk 最多 256 行、几十 KB）。这一侧的写放大与加侧同源，补丁只打了一半。

## 决定

1. **`ManifestBatch` 双向**：`add` / `remove` / `discard` / `flush` / `takeCommittedRemoves`（已落盘段回执）。两个缓冲同处一个批；flush 先 `removeMany`、再 `addMany`，两半都走端口上已有的整批写——chunk 归并只住单条路径一份实现。
2. **批的粒度跟结果的粒度走**：`executeRemoval` 只在多行计划上用批（`plan.trash.length > 1`）；一条计划一条行时批没有收益，仍走 `ledger.remove`。
3. **通告在批提交之后**：「摘行先于通告」按批成立，不按行。水位自动落盘也算一次提交：批把**已落盘**的那一段 id 交回调用方，这一段立刻补离场通告与投影缓存收尾。失败出口只补还没落盘的那一段（尽力落盘），已提交段的通告不丢。
4. **批的失败面是整份计划**：措辞沿用「摘除回收站条目失败」，不带部分回执（部分回执只由 `kind: 'orphan'` 派生）。
5. **恢复不批**：`restoreSession` 的清册摘除是 journal 的最后一步，必须能单独失败并把目录搬回去。批量恢复的写放大留待后续——那要改 journal 的失败契约，不是这次的范围。

## 边界

- 批不跨计划共享：并发计划会争同一段缓冲，失败计划的回滚还会撤掉别人的写。
- 批内摘除未落盘的部分在崩溃后由 `reconcile` 按「目录不在」收掉；落盘失败与逐行失败同义——这一批的行留在清册里，下一次 `/list` 对账。
- `remove` / `removeMany` 的单条语义与失败面不动。

## 后果

- `/empty` 的清册写从 O(N) 次读 + O(N) 次重写降到 1 次读 + 每个命中 chunk 一次重写；purge 的多行计划同比。
- 离场通告晚于**这一段**的清册落盘（水位也算一次批提交）；`/empty` 的进度仍每行处理完 tick 一次（done 与已处理条数同义）。
- 多行计划的结果粒度从「某一行摘行失败」变为「整份计划失败」——与逐行路径「任一行写失败即整份回滚」同义。

## 被否掉的替代

- **逐行摘（原样）**：N 次全量读 + N 次 chunk 重写；加侧已批过，删侧留半套。
- **连恢复一起批**：journal 的每一步都要能失败与回滚；批把最后一步变成整批一次，单行回滚失去支点。
- **flush 直接操作 storage domain、绕过端口**：测试的注入面消失，chunk 归并还会长出第二份实现。
- **跨计划共享一个批**：并发计划抢同一段缓冲，失败回滚会撤掉别人的写。

锚点：`src/trash/manifest.ts`（`ManifestBatch` / `beginBatch` / `flushPending` / `takeCommittedRemoves`）；`src/trash/ledger.ts`；`src/verbs/permanent-removal.ts`（`executeRemoval` / `commitBatch` / `finalizeCommitted` / `settledRows`）；`tests/manifest.test.ts`；`tests/permanent-removal.test.ts`；`tests/support/memory-manifest.ts`（`failBatchRemove`）；ADR-0087
