# 激活期剥离未知配置项并告警，已知值仍响亮失败

Status: accepted

宿主只把 native Schemastery 认成可投影的 Config，而它的 `~standard` 桥对未知键原样放行；把未知键留到激活期抛错，会让一行插件停机、连它自己的设置页一起下线，手改拼错与版本回滚都踩这个坑。本篇承接 ADR-0110 的 native Schemastery 决定，只反转未知键这一条：激活期剥离并告警，已知键的值仍双端严格，`/config` 写口继续拒收未知键。

## 背景

ADR-0110 把未知键的拒绝放在 `apply` 第一步，理由是「响亮失败好过悄悄用半套配置跑」。当时可用的写入面只有宿主 `configEditor.edit`：它先写文件、再按新配置重载，失败就回滚并拒绝这次保存——所以「保存成功、之后才炸」并不存在。真实触发面只有两条：手改 `cordis.patch.yml` 拼错键，或新版本加键后回滚旧版本。

这两条都让整行插件停在激活失败：`apply` 在注册路由之前抛错，`/config` 随之不可用；宿主设置页对非 active 的行也存不了配置。用户唯一的自救手段是再手改一次 YAML。与此同时，未知键的实际语义只是「这一格本版本不读」——三只旋钮都有出厂默认值，用默认值运行不是半套配置。

## 决定

1. **`normalizeConfig` 参数化未知键策略**：默认 `'reject'`（写入口与直接调用），激活入口显式传 `'strip'`。策略只改键集合，不改值校验。
2. **先过滤、后校验**：`'strip'` 在送进 `Config['~standard'].validate` 之前丢掉未知键，归一值只含三个已知键；显式 `null` → 默认值、整数与范围校验、字段错误文案都由同一把尺继续负责。
3. **值校验通过后才告警一次**：`onUnknownKeys` 收到全部未知键，组合根用 `console.warn('[dsh-session-delete] ...')` 落地，与 Node 半其余告警同形；`config.ts` 保持无副作用，日志由组合根注入。
4. **已知键的坏值仍然响亮失败**：非整数、越界照旧在激活第一步抛出，插件不启动；宽容只覆盖「本版本不认识的键」。
5. **`/config` 写口保持严格、回写不动未知键**：请求体闸 `CONFIG_VALUE.partial().strict()` 与写前的 `normalizeConfig(..., { unknownKeys: 'reject' })` 都不放未知键；回写在归一后的三键上保留 `current` 里已有的键，本版本不认识的键原样带回，不删除——激活期告警已指出文件与键名，清理由用户手改完成。
6. **Config 仍是 native Schemastery**：宿主投影、`CONFIG_LIMITS` 单源与自绘表单都不动，ADR-0110 的这些结论继续有效。

## 边界

- 不改线上契约（I5）与语言字典：`/config` 读响应不回显被忽略的键。
- 不把 `Config` 改 strict：本代 Schemastery 的 object schema 没有 `.strict()`，在实例上覆盖 `~standard` 只能统一写期与激活期的口径，不能让停机的插件复活。
- 不把「剥离」推广到值：已知键的坏值永远不拿默认值兜底。
- ADR-0110 决定 3 的「未知键仍由 `apply` 第一步响亮拒绝」一句随本篇失效；那篇的 native Schemastery、peer 声明与门钉法仍有效。

## 后果

- 手改拼错与版本回滚不再打挂插件：未知键进日志，插件、设置页与路由照常。
- 拼错的键静默落默认值，只有宿主进程日志可见；Web 界面不显示这条告警。这是本方案的代价，清理只能按日志手改。
- **保存保留本版本不认识的键**：回写只覆盖三只旋钮。回滚期保存不会弄丢新版本设过的值（宿主按「最高一层给了 `config` 就整对象替换」合成配置，生效层就是写入目标层，原样带回即可留住）；代价是拼错键会一直留在文件里、每次激活都告警，直到用户按日志手改。
- 激活期的配置来源与文件不再逐字一致：`deps.config` 只含已知键。

## 被否掉的替代

- **维持 ADR-0110 的激活抛错**：拼写与回滚会让插件停机，且自救入口随之下线；代价大于收益。
- **在 Config 层做 strict**：只统一口径，不解决停机，还要 monkey-patch 宿主库的 schema 实例。
- **把被忽略的键回显到设置页**：要改 `/config` 响应形状、浏览器半状态与全部语言字典，收益是「不必看日志」，先不做。
- **回写只带归一后的三键（保存即洗净）**：省掉手改，但同一动作会在回滚期把新版本设过的值从生效层删掉、再升级回落默认；静默删配置比多一条告警糟，不做。

锚点：`src/server/config.ts`（`normalizeConfig` / `NormalizeConfigOptions`）；`src/server/index.ts`（`apply`）；`src/server/services/verbs/config.ts`（`saveConfig`）；`src/shared/routes.ts`（`BODY_SCHEMAS.config`）；`tests/server/config.test.ts`；`tests/server/services/verbs/config.test.ts`；`ADR-0110`。
