# 补暖入口按宿主能力隐藏，不留一个永远点不动的按钮

Status: accepted

补暖只在有冷日志回写面的宿主上能做；0.3.x 把那一面删了，入口却一直在。加一条只读能力探测，`warm:false` 时整块隐藏，未知时保持旧行为。

## 背景

补暖入口（维护档「投影缓存」页）过去始终渲染：标题、说明与「开始补暖」按钮都在，点下去才由服务端回 `available:false, reason:'unsupported'`，客户端显示一句中性提示。这在「只有旧宿主缺这一面」时成立——点错一次不算大事。

0.3.0 删掉 `coldSnapshot` 后，当前宿主线就是「永远没有补暖面」：每个 0.3.x 用户都会看到一个永远不会成功的按钮，而且要先点一次才知道；旧文案还写着「旧版本」，把更新的宿主说成旧的。补暖路由是 `chained` 写动作，死点击也会进到达序链。

客户端在点击前无法按版本判断，而「挂载与切进维护档不发请求」是既定约束（`ARCHITECTURE.md` §4）；能力只能从一次显式探测来。

## 决定

1. **新增只读段 `GET /capabilities`**：回 `{ warm: boolean }`，只报本插件用到的能力，**不报宿主版本**。判据是端口的方法面（`warmAvailable`：宿主有没有 `coldSnapshot`），零 I/O。
2. **激活时探测一次**：`/ping` 通过后再读 `/capabilities`，5s 上限；失败或旧服务端 404 一律交回「未知」，不把一次可选读变成激活失败。
3. **能力落场景**：`ClientScene.capabilities` 持 `warm: boolean | undefined`。`false` ⇒ 维护档整块隐藏补暖区；`undefined` ⇒ 保持既有惰性发现。
4. **迟到回写**：未知时用户仍点了补暖，服务端回 `unsupported` 就把 `warm:false` 写回场景并隐藏入口——同一进程里的下一次挂载不用再点。
5. **文案版本中性**：兜底提示改成「这台宿主不提供冷日志回写面，补暖不可用」，不再说「旧版本」。

## 边界

- `/capabilities` 不是通用版本面：只列本插件真正要分支的能力，不暴露宿主版本给客户端做版本门。
- `/ping` 的回值仍是 `pong` 字符串：改它的值形状会让「旧客户端 + 新服务端」时探测失败、整个条目不再注册。
- 不把探测塞进面板挂载或维护档切换：那会破坏「挂载与切档零请求」。
- 能力探测失败不阻断注册、不显示错误：补暖只是维护面的可选项，不是主流程。

## 后果

- 0.3.x 上维护档不再出现补暖区；旧宿主与未知宿主照旧。
- 新增一段契约与一次激活期请求；`WIRE_VALUE_GUARDS` 必须同步补格（`Record` 闸会编译失败）。
- 维护集成场景与激活用例各钉一条：`warm:false` 时按钮/标题都不在；探测结果确实落到场景。

## 被否掉的替代

- **把 `/ping` 回值改成对象带能力**：旧客户端的 `isStringValue` 守卫会把新服务端判成探测失败，条目整个不注册。
- **切进维护档时发一次能力读**：违反既定的「挂载与切档零请求」，且把一次可选能力问题变成每次导航的成本。
- **客户端按宿主版本号判断**：版本不是能力，宿主可以回退或改组合；方法面判据已经在服务端，客户端只消费结果。
- **保持现状只改文案**：按钮仍然永远失败，还先许诺一个不会发生的收益。
- **首次点击后隐藏但不探测**：用户仍要为一个已知不存在的能力付一次写路由与一次失败体验。

锚点：`src/shared/routes.ts` 的 `capabilities`；`src/shared/wire-guards.ts` 的 `isCapabilitiesValue`；`src/server/adapters/ports/host-projection-port.ts` 的 `warmAvailable`；`src/server/adapters/ports/host-adapter.ts` 的 `warmAvailable`；`src/server/routes/route-table.ts` 的 `capabilities`；`src/client/api/remote.ts` 的 `probeCapabilities`；`src/client/state/capabilities.ts`；`src/client/features/settings/use-projection-warm.ts`；`src/client/features/settings/maintenance-settings.tsx` 的 `ProjectionPane`；`tests/client/index.test.tsx` 的「capabilities」；`tests/integration/client/scenario/maintenance.test.tsx` 的「整块隐藏」；ADR-0104；ADR-0086；ADR-0099