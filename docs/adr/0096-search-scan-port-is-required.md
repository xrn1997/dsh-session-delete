# 检索扫描端口为什么从可选改为必填

Status: accepted

`CoreDeps.searchScan` 不再允许缺席：生产装配漏接会编译失败，运行期只剩「池坏了」这一种回落，并由池自己打一次 warn。

## 背景

这个端口过去是可选的，缺席时 `/search` 静默退回主线程同步批解。它已经出过一次事：`coreDepsOf` 收窄时丢掉这一格，生产环境的 worker 形同未接，检索还是慢的，但没有任何读数或日志说得出来。可选格的「沉默」把装配错误伪装成了正常降级。

## 决定

1. **依赖面必填**：`CoreDeps` 声明 `readonly searchScan: SearchScanPort`；路由切片 `coreDepsOf` 原样带过去，漏传是编译错误，不是运行期分支。
2. **测试替身显式**：`createFakeDeps` 的缺省是一个「池不可用」的拒绝实现——不造 worker 的用例照旧落同步批解，但这是**用例明确选择的替身**，不是依赖缺席。
3. **回落只剩运行期故障**：池 spawn 失败、连续两次崩溃、就绪超时这三类才回落；`breakPool` 在第一次熔断时打一条 `console.warn`，之后不再刷日志。
4. **回退语义不变**：worker 单任务超时/抛错仍由调用方回落同步；回退不重复计 `scanned`。

## 边界

- 不把 worker 池做成 `ctx.get` 的可选服务：它不是宿主能力，是插件自己的实现细节；可选会重新打开静默降级的口子。
- 不改检索结果与分页语义；`SearchScanPort` 的接口形状不变。
- 真机仍要验产物存在（`pnpm gates` 的 `scripts/verify-worker.ts` 冒烟 + `files` 精确清单）。

## 后果

- 装配错误从「线上悄悄变慢」变成「本地编译不过」。
- 测试多一条缺省拒绝替身；不关心检索线程的用例不必逐条造池。
- 真出现产物缺失时，宿主日志有一条 warn 可查，不再只能靠 p95 猜。

## 被否掉的替代

- **保持可选，只在缺席时 warn**：warn 是运行期信号，装配错误仍要到线上才暴露；类型能挡的不要留给日志。
- **必填但缺省注入同步实现**：同步实现会绕过 worker 的取消与超时语义，等于把两条路混成一条。
- **把池做成宿主可选服务**：它没有宿主生命周期，做成服务只会再多一个「服务迟到」的等待面。

锚点：`src/deps.ts` 的 `CoreDeps`；`src/api/dispatch.ts` 的 `coreDepsOf`；`src/verbs/search.ts` 的 `scanOne`；`src/search/pool.ts` 的 `breakPool`；`tests/deps.test.ts`；`tests/support/fake-deps.ts`；`scripts/verify-worker.ts`。
