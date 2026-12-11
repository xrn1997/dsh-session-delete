# 请求体字段闸为什么在分发边界

Status: accepted

`BODY_SCHEMAS` 的 zod schema 只声明一次、`parseBody` 也只有一个，但十个 `run` 各自调用它；新加一条 JSON 段忘了调用既不编译错、也不回 400，未校验的字段直接进动词。决定：字段闸由 `defineRoute` 从段名表派生、`dispatch` 在边界调一次，`run` 拿到的就是这一段的 typed 字段。

## 背景

字段 schema 与通用解析手本来都只有一份，但「谁在什么时候调它」没有主人：每个 `run` 体内自己 `parseBody(body, BODY_SCHEMAS.x)`。漏一次的表现不是红的，是动词拿到 `undefined` 或一个形状不对的对象——可能一路走到 `writeProgress` 或宿主写面才炸，也可能静默按缺省值跑。空白策略也随之分家：解析手只拒空串，检索 / 补读 / 筛选各自再 `trim` 一次。

## 决定

1. **`defineRoute` 从 `ROUTES[name].body` 派生 `parse`**：字段 schema 跟着段名表走，不跟着调用方走。无 JSON 字段的三格（`none` / `query`）不设；`config` 也不设——那三只旋钮由 Standard Schema 自己校验，路由层不重复拦。
2. **`dispatch` 在纯度判定与到达序链之前解析一次**：请求本身不对就在边界回 400，早于「这一趟要不要进链」的判断；一个坏请求因此不可能落在写动作后面。
3. **`run` 拿到的已经是 typed 字段**：`fieldsOf(body, BODY_SCHEMAS.x)` 只做类型落地（字段形状仍由同一份 zod schema 给出），忘了取 typed 视会在字段访问处编译错。
4. **字段报错的先后 = schema 声明序**：`apply` 先 `action` 后 `ids` 是有意的（动作拒否先于 ids 栅栏），因此声明序是线上行为，不是实现细节。

## 边界

- `/attachment` 是二进制段，读查询串，不过字段 schema。
- 语义校验（检索词非空白、筛选条件非全空、游标属于这一次查询）仍归各自的 `*BodyOf`：边界只管「字段在不在、类型对不对」。
- 解析失败仍走同一个 400 信封；不改信封形状与失败码。

## 后果

- 加一条 JSON 段时，字段闸已经在了：`routes.ts` 的 `BODY_SCHEMAS` 多一格，边界就多拦一格，`run` 不会漏。
- `run` 的签名不变（仍是 `JsonBody` 落地），但字段来源的唯一性从「十处调用」收成「边界一处」。
- 解析先于纯度判定：一个坏 body 的 `/apply` 请求不按 `chained` 排队，直接 400。

## 被否掉的替代

- **保持 `run` 内解析**：就是原问题——漏写的表现是字段裸奔，不是编译错。
- **在 `run` 签名上按路由推导 `ParsedBody`**：路由表已有的类型机械再叠一层，收益只是省一次类型落地，维护成本更高。
- **`config` 也走字段 schema**：Standard Schema 已经能把三只旋钮的错误说清楚，两套校验会在同一段请求上给出两条不同原文。
- **把语义校验也提到边界**：检索词空白、筛选条件全空需要动词的上下文（哪些维度算空），提到边界只会把业务判据搬进路由表。

锚点：`src/shared/routes.ts`（`BODY_SCHEMAS`）；`src/server/routes/route-table.ts`（`defineRoute` / `parse` / `parseBody` / `fieldsOf`）；`src/server/routes/dispatch.ts`（`createDispatcher`：字段闸在纯度判定之前）；`tests/integration/server/contract/routes.test.ts`（「坏 body 在派发边界就 400」）；ADR-0003；ADR-0004