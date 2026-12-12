# 样式由 apply 的 effect 装载与摘除，不留在模块作用域

Status: accepted

本插件的四份样式表由 `apply` 的 `ctx.effect` 装成一枚 `<style>` 并返回清理函数；模块作用域只保留文本导入，不再产生 DOM 副作用。

## 背景

`src/client/ui/styles.ts` 过去在模块顶层执行 `install()`，理由是宿主会在客户端工厂**物化**时认领插件注入的 `<style>`，卸载与换代时统一摘掉。那段机制在 `dsh-v0.1.0-rc.7` 的 `dsh-client-modules` 重构里已被删除；现行宿主对工厂期间注入的 `<style>` **不认领、不摘除**（loader 用例明确钉住「不认领插件代码插入的 style 节点」）。0.2.2-rc.2 起，编译期样式的官方通道是注册对象上的 `meta: () => ({ stylesheets })`，由 `dsh-client-ui-renderer` 的 `DocumentStyles` 建带 `data-plugin` / `data-path` 的标签并负责卸载、换代；更早的产物如果自己注 `<style>`，禁用或热替换后会一直留到刷新。

本仓的 `engines.dsh` 下界是 `0.2.0-rc.2`，早于 `meta` 通道（`0.2.2-rc.2`），用 `meta` 的包在 `0.2.0` / `0.2.1` 上会**完全没有样式**。宿主给插件作者的处方是可用的：工厂保持零副作用，资源在 `apply` 里用 `ctx.effect` / `ctx.on` 注册并返回清理函数。

## 决定

1. **工厂零副作用**：模块作用域只做 CSS 文本导入；`install()` 不再在模块求值时执行。
2. **`installStyles()` 返回清理函数**：每次调用先摘掉同标记（`data-dsh-session-delete="dsh-session-delete"`）的旧表，再挂当前文本；清理只摘自己那一枚。旧 fiber 的迟到清理不会误摘新表。
3. **装载点归激活**：`/ping` 探测通过后、注册槽位之前，用 `client.effect(() => installStyles(), …)` 注册；`effect` 缺席的旧 ctx 直接装（没有清理，但不会没有样式）。探测不通过时不装——没有 UI 要它。
4. **不用 `meta().stylesheets`**：它要求宿主 ≥ `0.2.2-rc.2`；升到那个地板之前，走 effect 是唯一在窗口内都成立的通道。地板抬高后可以整体切到 `meta`，届时删掉本条安装逻辑即可。
5. **HMR / 卸载**：宿主在热替换前释放条目 fiber，effect 清理先跑；新模块的 `apply` 再装新文本。CSS 换代不再被幂等标记挡在旧文本上。

## 边界

- 不做宿主 `style` 隔离（`record.isolation.style`）：本插件的 `.sd-*` 规则本来就是全局类选择器，也不请求 iframe / Shadow DOM。
- 不把四份样式拆进各组件子树：它们服务多个槽位与 portal，单个槽位卸载不该带走别处的规则。
- 不读、不改宿主或其他插件的样式表；标记只用于本插件自己那张表的替换与清理。

## 后果

- 条目卸载、禁用与 HMR 换代都不再留下孤儿 `<style>`；CSS 改动随 effect 换代生效。
- `styles.ts` 的组件副作用导入一并删掉：样式在场由激活保证，不再由「谁碰巧 import 了控件」保证。
- 测试补两条：安装/清理/替换的单元用例，以及激活装、卸载摘的入口用例。

## 被否掉的替代

- **`meta().stylesheets`**：更接近官方编译通道，但窗口下界 `0.2.0-rc.2` 不认它，等于让五个已实测代次失去全部样式。
- **在组件子树里渲染 `<style>` React 元素**：四份表服务面板、overlay、菜单行与 portal，单点挂载会在任一槽位卸载时把别处还在用的规则一起带走。
- **保持模块作用域 + 幂等标记**：样式不随条目卸载，HMR 只能硬刷新；且标记让新 CSS 永远顶不掉旧文本。
- **首次渲染时懒装**：样式会晚一拍到达首帧，且装载者变成组件而不是条目，生命周期归属又散掉。

锚点：`src/client/ui/styles.ts` 的 `installStyles`；`src/client/index.tsx` 的 `activate`（`session-delete: styles` effect）；`tsdown.config.ts` 的 `cssTextPlugin`；`tests/client/ui/styles.test.ts`；`tests/client/index.test.tsx` 的「样式随激活装、随卸载摘」；ADR-0095；ADR-0103；ADR-0104