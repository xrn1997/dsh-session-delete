# 维护页订阅宿主表单，按字段复核过期草稿

Status: accepted

只在切入页面时读取配置会错过外部更新。维护页按条目取宿主 `configForms`，保留逐字段保存、显式关闭和授权复核，改用共享快照判定草稿是否过期。

## 决定

只在进入对应子页时读取生效值。每项改动记录当时的版本，覆盖标记按用户层键的存在性判断。同值覆盖仍能恢复继承，保存前先展示继承结果。恢复继承也需经过开启与免询问确认。「全部关闭」仍逐项写入禁止，避免恢复上层的授权。

冲突后整表冻结会迫使用户丢弃合法的数值输入，自动更换版本重试又会令旧授权覆盖新撤权。因此允许明确覆盖数值，权限逐项重选，离开则丢弃草稿并通知。维护页保留为唯一入口，仍按实例退出自动建页。工具注册和执行前的授权复核保持不变。

锚点：`src/client/features/settings/use-config-settings.ts` 的 `useConfigSettings`；`src/client/features/settings/agent-settings.tsx` 的 `AgentSettings`；`src/server/routes/agent-tools.ts` 的 `registerAgentTools`；ADR-0125。
