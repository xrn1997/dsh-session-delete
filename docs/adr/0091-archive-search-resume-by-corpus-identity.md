# 归档检索续页为什么只验语料身份

Status: accepted

`runPagedSearch` 每页都调 `source.cells(...)`；回收站档的 cells 是手上快照（便宜），归档档的 cells 是 `archivedSessionIds` **加** `cachedSessionRows`（整套会话头）。归档页大小是 8，翻 N/8 页就付 N/8 次全量头读。决定：把适配器拆成「首页贵、续页便宜」两格，游标带语料规模，续页只验身份。

## 决定

1. **`SearchSource` 拆成 `open` 与 `resume`**：`open(query)` 读出语料与标题命中（贵，只在首页）；`resume(total)` 只回答「语料还是那一份吗」并交回有序 id（便宜）。
2. **游标带 `total`**：出页时记下语料规模；续页规模对不上就回 `cursor:null` + `incomplete`——保留已得结果、给「重新检索」，不把没扫过的尾部冒充没有。
3. **扫描按 id 寻址**：`scan(id, after, limit)` 不再收整条 cell，续页不必为了扫一条会话重建整份语料。
4. **归档语料顺序只认 `archivedSessionIds()`**：首页与续页的顺序必须同源，否则翻页会跳行；标题按 id 从批量读里 join，不再让 cell 顺序跟着缓存读走。

## 边界

- 续页仍读一次归档集成员（`archivedSessionIds`）：那是便宜的注册表读，不是会话头。**O(N) 的成员读仍在**，省掉的是 O(N) 的标题 / 语言头读。
- 规模不变而成员变了（恢复一条、归档另一条）只能靠 `rowId` 找不到来发现；这与改动前同一限制，不假装更强。
- 归档集里的 ghost（归档集有、语料已无）仍是语料一员：扫描按读不出记 `skipped`；归档清单的「ghost 少显示」是列表投影的口径（ADR-0060），两面的成员集不同源——续页的身份只认归档集规模。
- 回收站档不变：清册快照就是这一场的语料，`resume` 是内存数组的规模校验。
- 不建索引、不缓存语料（ADR-0074 不动）。

## 后果

- 归档检索翻页的延迟不再随语料规模线性变长；`scanned / total` 的语义不变。
- `SearchSource` 的接口把「首页贵」写进契约：新档接入时必须回答这两个问题，不能只写一个全量的 `cells`。
- 游标多一格 `total`：旧游标（本进程内、无持久化）解码失败即 400，客户端重搜一次即可。

## 被否掉的替代

- **每页重建 cells（原样）**：O(P×N) 的会话头读，正是这条要修的东西。
- **在客户端缓存整份语料**：检索的第二份事实源，会话一变就腐烂（ADR-0074 拒绝索引的同一理由）。
- **按会话 id 做 keyset 分页**：宿主没有有序游标面，插件自己排 id 会与语料顺序脱钩，翻页顺序漂。
- **给 id 列表算哈希做身份**：多 O(N) 的杂凑，失败面与「规模 + rowId」相同，不值。
- **把 `total` 换成「首页时间戳」**：时间戳无法证明这一份语料没换过成员。

锚点：`src/verbs/search.ts`（`SearchSource` / `runPagedSearch` / `runSearch` / `runArchiveSearch` / `archiveCellsOf`）；`src/trash/search-text.ts`（`SearchCursor.total` / `decodeCursor`）；`tests/search-archive.test.ts`（续页不重建标题语料）；`tests/search-verb.test.ts`；ADR-0074；ADR-0061
