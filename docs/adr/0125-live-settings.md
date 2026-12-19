# 通过宿主设置服务逐字段更新权限和可调项

Status: superseded by 0127

旧配置接口自行读取 profile，保存权限时另比对一份旧权限。宿主已提供按条目校验版本和持久化的设置服务，改用同一服务可以让并发编辑和运行中的权限共享一份配置。

## 决定

保留维护面板和开启确认，按字段提交变更。版本冲突后冻结草稿供核对，由用户重新加载。若自动把旧授权换成新版本号重试，就可能重新开启另一处刚关闭的权限。

只将已知叶子标为 volatile。标记整棵 `agent` 会扩大可写范围，旧版保存时还可能丢失未知子键。「全部关闭」显式写入关闭和禁止，清空覆盖值可能恢复上层授予的权限。

## 后果

权限改变时只更新受影响的工具。审批和排队期间都可能发生撤权，执行前需再核对授权和目标，撤权后再开启也不复用先前批准。运行中的文件操作不承诺回滚。

旧宿主没有设置服务或不支持热配置时，面板保留文件编辑指引。宿主为 volatile 字段提供自动建页标记。当前客户端尚未据此建页。维护档已有自绘表单，故在 `settings` 服务在场时以 `configure({ auto: false }, ctx.fiber)` 明确退出自动建页，避免支持该标记的客户端提供额外入口。该策略不影响配置读写和执行时授权。继续维护旧 HTTP 写口会产生两套版本校验，故将其移除。

锚点：`src/server/config.ts` 的 `normalizeConfig`；`src/server/routes/agent-tools.ts` 的 `registerAgentTools`；`src/client/features/settings/use-config-settings.ts` 的 `useConfigSettings`；ADR-0043；ADR-0110；ADR-0111；ADR-0124。
