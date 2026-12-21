# ADR-0130 — 依赖子会话的组员含 side，与 subagent 同生命周期

Status: accepted

宿主的 `origin:'side'` 会话是挂在源会话下、侧栏隐藏的持久子会话。它此前不在组员与孤儿闭包里，父进回收站或彻底删除后会留在 `sessions/` 里不可见。现在把 `subagent` 与 `side` 统一按依赖子会话处理，普通 fork 与 rewind 仍不跟随。

## 背景

ADR-0038 把组员判据收窄到 `origin:'subagent'`，避免普通 fork 被父会话误带走。但宿主还会创建 `origin:'side'` 的 side conversation：宿主控制器把它挂到源工作区、随源会话展示，客户端 `sessionVisible` 对侧栏隐藏它。父会话移入回收站或永久删除时，之前只搬/删 `subagent` 闭包，`side` 会话留在 `sessions/` 与工作区账本里；它既不在回收站清册，也不会被只扫 `subagent` 的孤儿维护识别，等于永远隐藏的残留。

## 决定

- 依赖子会话统一为 `origin:'subagent'` 或 `origin:'side'`；普通 fork、`rewind` 与缺失 origin 的会话仍不继承也不跟随。
- 组闭包（逐层 BFS 与整表快照）、有效工作区归属继承、孤儿根闭包都使用同一依赖判据；side 随父移入、恢复、永久删除与孤儿清理。
- 身份面保留 `subagent` 标志（显示名 / 子代理计数照旧），新增可选 `side` 标志；读取时由 header 的 origin 派生，不落清册、不改 session header。
- `subagentMembersOf` 与相关共享类型继续沿用现有名称；它们承载的是依赖子会话，不再只指 subagent。

## 被否方案

- **保持只认 subagent**：side 会话在父被删后没有任何可见入口，成为静默残留；父移入回收站期间也无法随组恢复。
- **改认所有 `parentSession`**：普通 fork 会被一起搬走或永久删除，重蹈 ADR-0038 的误删。
- **按宿主是否安装 sidechat 分支**：插件只读持久 header 的 `origin`，不应探测实验插件；同一份数据在有无 sidechat 的宿主上应有一致生命周期。

锚点：`src/server/adapters/ports/host-collect.ts` 的 `descendantsByParent`、`membersFromCollected`；`src/server/services/domain/closure.ts` 的 `isDependentSession`、`ownedBaresOf`、`orphanRootsOf`；`src/server/adapters/ports/host-identity-port.ts` 的 `SessionIdentity`；`tests/server/services/domain/closure.test.ts`；`tests/server/adapters/ports/host-port.test.ts`；ADR-0038。
