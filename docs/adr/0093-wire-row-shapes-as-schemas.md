# 线上行形状为什么用 schema 声明

Status: superseded by 0101

线上每个行形状过去写两遍：`wire.ts` 的 interface 一次、手写 guard 一次；字段表一漂就得两处同步。决定：行形状（清单行 / 归档行 / 归档子会话 / 归档列表）改为 `value-schema.ts` 的 DSL 声明，`Infer` 出类型、`check` 出判形；带跨分支排除的联合仍手写。

## 背景

`value-schema.ts` 本来就能让「类型与运行期判形同源」，但只有 `/apply` 的三族值在用（ADR-0068）。其余线上形状是 interface + 手写 guard 的双份：`ArchiveRowWire` 十个字段与 `isArchiveRowFields` 的十个检查各写一遍，`FilterPreviewWire`、`TrashRowWire` 同样。新加一格要改两处；只改一处时，类型会说有新字段、运行期判形会把它当未知键放过（或反之：判形要了类型上没有的键），前端拿到的就是 `undefined`。

## 决定

1. **行形状进 `src/shared/wire-values.ts`**：`TRASH_ROW_VALUE`（在 `TRASH_ENTRY_SCHEMA` 的字段表上扩只读数）、`ARCHIVE_ROW_VALUE`、`ARCHIVE_CHILD_VALUE`、`ARCHIVE_LIST_VALUE`、`TRASH_ROWS_VALUE`。
2. **类型由 `Infer` 派生**：`TrashRowWire` / `ArchiveRowWire` / `ArchiveSubagentWire` / `ArchiveListWire` 不再手写 interface；字段注释跟着 schema 走。
3. **判形由 `check` 派生**：`WIRE_VALUE_GUARDS.list` / `archiveList` 与归档详情的子会话段直接用 schema；删掉 `isTrashRowFields` / `isArchiveRowFields` / `isArchiveChildFields` / `isArchiveListValue`。
4. **DSL 只补一枚原语**：`arrayOf`（逐项同 schema）。计数与下标的「安全非负整数」判据仍只住 `wire.ts` 的 `isSafeNonNegativeInteger`（写进度用），不另起一枚 DSL 原语——行形状里没有消费者。
5. **带跨分支排除的联合不迁**：`/row-titles`、`/projection-warm` 的 `available:false` 不许带计数，DSL 不拒未知键（线上向前兼容要有意保留），硬迁会把「缺席与在场互斥」的校验悄悄放宽——这两处继续手写。

## 边界

- 未知键仍不拒：新 Node 半给老浏览器半多发一格不该被整条判失败。
- 语义约束（`isWriteProgressWire` 的 `done <= total`、检索页的 `cursor/incomplete` 关系）留在手写 guard：它们不是形状。
- 详情块、检索命中这些带判别键与宽窄两态的联合，等 DSL 长出「缺席排斥其它键」再迁；这次不为了统一而放宽。

## 后果

- 行字段表只有一处：加一格只改 schema，类型与判形一起长；`tests/wire-shape.test.ts` 的键集断言直接对着 schema。
- `wire.ts` 少四个手写判形函数与 helper；`wire-values.ts` 成为行形状的家（语义归 `wire.ts` 与 `apply-values.ts` 的既有分工不变）。
- `TrashRowWire` 从 `TrashEntryWire & {...}` 变成 `Infer`：结构等价，调用方的展开 / 收窄不受影响。

## 被否掉的替代

- **一次迁完所有线上值**：详情块与检索页的跨字段判据表达不出来，迁完等于把几处 fail-closed 检查降级。
- **给 `object` 加 `closed` 选项**：能表达「这分支只许这几格」，但线上向前兼容要求容忍未知键；两套 object 会让「该严该宽」变成每个形状各自的选择题。
- **按语义域拆 `wire.ts`**：一百多条 import 里中位数只取两个名字，拆文件只搬声明、不增 locality；要收的是双份声明本身。
- **保留 interface、只把 guard 换成 schema**：类型与判形仍两处，漂移照旧。

锚点：`src/shared/wire-values.ts`（`TRASH_ROW_VALUE` / `ARCHIVE_ROW_VALUE` / `ARCHIVE_CHILD_VALUE` / `ARCHIVE_LIST_VALUE` / `TRASH_ROWS_VALUE`）；`src/shared/value-schema.ts`（`object` / `union` / `arrayOf` / `Infer`）；`src/shared/wire.ts`（`TrashRowWire` / `ArchiveRowWire` / `WIRE_VALUE_GUARDS` / `isWriteProgressWire`）；`tests/wire-shape.test.ts`；ADR-0068
