# 投影读面按两代宿主收口，而不是把支持地板抬到 0.3.0

Status: accepted

宿主 0.3.0 删掉了投影缓存服务的 `cachedSnapshot` / `cachedPredecessorTitle` / `coldSnapshot`，缓存读面上移到 `sessionProjections.getProjectionsFromCache`；本仓因此把两种读法收进一个 `ProjectionRead`，同时把 `engines.dsh` 天花板抬到下一条线，而不是丢掉 0.2.x 或让 0.3.x 掉进慢路径。

## 背景

0.2.x 的标题、子代理 label 与「最后提问时间」都从 `ctx.sessionProjectionCache` 的 `cachedSnapshot` 读，predecessor 标题回退 `cachedPredecessorTitle`，补暖再走 `coldSnapshot`。`0.3.0-alpha.1` 起这三面被删除：缓存服务只剩 `checkpointRowsFor` / `checkpointRowsForHeader`（原始行，不解码、不做 view），官方缓存读面改为 `ctx.sessionProjections.getProjectionsFromCache(header, keys, options)`，活体读面也由 `snapshot` 改为 `getProjections`。

本仓的方法面判据一旦看不见旧方法，整条 `cachedSessionRows` 快路径就退成 `cache-missing`：归档清单、归档详情与按条件筛选回落成逐条读日志（ADR-0081 修的正是这个超时），子代理 label 变空，补暖恒显示「不支持」。

## 决定

1. **两代都留**：新增 `ProjectionRead` 统一读面，`projectionReadOf` 按方法面判一次——有 `getProjectionsFromCache` 走 0.3.x，有 `cachedSnapshot` + `cachedPredecessorTitle` 走 0.2.x；两者的 `values` 形状相同，调用方不分支。
2. **活体读面同样双代**：优先 `getProjections`，缺席时回退 `snapshot`；两者都缺席时活体读面回 `undefined`，不失败整批。
3. **predecessor 标题口径随代次**：0.3.x 用 `getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true })`，0.2.x 用 `cachedPredecessorTitle(header)`——宿主官方列表就是这么回退的。
4. **补暖在 0.3.x 保持「不支持」**：新宿主明说 no cache-side cold refold，只有对 live Session 的 `write`，没有「折冷日志并回写」的公开面。本仓不绕过宿主写缓存，也不假装补过暖。
5. **窗口盖到 0.3.0 线**：`engines.dsh` 取 `>=0.2.0-rc.2 <0.4.0-0`；支持地板仍是第一代真机代次（ADR-0095），真机账本仍只收实测代次。

## 边界

- 不碰通道、槽位、目录搬移与附件口径；只改宿主投影的读面适配。
- 不直接读 `checkpointRowsForHeader` 的原始行：那是 state 不是 view，解码与版本检查归 `sessionData`，本仓复刻一份 view 语义迟早与宿主漂开。
- 不把 0.3.x 的 title/label 改成逐条折日志的常态路径：`readTitleSnapshots` 只作批量面缺席时的回退（既有口径）。
- 补暖的产品口径不变：入口仍在维护档，宿主没有回写面就显示「不支持」，不算失败。

## 后果

- 0.3.x 恢复缓存快路径，归档清单/筛选不再退化成全量重放；子代理 label 与 predecessor 标题继续可见。
- 0.3.x 的维护档不显示「补暖投影缓存」入口（能力探测与隐藏口径见 ADR-0105）；这是宿主能力缺口，不是本插件的回归。
- `scripts/check-package.ts` 的天花板断言改为「`0.4.0-alpha.1` 在窗口外、`0.3.0-rc.1` 在窗口内」；README 的兼容性投影同批更新。
- `0.3.0-rc.1` 已在隔离 home 的 Web 真机验证并进 `xrn1997.dshReleases`；`0.3.0-alpha.1` 没有实测，不单独进账本。

## 被否掉的替代

- **支持地板直接抬到 0.3.0**：会在一夜之间把 0.2.x 用户移出承诺窗口；宿主这次只删了一组读方法，没有删通道或槽位，两代并存的成本低于断代。
- **只用旧缓存服务、接受 0.3.x 的 `cache-missing`**：功能上「能跑」，但数千条归档回到逐条解压重放，等于把 ADR-0081 的修复在 0.3.x 上撤回。
- **直接读 `checkpointRowsForHeader` 并把 `val` 当 view**：`title` 的 state 恰好是字符串，但 `subagent` 的 state 是 `{ identity }`、view 是 `identity`，按 state 读会在下一处投影上错，且绕过了宿主的 `stateVersion` / schema 闸。
- **复刻冷补暖：读日志 → 自己写缓存表**：0.3.x 没有公开写面；直接改域表会绕过宿主内存权威，必须在重启后才自洽（ARCHITECTURE「清册」同款约束）。

锚点：`src/server/adapters/ports/host-mirror.ts` 的 `ProjectionRead` / `ProjectionCacheLike` / `SessionProjectionsLike`；`src/server/adapters/ports/host-collect.ts` 的 `projectionReadOf` / `projectCollectedRows`；`src/server/adapters/ports/host-adapter.ts` 的 `titleOf` / `labelOf` / `coldFillProjectionRow`；`tests/server/adapters/ports/host-port.test.ts` 的「投影读面的两代桥」；`scripts/check-package.ts` 的 `HOST_ENGINE_RANGE`；`README.md` 的兼容性段；ADR-0086；ADR-0095