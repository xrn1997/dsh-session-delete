# 回收站列表为什么只出「移入时合计」，实测字节为什么只在确认时算

Status: accepted

`/list` 的默认读不再递归量盘：行上只出清册快照合计 `groupBytes`，文案说「移入时合计」；用户真要删时由确认框调 `POST /release-preview` 现测选中组，`releaseBytes` 只活在那一次预览里。

## 背景

`/list` 每次刷新都对每一行递归 `sizeOfDir`，好让行上的「可释放」与永久删除回执的 `freedBytes` 同口径。实测 400 行真实 ext4 约 46ms，约 90% 花在递归 `readdir` + `stat`；斜率 0.112ms/行，回收站越大越慢。这个成本买到的只是**确认前**的一个估计值，而用户真正需要准确数字的时刻是确认框打开那一刻。

## 决定

1. **列表默认读固定 O(行)**：`planGroups` 只出计数与清册快照合计（父 + 在册孩子的 `sizeBytes`），零 `sizeOfDir`。行上的「含 N 个子会话 / 盘上还剩 N 个」保住；盘上后代只多做**一次** `exists`（单次 stat、不递归），所以「盘上已删的幽灵后代」仍不计数。
2. **头部念 `groupBytes` 并标「移入时合计」**，不再写「可释放」。`groupBytes` 是移入那一刻的清册值，不是盘上现状；不拿它冒充实时容量。
3. **实测只在确认时发生**：新增纯读段 `POST /release-preview`（`pure` + `read:'raw'`，只读索引快照、不 `reconcileTrash`、不进写链）。请求是组根（或折进来的孩子）id 列表，回每组的实测字节；测量次数 = 选中组数，O(选中组)。批量确认只报条数、清空只报不可恢复，维持现状。
4. **口径拆成四个名字**：`sizeBytes` = 单条移入时快照（清册），`groupBytes` = 清册组合计（父 + 在册孩子），`releaseBytes` = 确认时实测的「将释放」，`freedBytes` = 回执里的实际释放。`/list` 的行与回包不再出现 `releaseBytes` / `subagentBytes` / `strandedBytes`。
5. **不变量搬到预览**：`preview(id) == purge(id).freedBytes`；各 id preview 之和 == `/empty` 的 `freedBytes`（同一静态世界）。旧断言不是删掉，是换到能同时看到「实测」与「回执」的那一层。
6. **对账仍留在 `/list`**：它对已存在的行只扫一层目录、不量尺寸（对账新建的行仍要记一条 `sizeBytes`），是 O(目录项) 的防幽灵行机制；把它挪走会给「外部手删目录」留下需要另设兜底的空窗。贵的是递归测量，不是对账本身。
7. **复杂度是目标，10k 只是压测语料**：默认读不随回收站内文件总数增长（O(行)），递归测量只发生在确认时对选中组（O(选中组)）。不承诺 10k 的 SLO，但也不保留「每次刷新全量递归 stat」的读路径。

## 边界

- 不改永久删除的执行器、计划与活体准入（ADR-0027 的那部分继续成立）；只换「列表读什么字节」。
- 不改清册字段、不引入本地字节缓存、不用目录 mtime 代替实时测量：mtime 只反映直接子项增删改名，不反映文件追加/覆写。
- 确认预览失败不阻断删除：显示「无法测量」，删除照走；id 已不在时同样只说「无法测量」。

## 后果

- `/list` 少一次全量递归测量；行与回包的字段集变小，客户端只需 `groupBytes`。
- 新增一段 `/release-preview`：段名表、body 组、wire 形状、客户端方法与确认框三态同批落地；架构文档的段数与段名表跟着变。
- `releaseBytes` 从「每行必填」变成「预览里按需出现」；`tests/api.test.ts` 的两条不变量搬到预览测例。

## 被否掉的替代

- **行上直接念清册 `sizeBytes`、头部求和冒充组合计**：少报折进来的孩子，用户会以为释放量更小。
- **用目录 mtime 代替实时测量**：追加/覆写不改 mtime，数字会长期停在旧值。
- **把测量留在 `/list`、只加缓存**：缓存键与失效条件本身要维护，且首次读仍要全量递归；换不来 O(行)。
- **让 `/release-preview` 走 `chained` + `read:'list'`**：预览期间写链排队，慢测量会堵住 `/list` 与 `/apply`；它只读索引快照就够。
- **确认框仍用列表行上的旧字节**：确认框会长期显示移入时的值，与「将释放」的措辞不符。

锚点：`src/verbs/permanent-removal.ts`（`planGroups` / `measureGroups`）；`src/api/trash-rows.ts`；`src/api/release-preview.ts`；`src/shared/wire-values.ts`（`TRASH_ROW_VALUE` / `RELEASE_PREVIEW_VALUE`）；`src/client/features/trash/trash-confirm.tsx`；`tests/api.test.ts`；`tests/permanent-removal.test.ts`；ADR-0027；ADR-0062