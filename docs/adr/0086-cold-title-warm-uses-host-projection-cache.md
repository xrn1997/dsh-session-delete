# 冷标题补暖为什么走宿主的 `sessionProjectionCache.coldSnapshot`

Status: accepted

归档清单里没跑过 live 的会话永远没有标题、标题筛选每次都要重放全量日志；决定把「折一次」交给宿主公开的冷读 + 回写面，冷判据由服务端派生，插件不建第二份事实。

## 背景

台架上（万级会话、数千条归档）两件事同时成立：

- 归档清单走 `cachedSessionRows` 的零 I/O 快路径，但宿主只在会话跑过 live 时写投影缓存行；没跑过 live 的会话（外部工具写的、崩溃前未到 disposal 的）永远冷，客户端只能显示「未命名」，而且没有懒补读。
- 标题筛选要全量命中，回退到 `readTitleSnapshots`；它的 corpus 冷读缓存容量只有 5（`SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE`），对一万条扫一遍等于零命中，每次都要逐本 zstd 解压重放，量级是分钟级。

宿主 `sessionProjectionCache.coldSnapshot(meta, inheritedEventCount, events)` 是官方「冷读 + 回写」面：折完整本日志、skip 已检查点化的前缀、刷新记录（fail-soft、fire-and-forget）。它同时接受生命周期身份与精确继承切点，对不上就不播种——插件因此不需要自管失效。

## 决定

1. **冷判据归 `cachedSessionRows`**，只由服务端派生：非活体、且当前代 `cachedSnapshot` 这一趟**读成功却回 undefined** 才标 `cold`。读抛错不是缺席（ADR-0039 同一口径），活体行不标。`cold` 是单向标记：缺席 = 暖行（或探针读错），**不是「旧宿主」**——旧宿主整支走 `cache-missing` 回退。客户端只对 `cold` 行发补读，不按"标题为空"猜。
2. **单条补暖面住 `HostColdFillPort`**：`open(id, 'read')` → 一次 `read()` 拿完整事件流 → `coldSnapshot(header, inheritedEventCount, events)` → 直接取返回快照里的 title / label → `finally close()`。**快照返回值即终值**：宿主的写链在 durability 之后才改内存，事后 `cachedSnapshot` 复查读不到这一行，会把整批误判成失败。它并进 `HostCorePort`（ADR-0019 的核心切片再加一片）：三个读入口都要它，另开依赖字段只会把装配搬到每个调用点。
3. **复数引擎住 `trash/session-rows.ts`**，与 `projectRowFacts` 同构：同一个 `mapLimit`、同序、独立预算 `COLD_FILL_CONCURRENCY`（不复用轻读的 `ROW_READ_CONCURRENCY`——调后者会顺带改 label / 旧宿主标题回退的并发）。每条在回调体内自兜错误，坏行不传染；失败 id 交回调用方**一次** `projectSessionRows` 批面回退（标题一次批读、只为子会话补 label——显示名是 label 优先，不能只回标题），不逐行探标题。
4. **三个入口共用这一条引擎**：标题筛选先补暖后匹配；归档窗口按块补读（`/row-titles`，`ROW_TITLES_MAX_IDS = 200`，纯读、普通档）；维护卡全量补暖（`/projection-warm`，`chained`、慢档、单请求 `PROJECTION_WARM_BUDGET_MS = 10_000`、不透明游标续跑）。warm 记 `chained` 是显式写动作，不与 purge 抢同一批 id；单请求预算把到达序链的占用压到「删除最多等一个块」。
5. **`filled` = 折出并把写回交给宿主**，写回是 fail-soft、fire-and-forget，不保证已落盘；文案不承诺「永久命中」，真正的证据是下一次 `cachedSnapshot` 命中。

## 边界

- 不建插件自有标题缓存：事实源仍是宿主 `sessionProjectionCache`；客户端的补丁表只是显示派生（按 id 合并、随挂载丢弃），不是持久事实。
- 不做服务端分页（ADR-0081 的裁决不动）：清单仍一次全量，只补冷标题格。
- 不改宿主任何包；只用公开面 `coldSnapshot` 与 `sessionPersistence.open/read/close`。
- 补暖不挂定时器、不跑常驻后台任务：三个入口都由用户动作触发（ADR-0021 / ADR-0062）。
- 补暖与 purge 并发撞出的孤儿缓存行不自动扫，归维护卡的手动清理面（ADR-0062）。
- 标题筛选降级的边界：补暖面整批缺席（旧宿主）时才对冷行整批回退 `projectSessionRows`；单行失败只对失败那批走一次同一面（标题批读 + 子会话 label）。

## 代价

- warm 是长跑写动作，进到达序链后会让并发的删除/恢复最多等一个块（10s 预算）；嫌久可以把 warm 改回 `pure`，代价是它与 purge 并发撞出的孤儿缓存行要走手动清理。
- 首趟补暖是一趟真实的 I/O（读全量日志 + 写回），只发生一次、可续；它不让任何现有快路径变慢，但也不是「立刻变快」。
- `filled` 与「已落盘」不是一回事：写回失败只让下一次多付一次重折，不会把缓存写脏。

## 被否方案

- **插件自建持久标题缓存**：第二份事实、自管失效，违「一条事实一个家」。
- **请求内 / 进程内 memo**：重启丢、跨请求重复付，治标不治本。
- **按「标题为空」猜冷**：分不出「没有记录」与「有记录但没标题」，暖而空标题的行会被每次重读。
- **把补暖塞进 `/archive-list`**：首屏变慢，违「现有快路径只快不慢」。
- **调大 `readTitleSnapshots` 的并发**：ADR-0081 已否（打爆磁盘 I/O 且仍撞超时），本决定只把「折一次」落盘。

锚点：`src/ports/host-port.ts`（`coldFillProjectionRow` / `ColdFillResult`）；`src/trash/session-rows.ts`（`coldFillProjectionRows` / `COLD_FILL_CONCURRENCY`）；`src/verbs/projection-warm.ts`（`runProjectionWarm` / `PROJECTION_WARM_BUDGET_MS`）；`src/verbs/filter-preview.ts`（`runFilterPreview`）；`src/api/row-titles.ts`（`readRowTitles`）；`src/api/route-table.ts`（`rowTitles` / `projectionWarm`）；`src/client/panel/use-archive-fill.ts`（`useArchiveFill`）；`tests/session-rows.test.ts`；`tests/projection-warm.test.ts`；`tests/row-titles.test.ts`；ADR-0039；ADR-0081；ADR-0082；ADR-0062
