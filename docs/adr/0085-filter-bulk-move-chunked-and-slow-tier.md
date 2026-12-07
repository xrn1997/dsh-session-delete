# 筛选确认后的批量移入为什么分块执行、为什么走慢请求档

Status: accepted

维护卡确认后不由浏览器一次发完全部 id，而是按 `FILTER_DELETE_CHUNK_SIZE` 串行提交 `/apply`（`delete`）；中途通道失败立即停跑并如实报告已移入与未处理条数。多 id 的 `/apply` 与批量移入后的 `GET /list` 都走 120s 慢请求档。

## 决定

1. **分块串行**：浏览器半按块提交，每块走唯一写链座位 `moveSessionsFromMaintenance`（`apply → 回执 → settlement`，传 `deferInvalidate: true` 把回收站与归档修订台失效收敛到整趟结束后统一触发一次，避免块间插队触发 `GET /list` 进到达序链），不手写回执摘要或失效。块大小随每次请求的批级预读成本放大（当前值住 `FILTER_DELETE_CHUNK_SIZE`；读面裁决见 ADR-0083），但跨请求不并发。
2. **中途失败即停**：顶层通道失败立即停止后续块，报告已移入数与剩余未处理数；逐条失败不传染，继续处理本块其余条并汇总原因。
3. **慢请求档**：多 id 的 `/apply` 使用 `SLOW_REQUEST_TIMEOUT_MS`（120s），单条动作仍走 30s；`GET /list` 也走 120s，避免一次移入数千条后打开回收站面板撞 30s 超时。
4. **不发布撤销横幅**：维护卡是跨块收敛执行，结果由结果块与回收站承载；写链座位仍执行 `afterDelete` / 清册失效 / 逐条失败表，保证主视图与清单一致。
5. **批内共享回收站根建目录**：`applyDelete` 把 `ensureDir(session-trash)` 收成一个批内共享闸，并发条目共享同一次尝试、成功后一直复用；失败清掉在飞快照，下一条照旧重试（逐条 journal 的失败语义不变）。

## 边界

- 不把数千个 ID 放进一次 `/apply`：Windows `rename` 与清册写入随条数线性变长，且中途失败无法让前端如实呈现分块进度。
- 不跨请求并发：到达序链与逐块停跑语义不变。
- Node 侧的批级语料快照、purge 候选与单条 kids 复用住 ADR-0083，不在本篇重复。

## 被否方案

- **单次 `/apply` 一次发完全部 id**：几十分钟级别的单趟请求、没有中途进度、失败后无法报告“已处理/未处理”。
- **客户端分条发请求**：打散同批已带走的幂等语义，N 次往返与 N 个信封。
- **只在归档面板内批量处理**：覆盖不到未归档也不属于工作区的会话。

锚点：`src/client/settings/filter-move.tsx`（`FILTER_DELETE_CHUNK_SIZE` / `FilterMoveSection`）；`src/client/write/write-seats.ts`（`moveSessionsFromMaintenance`）；`src/client/core/remote.ts`（`createHttpRemote` 的 `applyOutcomes` 与 `list`）；`src/verbs/batch.ts`（`ensureTrashRoot`）；`tests/client/settings/filter-move.test.tsx`；`tests/client/core/remote.test.ts`；`tests/batch.test.ts`；ADR-0082；ADR-0083