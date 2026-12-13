# 会话菜单只注册数据动作与图标

Status: accepted

取代 0059。ADR-0108 将支持下界提高到已提供 contextMenus 的宿主，继续注册旧菜单行会引入两套排序、禁用和卸载逻辑。菜单动作与图标仍由同一模块注册，入口只调用一次。

服务迟到时通过 ctx.inject 等待。读取或注册失败时跳过菜单，保留其余槽位。放弃临时注册旧菜单行，避免服务就绪时因旧行未能摘除而重复显示。

锚点：`src/client/features/host/context-menu-actions.tsx`（`installSessionMenus`）；`src/client/index.tsx`（`apply`）
