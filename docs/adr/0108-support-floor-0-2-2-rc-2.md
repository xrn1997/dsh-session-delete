# 将 DSH 支持地板提高到 0.2.2-rc.2

Status: accepted

取代 [0095](./0095-support-floor-0-2-0-rc-2.md)。插件涉及永久删除，支持窗口内的宿主应统一执行 exact 路由的 owner 校验和安装时的版本检查。选取同时具备新菜单、批量删除与官方样式通道的首个实测代次作为下界。

## 取舍

`0.2.1-rc.1` 已有两项检查，但仍需维护旧菜单和逐条删除路径。`0.2.2-rc.1` 缺少后续引入的官方样式通道。选择 `0.2.2-rc.2` 为后续简化实现留出空间，同时保留已验证的 0.2.x 宿主。上界沿用 ADR-0104。

## 边界与后果

真机账本只列窗口内实测过的宿主。早于 `0.2.1-alpha.4` 的安装器可能放行窗口外的包，用户应先升级宿主。

本篇同时收掉下界之下的两处回退：菜单旧轨见 ADR-0109；存储域「没有 `deleteMany` 就逐条 `delete`」那一路随本篇的批量删除下界一并退出，故 [0062](./0062-permanent-removal-drops-projection-cache.md) 决定 3 / 4 里关于逐条删除与部分失败回执的那半句自此不再成立（0062 其余照旧）。样式生命周期与历史会话读取行为不动。

锚点：`package.json`（`engines.dsh`、`xrn1997.dshReleases`）；`scripts/check-package.ts`（`SUPPORTED_FLOOR`、`TESTED_HOST_GENERATIONS`）
