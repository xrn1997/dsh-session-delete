# ADR-0101 — 线上值形状改用 zod，不再维护自研 schema DSL

Status: accepted

线上成功值的类型与判形过去由 `value-schema.ts` 那 134 行自研 DSL 一条条拼出来；结论不变（类型与判形必须同源），但载体换成 zod：这一层没有任何一处是这仓库独有的，自研版只是在重写一遍别人已经写好的东西。

## 背景

ADR-0068 让 `/apply` 的三族成功值由本地 DSL 声明一次，ADR-0093 把行形状也迁了进去。两次决定都成立——**类型与运行期判形必须同源**，这一点至今没变。变的只是实现载体：那 134 行 DSL 支持 `string` / `finiteNumber` / `boolean` / `optional` / `literal` / `union` / `nullable` / `object` / `arrayOf` / `pick`，每一条都在 zod 里有现成的对应物，而且 zod 的每一处语义（可选、联合、数组、对象）都有上游测试与社区用法背书。

自研版真正付出的代价在边界上：`exactOptionalPropertyTypes` 下的可选格、类型谓词收窄、`pick` 的窄读，全得自己写一遍类型体操；每加一格形状就要跟着审一次那段体操。

## 决定

1. **值形状用 zod 声明**：`src/shared/apply-values.ts` 与 `src/shared/wire-values.ts` 的 schema 直接是 `z.object` / `z.array` / `z.union` / `.extend` / `.pick`，类型用 `z.infer` 派生。
2. **判形只剩一枚胶水**，住 `src/shared/schema.ts`：`isValueOf(schema, value)` 把 `safeParse().success` 变回类型谓词；可选格直接由 zod 的 `.optional()` 派生。这件事 zod 不直接给，但只有几行，不构成第二套 DSL。
3. **`value-schema.ts` 删除**。判形的调用点从 `.check(value)` 改为 `isValueOf(schema, value)`；类型派生从 `Infer<typeof X>` 改为 `z.infer<typeof X>`。
4. **手写 guard 的地方不迁**：带跨分支排除的联合（`/row-titles`、`/projection-warm` 的 `available:false` 不许带计数）仍写在 `wire.ts`——zod 的判形只看声明的格，表达不了「这个分支不许有那个键」，硬迁会把校验悄悄放宽。

## 边界

- 不引第二套校验器：`/config` 仍走本地 Standard Schema（ADR-0037），迁移它要单独立项。
- 清册存储域记录 schema（ADR-0042）继续只承诺 `parse`，不迁 zod——域契约只依赖单方法，不增加第二层形状同步。
- 不因为换了载体就放宽判据：schema 的字段清单、可选性与联合分叉与迁移前逐格一致。
- zod 是构建期内联的 npm 依赖（`devDependencies`），浏览器半产物不带 require；生产依赖仍为空。

## 后果

- 加一格形状只改 schema 一处，类型与判形自动跟上；不再需要维护类型体操。
- 客户端的 `.check(` 调用点全部变成 `isValueOf(`，`wire.ts` 的守卫表从「调 DSL」变成「调 zod」——两者都只回答「形状对不对」。
- 浏览器半产物因为内联 zod 会变大（构建期成本，不是运行期依赖）。

## 被否方案

- **继续维护那 134 行 DSL**：它的每条语义 zod 都有，维护它的唯一理由是「不想加依赖」；而依赖在构建期内联、包体由 tsdown 承担，这个理由不成立。
- **整体迁到 zod 之后把手写 guard 也迁掉**：跨分支排除表达不了，迁了会放宽校验。
- **把 config 一起迁**：config 的宿主契约是 Standard Schema，换实现要单独验，不夹在这一篇里。

锚点：`src/shared/apply-values.ts` 的 `APPLY_VALUE_SCHEMAS` / `TRASH_ENTRY_SCHEMA`；`src/shared/wire-values.ts` 的 `TRASH_ROW_VALUE` / `ARCHIVE_LIST_VALUE`；`src/shared/schema.ts` 的 `isValueOf`；`src/shared/wire-guards.ts` 的 `WIRE_VALUE_GUARDS`；`src/client/api/receipt.ts`；`tests/integration/server/contract/routes.test.ts`；ADR-0068、ADR-0093（均已被本篇取代）。