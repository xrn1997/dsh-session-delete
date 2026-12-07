# 批量写路径的语料读为什么收成批级一次（delete 快照 / purge 分候选）

Status: accepted

真机上万条会话实测显示：`applyDelete` 每批固定重付两趟全量语料扫描，单条删除重复问两次 `subagentMembersOf`，`runPurgeBatch` 的 fresh 行则逐组各问一次（整批 N 趟 BFS，直接击穿 120s 超时）。批量写路径的语料读因此统一收成**批级一次**：delete 用新增的 `batchSessionSnapshot` 同趟产出后代闭包与行预取，purge 批首一次 `subagentMembersOf` 后按组切候选，单条 delete 复用批级 kids。分块大小、慢请求档与批内共享建目录住 ADR-0085。

## 背景

`applyDelete` 原本先调一次 `subagentMembersOf(wanted)` 做预裁决，再调一次 `cachedSessionRows(wanted)` 预取 `projectDir` / `title`——两趟都扫全量语料。`runPurgeBatch` 把每组计划交给 `planTrashRemoval`，而它每组各问一次 `subagentMembersOf`；一批几十上百条 fresh 行就是几十上百趟全量 BFS。单条 delete 的预裁决与动词各自读一次实况，同一批两趟。即使单条删盘只有毫秒级，用户仍要等数秒。

## 决定

1. **delete 的批级会话快照住 `HostCorpusPort.batchSessionSnapshot(ids)`**：一次采集（`sessionPersistence.list()` + `sessions.list()`，缺持久化侧回退 `listSessions`）同时交回请求 id 的行预取与请求父的后代闭包。闭包判据与 `subagentMembersOf` 同源——只有 `origin:'subagent'` 进组、父键按 bare 归一、`closureOf` 做传递闭包与防环；行投影复用 `cachedSessionRows` 的 `projectCollectedRows`，采集与投影各只有一份实现。状态仍是 `corpus-missing` / `cache-missing` / `ready` 三态，缺席时调用方回退逐类读。
2. **`applyDelete` 多条只走一次快照**：`ready` 时闭包直接供预裁决、行直接供预取；缺席或快照读失败退回一次 `subagentMembersOf`（预裁决照旧）并放弃行预取，不逐条重问。单条不付批级快照，但仍只剩一次 `subagentMembersOf`——批级 kids 对单条同样权威，`deleteSession` 不再自己重扫。
3. **purge 的 fresh 计划共用批首一次 `subagentMembersOf`**：`runPurgeBatch` 先收齐全部 fresh 组的父 id 问一次，再把读数按组交给 `strandedMembersFrom`（仍走 `firstByBare`，组内去重判据与逐组读同一份），`planTrashRemoval` 收到候选就跳过本组那次宿主读。批级读**成功但语料看不见**时直接按空候选收，不再逐组重复问；真读失败才回退逐组权威读。**第二波重规划不复用这份读数**：实况只在计划那一刻成立，补跑必须按执行后的语料重读（ADR-0070 决定 3）。
## 边界

- 删除动词的 interface 不动：仍一个 id 一次调用。批级快照是批内成员枚举的权威来源，经 `DeleteSessionPrefetch.kids` 交给动词；预取缺席时动词自己读实况。批读之后才出现的子会话不在本批搬迁范围，留给 `GET /orphans` 兜底（ADR-0070 决定 6）。
- `cachedSessionRows` 的公共行形状与列表读面不变；`batchSessionSnapshot` 是写路径专用读面，不取代 `subagentMembersOf` 的通用后代读，也不改归档列表的三处消费点（ADR-0081）。
- 主路径依赖 `sessionPersistence.list()` 与 `sessions.list()` 同时在场（`0.2.2-rc.5` 的实测路径）。缺任一时退回 `listSessions` 作 header 骨架；写路径快照不需要大小，因此不再为补 `sizeBytes` 多扫一趟持久化（`cachedSessionRows` 的列表读面仍按需补大小）。闭包判据不变。
- 批内并发与第二波补跑语义不动：`BATCH_RUN_CONCURRENCY`、组内串行、预判只管调度全部沿用 ADR-0070；本决定只去掉每个条目/每组各付一次的语料读。
- 不跨请求并发、不合并分块：到达序链与逐块失败停跑的语义不变（ADR-0085）。

## 被否方案

- **删掉 delete 的行预取、让动词逐条 `projectDirOf` / `titleOf`**：N+1 从全量扫变成逐条宿主读，在慢宿主上仍可能把一条批量请求拖过时限；同一次采集能同时供闭包与行，没有理由分两趟。
- **把上万条 id 一次性塞进一个 `/apply`**：单趟写随条数线性变长且中途失败无法让前端如实报告已处理/未处理；分块与失败停跑是 ADR-0085 的既定边界。
- **第二波复用批首候选**：执行期才出现的残离子会话目录没进过候选面，复用会计划出未扫描目录（ADR-0070 的 fail-closed 红线）。
- **purge 仍逐组读、只靠调大并发掩盖**：100 趟 BFS 串在计划段，调并发只是把同一份全量扫描叠着打盘，总量没变。

## 后果

- `HostCorpusPort` 多一枚写路径专用读面（语料角色 9 个方法）；`collectSessionHeaders` / `projectCollectedRows` / `membersFromCollected` 成为 `cachedSessionRows` 与批快照共用的采集与投影实现。
- delete 的预裁决与预取来自同一份采集；purge 的 fresh 计划只付一次 BFS；单条删除与批量条目共享 kids。
- 缺失持久化/活体列表的旧宿主退回 `listSessions` header 骨架，不补大小；快路径与回退共用同一份闭包判据。
- 验收口径：`pnpm gates` + 隔离 `DSH_HOME` 的上万条会话实测；具体读数不落库，证据随提交或发版说明走。

锚点：`src/ports/host-port.ts`（`HostCorpusPort.batchSessionSnapshot` / `collectSessionHeaders` / `projectCollectedRows` / `membersFromCollected`）；`src/verbs/batch.ts`（`applyDelete` / `runPurgeBatch`）；`src/verbs/permanent-removal.ts`（`strandedMembersFrom` / `planTrashRemoval`）；`src/verbs/delete-session.ts`（`DeleteSessionPrefetch`）；`tests/host-roles.test.ts`；`tests/batch.test.ts`；ADR-0070；ADR-0081；ADR-0085