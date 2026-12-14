# 可调项 Config 改走 native Schemastery，宿主投影不再缺席

Status: accepted

宿主只把 native Schemastery（`Symbol.for('schemastery')` + `type` + `meta`）认成可投影的 Config：Cordis 的激活校验认任何 Standard Schema，但 `Config.listConfigs` 对手写 Standard Schema 回 `unsupported`，`dsh --dump-config-schema` 直接以 `Config is not a native Schemastery schema` 退出非零。本篇把 `Config` 换成宿主同款 Schemastery，值域与默认值仍从 `CONFIG_LIMITS` / `DEFAULT_CONFIG` 派生；理由是 Config 的反射面也是插件契约的一部分，不能只有本仓自绘表单能读。

## 背景

ADR-0037 为守住「跨插件一律 `import type`」把 `Config` 写成手写 Standard Schema，并接受宿主不投影字段：字段表单由「维护 → 可调项」自绘（ADR-0043）。激活校验一直正常，缺的是反射面——巡检工具、schema dump 与任何想在写配置前读 schema 的消费者都拿不到三只旋钮。

## 决定

1. **`Config = Schema.object`**：三格用 `Schema.natural().min().max().default()` 构造，范围与默认值的唯一事实源仍是 `CONFIG_LIMITS` / `DEFAULT_CONFIG`，不手写第二份。
2. **schemastery 进 peerDependencies + devDependencies**：运行期由宿主提供（Node 半的 `neverBundle` 已把 `@deepseek-ai/*` 留成外部 import，宿主运行时解析把安装域自带的同名包供给插件）；devDependency 只供本仓编译与测试，`autoInstallPeers: false` 的 profile 不会为它多装一份。
3. **`normalizeConfig` 保留**：`~standard` 桥对未知键不报错、原样带过，未知键仍由 `apply` 第一步响亮拒绝；默认值填充与范围校验交给 schema。
4. **自绘表单不动**：宿主投影只是多出的反射面；「维护 → 可调项」仍按 ADR-0043 走 `/config`，读写的家不变。
5. **门跟着改**：`check-package` 钉 native Schemastery 标记与 peer 声明；未知键的拒绝仍归 `apply` 的行为测试。

## 边界

- 支持地板不变（ADR-0108）：`@deepseek-ai/schemastery` 是宿主自带的依赖（0.2.2 线的 `@deepseek-ai/dsh` 依赖里就有 `~3.19.0`），不是新增的用户侧运行时包。
- peer 窗口 `^3.18.2 || >=3.20.0-alpha.3 <4`：floor 的 `~3.19.0` 与 `0.2.3-alpha.4` 自带的 `3.20.0-alpha.3` 都在窗内；schemastery 4 不承诺。
- 显式 `null` 按缺省值处理：宿主投影出的字段本身就是 `integer | null` 带 default（Schemastery 平台语义）；「坏值要响」仍覆盖未知键、非整数与越界。
- 不因为宿主能投影字段就删自绘表单：表单还承担 `/config` 路由、i18n 与维护档交互，删它会把产品面退回宿主通用页。
- ADR-0043 的「不引 `@deepseek-ai/schemastery`」与「宿主字段投影仍是 `unsupported`」两句随 0037 一起失效；那篇「自绘表单」的决定仍有效。
- 不给 `Config` 加第二套校验：wire 的 `CONFIG_VALUE` 与 `Config` 都从 `CONFIG_LIMITS` 派生，`normalizeConfig` 只补「未知键」这一格。

## 后果

- `Config.listConfigs` 对本插件回 `schema`，`dump-config-schema` 不再因本插件报错；巡检、配置页字段投影与其他消费者能读到三个旋钮。
- 激活时的默认值填充与范围校验由 Schemastery 执行；`apply` 的归一仍是唯一写入口。
- 本篇整篇取代 ADR-0037；其「默认值随 patch 走」「失败要响」「配置随 deps 注入」等结论继续有效。

## 被否掉的替代

- **继续手写 Standard Schema**：激活能过，但宿主投影与 schema dump 永远缺一格，且只能靠本仓测试自证。
- **伪造 Schemastery 标记**：`isNativeConfigSchema` 之后投影器还要读 schema 图，伪对象只能骗过第一个检查点。
- **把 schemastery 写进 dependencies**：会让用户在 profile 里多装一份宿主已有的包，版本还可能和宿主不同步。

锚点：`src/server/config.ts`（`Config` / `configField` / `normalizeConfig`）；`package.json`（`peerDependencies` / `devDependencies`）；`tests/server/config.test.ts`；`scripts/check-package.ts`；`ADR-0043`；`ADR-0037`；`ADR-0108`。
